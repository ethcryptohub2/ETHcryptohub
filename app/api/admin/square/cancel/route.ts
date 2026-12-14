import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({
      queueId: z.coerce.number().int().positive(),
      reason: z.string().max(300).optional(),
    }).strict().safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: 'Invalid cancel request.' }, { status: 422 });

    const reasonText = parsed.data.reason?.trim() || 'Cancelled by Admin.';
    const result = await query<{ id: string }>(
      `UPDATE public.square_post_queue
          SET status='CANCELLED',
              cancelled_at=NOW(),
              cancelled_by_admin_id=$2,
              lease_owner=NULL,
              lease_until=NULL,
              error_reason=$3,
              updated_at=NOW()
        WHERE id=$1
          AND status NOT IN ('PUBLISHED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
        RETURNING id::TEXT AS id`,
      [parsed.data.queueId, admin.id, reasonText],
    );
    if (!result.rowCount) {
      return NextResponse.json({ error: 'Queue item cannot be cancelled in its current state.' }, { status: 409 });
    }

    await query(
      `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
       VALUES ($1,'POST_CANCELLED',$2::JSONB)`,
      [admin.id, JSON.stringify({ queueId: parsed.data.queueId, reason: reasonText })],
    );

    return NextResponse.json({ ok: true, id: result.rows[0]!.id });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Post cancellation failed.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
