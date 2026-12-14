import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;
import { verifySquareSignalEligibility } from '../../../../../lib/social-automation/signal-eligibility';
import type { SquareEventType, SquarePublishingMode, SquareSignalPayload } from '../../../../../lib/social-automation/types';

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403 });
  try {
    const admin = await requireAdmin();
    const parsed = z.object({ queueId: z.coerce.number().int().positive() }).strict().safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: 'Invalid queue ID.' }, { status: 422 });

    const candidate = await query<{
      status: string;
      event_id: string;
      signal_id: string;
      event_type: SquareEventType;
      payload: SquareSignalPayload;
      maximum_signal_age_seconds: number;
      publishing_mode: SquarePublishingMode;
    }>(
      `SELECT q.status,e.id::TEXT AS event_id,e.signal_id::TEXT AS signal_id,
              e.event_type,e.payload,s.maximum_signal_age_seconds,s.publishing_mode
         FROM public.square_post_queue q
         JOIN public.square_signal_events e ON e.id=q.signal_event_id
         CROSS JOIN public.square_settings s
        WHERE q.id=$1 AND s.id=1`,
      [parsed.data.queueId],
    );
    const item = candidate.rows[0];
    if (!item || item.status !== 'AWAITING_APPROVAL') {
      return NextResponse.json({ error: 'Queue item is no longer awaiting approval.' }, { status: 409 });
    }
    const eligibility = await verifySquareSignalEligibility({
      queueId: String(parsed.data.queueId),
      signalId: item.signal_id,
      eventId: item.event_id,
      eventType: item.event_type,
      payload: item.payload,
      maximumSignalAgeSeconds: item.maximum_signal_age_seconds,
      allowFixtureInDryRun: item.publishing_mode === 'DRY_RUN',
    });
    if (!eligibility.eligible) {
      return NextResponse.json({
        error: eligibility.summaryReason,
        reasons: eligibility.reasons,
      }, { status: 409 });
    }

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
