import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireUser } from '../../../../lib/auth';
import { authQuery as query } from '../../../../lib/db';
import { validCsrf } from '../../../../lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const seenSchema = z.object({
  signalId: z.number().int().positive(),
});

const bulkSeenSchema = z.object({
  signalIds: z.array(z.number().int().positive()).min(1).max(50),
});

/** POST /api/notifications/seen — mark one or more signals as seen for the current user */
export async function POST(request: NextRequest) {
  try {
    const user = await requireUser();
    if (!await validCsrf(request)) {
      return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403, headers: noStore });
    }
    const body = await request.json() as unknown;
    // Accept either { signalId } or { signalIds[] }
    const bulkParsed = bulkSeenSchema.safeParse(body);
    const singleParsed = !bulkParsed.success ? seenSchema.safeParse(body) : null;
    if (!bulkParsed.success && !singleParsed?.success) {
      return NextResponse.json({ error: 'signalId or signalIds required' }, { status: 400, headers: noStore });
    }
    const signalIds = bulkParsed.success
      ? bulkParsed.data.signalIds
      : [singleParsed!.data!.signalId];

    // Upsert — idempotent, safe to call multiple times and from multiple tabs
    const result = await query<{ marked_count: number }>(
      `WITH eligible AS (
         SELECT DISTINCT n.user_id, n.signal_id
         FROM public.user_signal_notifications n
         WHERE n.user_id = $1::integer
           AND n.signal_id = ANY($2::bigint[])
       ), inserted AS (
         INSERT INTO public.user_signal_seen (user_id, signal_id, seen_at)
         SELECT user_id, signal_id, NOW() FROM eligible
         ON CONFLICT (user_id, signal_id) DO NOTHING
         RETURNING signal_id
       )
       SELECT COUNT(*)::int AS marked_count FROM eligible`,
      [user.id, signalIds],
    );

    return NextResponse.json({
      ok: true,
      markedCount: Number(result.rows[0]?.marked_count ?? 0),
    }, { headers: noStore });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
    }
    console.error('[notifications/seen] error:', err);
    return NextResponse.json({ error: 'Failed to mark seen' }, { status: 500, headers: noStore });
  }
}

/** GET /api/notifications/seen?since=<ISO> — return unseen new-signal notification IDs for popup deduplication */
export async function GET(request: NextRequest) {
  try {
    const user = await requireUser();
    const sinceParam = request.nextUrl.searchParams.get('since');
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const requested = sinceParam ? Date.parse(sinceParam) : cutoff;
    if (!Number.isFinite(requested)) {
      return NextResponse.json({ error: 'Invalid notification window' }, { status: 400, headers: noStore });
    }
    const since = new Date(Math.max(cutoff, requested)).toISOString();

    const result = await query<{
      signal_id: number;
      symbol: string;
      side: string;
      entry_price: string;
      initial_stop: string;
      tp1: string;
      tp2: string;
      tp3: string;
      strategy_name: string;
      scanner_type: string;
      generated_at: string;
      expires_at: string | null;
      status: string;
      notification_id: number;
      unseen_count: string;
    }>(
      `WITH unseen AS (
       SELECT DISTINCT ON (s.id) s.id AS signal_id, s.symbol, s.side, s.entry_price, s.initial_stop,
              s.tp1, s.tp2, s.tp3, s.strategy_name, s.scanner_type,
              s.generated_at, s.expires_at, s.status,
              n.id AS notification_id, n.created_at
         FROM public.user_signal_notifications n
         JOIN public.market_signals s ON s.id = n.signal_id
         JOIN public.signal_events e ON e.id = n.event_id
        WHERE n.user_id = $1
          AND n.created_at >= $2::TIMESTAMPTZ
          AND e.event_type IN ('NEW_SIGNAL', 'SIGNAL_GENERATED')
          AND public.signal_quality_allows(s.id)
          AND (e.actor_user_id = n.user_id OR e.actor_user_id IS NULL)
          AND (s.status = 'ACTIVE' OR s.generated_at >= $2::TIMESTAMPTZ)
          AND NOT EXISTS (
            SELECT 1 FROM public.user_signal_seen ss
             WHERE ss.user_id = $1 AND ss.signal_id = s.id
          )
        ORDER BY s.id, n.created_at DESC, n.id DESC
      )
      SELECT unseen.*, COUNT(*) OVER ()::text AS unseen_count
        FROM unseen ORDER BY created_at DESC, notification_id DESC
        LIMIT 20`,
      [user.id, since],
    );

    return NextResponse.json({
      ok: true,
      unseenCount: Number(result.rows[0]?.unseen_count ?? 0),
      unseenSignals: result.rows,
    }, { headers: noStore });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
    }
    return NextResponse.json({ error: 'Failed to fetch unseen' }, { status: 500, headers: noStore });
  }
}
