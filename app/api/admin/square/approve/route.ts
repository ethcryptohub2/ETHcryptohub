import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import { query } from '../../../../../lib/db';

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({ queueId: z.coerce.number().int().positive() }).strict().safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: 'Invalid queue ID.' }, { status: 422 });
    const result = await query(
      `UPDATE public.square_post_queue
          SET status='RETRY_SCHEDULED',approved_at=NOW(),next_attempt_at=NOW(),
              error_reason=NULL,updated_at=NOW()
        WHERE id=$1 AND status='AWAITING_APPROVAL'
        RETURNING id::TEXT`,
      [parsed.data.queueId],
    );
    if (!result.rowCount) return NextResponse.json({ error: 'Queue item is no longer awaiting approval.' }, { status: 409 });
    await query(
      `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
       VALUES ($1,'POST_APPROVED',$2::JSONB)`,
      [admin.id, JSON.stringify({ queueId: parsed.data.queueId })],
    );
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Post approval failed.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
