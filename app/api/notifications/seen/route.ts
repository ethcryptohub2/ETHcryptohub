import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireUser } from '../../../../lib/auth';
import { query } from '../../../../lib/db';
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
    await query(
      `INSERT INTO public.user_signal_seen (user_id, signal_id, seen_at)
       SELECT DISTINCT n.user_id, n.signal_id, NOW()
         FROM public.user_signal_notifications n
        WHERE n.user_id = $1::integer AND n.signal_id = ANY($2::bigint[])
       ON CONFLICT (user_id, signal_id) DO NOTHING`,
      [user.id, signalIds],
    );

    return NextResponse.json({ ok: true, markedCount: signalIds.length }, { headers: noStore });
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
    const since = sinceParam ? new Date(sinceParam).toISOString() : new Date(Date.now() - 24 * 3600 * 1000).toISOString();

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
    }>(
      `SELECT s.id AS signal_id, s.symbol, s.side, s.entry_price, s.initial_stop,
              s.tp1, s.tp2, s.tp3, s.strategy_name, s.scanner_type,
              s.generated_at, s.expires_at, s.status,
              n.id AS notification_id
         FROM public.user_signal_notifications n
         JOIN public.market_signals s ON s.id = n.signal_id
        WHERE n.user_id = $1
          AND n.created_at >= $2::TIMESTAMPTZ
          AND (s.status = 'ACTIVE' OR s.generated_at >= $2::TIMESTAMPTZ)
          AND NOT EXISTS (
            SELECT 1 FROM public.user_signal_seen ss
             WHERE ss.user_id = $1 AND ss.signal_id = s.id
          )
        ORDER BY n.created_at DESC
        LIMIT 20`,
      [user.id, since],
    );

    return NextResponse.json({ ok: true, unseenSignals: result.rows }, { headers: noStore });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
    }
    return NextResponse.json({ error: 'Failed to fetch unseen' }, { status: 500, headers: noStore });
  }
}
