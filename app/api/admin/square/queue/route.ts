import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const parsed = z.object({
      page: z.coerce.number().int().min(1).max(10000).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(25),
      status: z.string().optional(),
    }).safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid queue filters.' }, { status: 422 });
    const values: unknown[] = [];
    const where = parsed.data.status ? (values.push(parsed.data.status), 'WHERE q.status=$1') : '';
    const count = await query<{ total: string }>(
      `SELECT COUNT(*)::TEXT AS total FROM public.square_post_queue q ${where}`,
      values,
    );
    const offset = (parsed.data.page - 1) * parsed.data.pageSize;
    const rows = await query(
      `SELECT q.id::TEXT AS id,q.status,q.attempt_count,q.next_attempt_at,q.lease_owner,q.lease_until,
              q.content,COALESCE(q.custom_content_edited,FALSE) AS custom_content_edited,
              q.scheduled_for,q.approved_at,q.cancelled_at,
              q.error_code,q.error_reason,q.created_at,q.updated_at,
              e.event_type,e.payload,e.signal_id::TEXT AS signal_id,
              s.symbol,s.scanner_type,s.side,s.status AS signal_status,s.expires_at AS signal_expires_at,
              COALESCE(d.quality_score, s.quality_score) AS quality_score,
              d.risk_reward::TEXT AS risk_reward,
              d.decision_status,
              d.deterministic_approved,
              COALESCE(
                NULLIF(d.ai_advisory->>'decision',''),
                NULLIF(d.ai_advisory->>'ai_verdict',''),
                NULLIF(d.ai_advisory->>'verdict',''),
                NULLIF(d.ai_advisory->>'status','')
              ) AS ai_verdict,
              h.post_id,h.public_url,h.chart_url,q.chart_asset_id::TEXT AS chart_asset_id
         FROM public.square_post_queue q
         JOIN public.square_signal_events e ON e.id=q.signal_event_id
         JOIN public.market_signals s ON s.id=e.signal_id
         LEFT JOIN LATERAL (
           SELECT quality_score,risk_reward,decision_status,deterministic_approved,ai_advisory
             FROM public.signal_quality_decisions
            WHERE (s.quality_decision_id IS NOT NULL AND id=s.quality_decision_id)
               OR signal_id=s.id
               OR signal_key=s.signal_key
            ORDER BY (s.quality_decision_id IS NOT NULL AND id=s.quality_decision_id) DESC, created_at DESC, id DESC
            LIMIT 1
         ) d ON TRUE
         LEFT JOIN LATERAL (
           SELECT post_id,public_url,chart_url FROM public.square_post_history
            WHERE queue_id=q.id ORDER BY created_at DESC LIMIT 1
         ) h ON TRUE
         ${where}
        ORDER BY CASE WHEN q.status='SCHEDULED' THEN 0 ELSE 1 END, q.created_at DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, parsed.data.pageSize, offset],
    );
    return NextResponse.json({ ok: true, items: rows.rows, total: Number(count.rows[0]?.total ?? 0) }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Square queue unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
