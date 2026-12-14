import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error:'Invalid CSRF' }, { status:403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({ queueId:z.coerce.number().int().positive() }).strict().safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error:'Invalid queue ID.' }, { status:422 });
    const result = await query(
      `UPDATE public.square_post_queue
          SET status='RETRY_SCHEDULED', next_attempt_at=NOW(), lease_owner=NULL, lease_until=NULL,
              updated_at=NOW()
        WHERE id=$1 AND status IN ('FAILED','RETRY_SCHEDULED','QUOTA_HOLD','STALE')
        RETURNING id`,
      [parsed.data.queueId],
    );
    if (!result.rowCount) return NextResponse.json({ error:'This job cannot be safely retried because it may already have been submitted.' }, { status:409 });
    await query(
      `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
       VALUES ($1,'MANUAL_RETRY',$2::JSONB)`,
      [admin.id, JSON.stringify({ queueId:parsed.data.queueId })],
    );
    return NextResponse.json({ ok:true });
  } catch (error) {
    return NextResponse.json({ error:error instanceof AuthError ? error.message : 'Retry could not be scheduled.' }, {
      status:error instanceof AuthError ? error.status : 503,
    });
  }
}
