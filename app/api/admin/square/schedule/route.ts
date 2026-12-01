import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import { query } from '../../../../../lib/db';

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({
      queueId: z.coerce.number().int().positive(),
      scheduledFor: z.string().min(1),
    }).strict().safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ error: 'Valid queue ID and schedule timestamp are required.' }, { status: 422 });
    }

    const scheduledMs = Date.parse(parsed.data.scheduledFor);
    if (!Number.isFinite(scheduledMs)) {
      return NextResponse.json({ error: 'Invalid scheduled timestamp.' }, { status: 422 });
    }
    if (scheduledMs < Date.now() - 60_000) {
      return NextResponse.json({ error: 'Scheduled time must be in the future.' }, { status: 422 });
    }
    const iso = new Date(scheduledMs).toISOString();

    const result = await query<{ id: string; scheduled_for: string }>(
      `UPDATE public.square_post_queue
          SET status='SCHEDULED',
              scheduled_for=$2::TIMESTAMPTZ,
              next_attempt_at=$2::TIMESTAMPTZ,
              approved_at=COALESCE(approved_at, NOW()),
              lease_owner=NULL,
              lease_until=NULL,
              error_code=NULL,
              error_reason=NULL,
              updated_at=NOW()
        WHERE id=$1
          AND status NOT IN ('PUBLISHED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
        RETURNING id::TEXT AS id, scheduled_for::TEXT AS scheduled_for`,
      [parsed.data.queueId, iso],
    );
    if (!result.rowCount) {
      return NextResponse.json({ error: 'Queue item cannot be scheduled in its current state.' }, { status: 409 });
    }

    await query(
      `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
       VALUES ($1,'POST_SCHEDULED',$2::JSONB)`,
      [admin.id, JSON.stringify({ queueId: parsed.data.queueId, scheduledFor: iso })],
    );

    return NextResponse.json({
      ok: true,
      id: result.rows[0]!.id,
      scheduledFor: result.rows[0]!.scheduled_for,
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Post scheduling failed.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
