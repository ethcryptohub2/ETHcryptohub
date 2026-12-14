import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '@/lib/auth';
import { validCsrf } from '@/lib/http';
import * as db from '@/lib/db';
const query = db.authQuery ?? db.query;
import { fetchClosedUsdmKlines } from '@/lib/historical-market-data';
import {
  reconstructHistoricalMarketEvidence,
  type HistoricalTimeframe,
} from '@/lib/historical-market-evidence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };
const allowedTimeframes = ['5m', '15m', '1h', '4h'] as const;
const schema = z.object({ limit: z.number().int().min(1).max(500).default(500) }).strict();
const sourceFields = ['BINANCE_USDM_KLINES', 'BINANCE_USDM_PUBLIC_CLOSED_KLINES'];

type SnapshotRow = {
  signal_id: string;
  snapshot_id: string;
  scanner_type: string;
  symbol: string;
  side: string;
  timeframe: string;
  last_candle_close_at: string;
  entry_price: string | null;
  indicator_snapshot: Record<string, unknown> | null;
  volume_snapshot: Record<string, unknown> | null;
  market_structure_snapshot: Record<string, unknown> | null;
  derivatives_snapshot: Record<string, unknown> | null;
  data_sources: unknown;
};

type ValidSnapshotRow = SnapshotRow & {
  scanner_type: 'STANDARD' | 'HIGH_RISK';
  side: 'LONG' | 'SHORT';
  timeframe: HistoricalTimeframe;
  signalTimeMs: number;
};

type SnapshotUpdate = {
  snapshot_id: string;
  indicator_snapshot: Record<string, unknown>;
  volume_snapshot: Record<string, unknown>;
  market_structure_snapshot: Record<string, unknown>;
  derivatives_snapshot: Record<string, unknown>;
  data_sources: string[];
};

function isTimeframe(value: string): value is HistoricalTimeframe {
  return (allowedTimeframes as readonly string[]).includes(value);
}

function isScannerType(value: string): value is 'STANDARD' | 'HIGH_RISK' {
  return value === 'STANDARD' || value === 'HIGH_RISK';
}

function isSignalSide(value: string): value is 'LONG' | 'SHORT' {
  return value === 'LONG' || value === 'SHORT';
}

function timestampMs(value: string) {
  const parsed = Date.parse(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function increment(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function mergeSnapshot(originalValue: unknown, reconstructedSnapshot: Record<string, unknown>, reconstructedAt: string) {
  const original = asRecord(originalValue);
  return {
    ...original,
    ...reconstructedSnapshot,
    reconstruction: {
      source: 'BINANCE_USDM_CLOSED_KLINES',
      observedAt: reconstructedSnapshot.observedAt,
      reconstructedAt,
      calculationVersion: 'canonical-scanner-v1',
    },
    originalEvidence: original.originalEvidence ?? original,
  };
}

function combineSources(value: unknown) {
  const original = Array.isArray(value) ? value.filter((source): source is string => typeof source === 'string') : [];
  return [...new Set([...original, ...sourceFields])];
}

function groupKey(symbol: string, timeframe: string) {
  return `${symbol}|${timeframe}`;
}

async function mapConcurrent<T>(items: T[], concurrency: number, callback: (item: T) => Promise<void>) {
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      await callback(items[index]!);
    }
  }));
}

export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    if (!await validCsrf(request)) {
      return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });
    }

    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid reconstruction limit.' }, { status: 422, headers: noStore });
    }
    const boundedLimit = Math.min(parsed.data.limit, 200);
    const result = await query<SnapshotRow>(`
      SELECT s.id::text AS signal_id,r.id::text AS snapshot_id,
             s.scanner_type,s.symbol,s.side,s.timeframe,
             s.last_candle_close_at::text AS last_candle_close_at,
             s.entry_price::text AS entry_price,
             r.indicator_snapshot,r.volume_snapshot,r.market_structure_snapshot,
             r.derivatives_snapshot,r.data_sources
        FROM public.market_signals s
        JOIN public.signal_research_snapshots r ON r.signal_id=s.id
       WHERE s.generated_at < NOW()-INTERVAL '15 minutes'
         AND s.last_candle_close_at IS NOT NULL
         AND (
           r.indicator_snapshot->>'source' IS DISTINCT FROM 'BINANCE_USDM_CLOSED_KLINES'
           OR r.volume_snapshot->>'source' IS DISTINCT FROM 'BINANCE_USDM_CLOSED_KLINES'
           OR r.market_structure_snapshot->>'source' IS DISTINCT FROM 'BINANCE_USDM_CLOSED_KLINES'
           OR r.derivatives_snapshot->>'source' IS DISTINCT FROM 'BINANCE_USDM_CLOSED_KLINES'
         )
       ORDER BY s.last_candle_close_at,s.id
       LIMIT $1
    `, [boundedLimit]);

    const reconstructedAt = new Date().toISOString();
    const skippedReasons: Record<string, number> = {};
    const groups = new Map<string, {
      symbol: string;
      timeframe: HistoricalTimeframe;
      earliestSignalMs: number;
      latestSignalMs: number;
    }>();
    const validRows: ValidSnapshotRow[] = [];
    for (const row of result.rows) {
      const signalTimeMs = timestampMs(row.last_candle_close_at);
      const timeframe = isTimeframe(row.timeframe) ? row.timeframe : null;
      const scannerType = isScannerType(row.scanner_type) ? row.scanner_type : null;
      const side = isSignalSide(row.side) ? row.side : null;
      if (!signalTimeMs || !timeframe || !scannerType || !side) {
        increment(skippedReasons, !timeframe ? 'UNSUPPORTED_TIMEFRAME' : 'INVALID_SIGNAL_ROW');
        continue;
      }
      validRows.push({ ...row, scanner_type: scannerType, side, timeframe, signalTimeMs });
      const key = groupKey(row.symbol, timeframe);
      const group = groups.get(key) ?? {
        symbol: row.symbol,
        timeframe,
        earliestSignalMs: signalTimeMs,
        latestSignalMs: signalTimeMs,
      };
      group.earliestSignalMs = Math.min(group.earliestSignalMs, signalTimeMs);
      group.latestSignalMs = Math.max(group.latestSignalMs, signalTimeMs);
      groups.set(key, group);
    }

    const rangesByTimeframe = new Map<HistoricalTimeframe, { earliestSignalMs: number; latestSignalMs: number }>();
    for (const row of validRows) {
      const range = rangesByTimeframe.get(row.timeframe) ?? {
        earliestSignalMs: row.signalTimeMs,
        latestSignalMs: row.signalTimeMs,
      };
      range.earliestSignalMs = Math.min(range.earliestSignalMs, row.signalTimeMs);
      range.latestSignalMs = Math.max(range.latestSignalMs, row.signalTimeMs);
      rangesByTimeframe.set(row.timeframe, range);
    }
    for (const [timeframe, range] of rangesByTimeframe) {
      const key = groupKey('BTCUSDT', timeframe);
      const group = groups.get(key);
      if (group) {
        group.earliestSignalMs = Math.min(group.earliestSignalMs, range.earliestSignalMs);
        group.latestSignalMs = Math.max(group.latestSignalMs, range.latestSignalMs);
      } else {
        groups.set(key, { symbol: 'BTCUSDT', timeframe, ...range });
      }
    }

    const candlesByGroup = new Map<string, Awaited<ReturnType<typeof fetchClosedUsdmKlines>>>();
    const fetchFailures = new Map<string, string>();
    const groupEntries = [...groups.entries()];
    await mapConcurrent(groupEntries, 3, async ([key, group]) => {
      try {
        candlesByGroup.set(key, await fetchClosedUsdmKlines(group));
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'BINANCE_USDM_FETCH_FAILED';
        fetchFailures.set(key, reason);
      }
    });

    const updates: SnapshotUpdate[] = [];
    for (const row of validRows) {
      const key = groupKey(row.symbol, row.timeframe);
      const btcKey = groupKey('BTCUSDT', row.timeframe);
      const fetchFailure = fetchFailures.get(key) ?? fetchFailures.get(btcKey);
      if (fetchFailure) {
        increment(skippedReasons, fetchFailure);
        continue;
      }
      const evidence = reconstructHistoricalMarketEvidence({
        scannerType: row.scanner_type,
        timeframe: row.timeframe,
        side: row.side,
        signalTimeMs: row.signalTimeMs,
        entryPrice: row.entry_price === null ? null : Number(row.entry_price),
        symbolCandles: candlesByGroup.get(key) ?? [],
        btcCandles: candlesByGroup.get(btcKey) ?? [],
      });
      if (!evidence.ok) {
        increment(skippedReasons, evidence.reason);
        continue;
      }

      updates.push({
        snapshot_id: row.snapshot_id,
        indicator_snapshot: mergeSnapshot(row.indicator_snapshot, { ...evidence.indicatorSnapshot, reconstructedAt }, reconstructedAt),
        volume_snapshot: mergeSnapshot(row.volume_snapshot, { ...evidence.volumeSnapshot, reconstructedAt }, reconstructedAt),
        market_structure_snapshot: mergeSnapshot(row.market_structure_snapshot, { ...evidence.marketStructureSnapshot, reconstructedAt }, reconstructedAt),
        derivatives_snapshot: mergeSnapshot(row.derivatives_snapshot, { ...evidence.derivativesSnapshot, reconstructedAt }, reconstructedAt),
        data_sources: combineSources(row.data_sources),
      });
    }

    let applied = 0;
    let verified = 0;
    for (let offset = 0; offset < updates.length; offset += 100) {
      const batch = updates.slice(offset, offset + 100);
      const updated = await query(`
        UPDATE public.signal_research_snapshots AS snapshot
           SET indicator_snapshot=payload.indicator_snapshot,
               volume_snapshot=payload.volume_snapshot,
               market_structure_snapshot=payload.market_structure_snapshot,
               derivatives_snapshot=payload.derivatives_snapshot,
               data_sources=payload.data_sources
          FROM jsonb_to_recordset($1::jsonb) AS payload(
            snapshot_id text,
            indicator_snapshot jsonb,
            volume_snapshot jsonb,
            market_structure_snapshot jsonb,
            derivatives_snapshot jsonb,
            data_sources jsonb
          )
         WHERE snapshot.id=payload.snapshot_id::bigint
      `, [JSON.stringify(batch)]);
      applied += updated.rowCount ?? 0;
      const ids = batch.map((item) => item.snapshot_id);
      const verification = await query(`
        SELECT COUNT(*)::int AS verified
          FROM public.signal_research_snapshots
         WHERE id=ANY($1::bigint[])
           AND indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
           AND volume_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
           AND market_structure_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
           AND derivatives_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
      `, [ids]);
      verified += verification.rows[0]?.verified ?? 0;
    }

    return NextResponse.json({
      ok: true,
      requestedLimit: boundedLimit,
      candidates: result.rows.length,
      fetchGroups: groups.size,
      reconstructed: updates.length,
      applied,
      verified,
      skipped: result.rows.length - updates.length,
      skippedReasons,
    }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    }
    console.error('[market-evidence-reconstruction]', error);
    return NextResponse.json({ error: 'Historical evidence reconstruction failed.' }, { status: 500, headers: noStore });
  }
}
