import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pool, query, assertDatabaseTargetIsolation } from '../lib/db.ts';
import { fetchClosedUsdmKlines } from '../lib/historical-market-data.ts';
import { reconstructHistoricalMarketEvidence } from '../lib/historical-market-evidence.ts';

const STAGING_PROJECT_REF = 'ghecpkpaxbrvehquhzkr';
const SOURCE_FIELDS = ['BINANCE_USDM_KLINES', 'BINANCE_USDM_PUBLIC_CLOSED_KLINES'];
const timeframeMs = { '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000 };
const applyChanges = process.argv.includes('--apply');
const outputPath = process.argv.find((argument) => argument.startsWith('--output='))?.slice(9);
const reconstructedAt = new Date().toISOString();

function databaseProjectRef() {
  const connectionString = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
  const host = connectionString
    ? new URL(connectionString).hostname
    : process.env.SUPABASE_DB_HOST?.trim() ?? '';
  const directRef = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(host)?.[1];
  if (directRef) return directRef.toLowerCase();
  const username = connectionString
    ? decodeURIComponent(new URL(connectionString).username)
    : process.env.SUPABASE_DB_USER?.trim() ?? '';
  return /^postgres\.([a-z0-9-]+)$/i.exec(username)?.[1]?.toLowerCase() ?? null;
}

function assertVerifiedStagingTarget() {
  assertDatabaseTargetIsolation(process.env);
  if (databaseProjectRef() !== STAGING_PROJECT_REF) {
    throw new Error('Historical reconstruction requires the verified SmartExit Staging database.');
  }
}

function timeframeFor(value) {
  return Object.hasOwn(timeframeMs, value) ? value : null;
}

function timestampMs(value) {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function increment(counts, key) {
  counts[key] = (counts[key] ?? 0) + 1;
}

async function mapConcurrent(items, concurrency, callback) {
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      await callback(items[index]);
    }
  }));
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function mergeSnapshot(originalValue, reconstructedSnapshot) {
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

function combineSources(value) {
  const original = Array.isArray(value) ? value.filter((source) => typeof source === 'string') : [];
  return [...new Set([...original, ...SOURCE_FIELDS])];
}

function keyFor(symbol, timeframe) {
  return `${symbol}|${timeframe}`;
}

async function main() {
  assertVerifiedStagingTarget();

  const result = await query(`
    SELECT s.id::text AS signal_id,
           snapshot.id::text AS snapshot_id,
           s.scanner_type,s.symbol,s.side,s.timeframe,
           s.last_candle_close_at::text AS last_candle_close_at,
           s.entry_price::text AS entry_price,
           snapshot.indicator_snapshot,snapshot.volume_snapshot,
           snapshot.market_structure_snapshot,snapshot.derivatives_snapshot,
           snapshot.data_sources
      FROM public.market_signals s
      JOIN public.signal_research_snapshots snapshot ON snapshot.signal_id=s.id
     WHERE s.generated_at < NOW()-INTERVAL '15 minutes'
       AND s.last_candle_close_at IS NOT NULL
     ORDER BY s.last_candle_close_at,s.id
  `);

  const report = {
    mode: applyChanges ? 'apply' : 'dry-run',
    databaseProjectRef: STAGING_PROJECT_REF,
    signalsRead: result.rows.length,
    eligibleSignals: 0,
    reconstructed: 0,
    skipped: 0,
    fetchGroups: 0,
    fetchFailures: {},
    reconstructionFailures: {},
    applied: 0,
    verification: null,
  };
  const rowsByGroup = new Map();
  const timeframeRanges = new Map();
  const eligibleRows = [];

  for (const row of result.rows) {
    const timeframe = timeframeFor(row.timeframe);
    const signalTime = timestampMs(row.last_candle_close_at);
    if (!timeframe || !signalTime ||
        !['STANDARD', 'HIGH_RISK'].includes(row.scanner_type) ||
        !['LONG', 'SHORT'].includes(row.side)) {
      report.skipped += 1;
      increment(report.reconstructionFailures, !timeframe ? 'UNSUPPORTED_TIMEFRAME' : 'INVALID_SIGNAL_ROW');
      continue;
    }
    const normalized = {
      ...row,
      timeframe,
      signalTime,
      entryPrice: row.entry_price === null ? null : Number(row.entry_price),
    };
    eligibleRows.push(normalized);
    report.eligibleSignals += 1;
    const groupKey = keyFor(row.symbol, timeframe);
    const group = rowsByGroup.get(groupKey) ?? {
      symbol: row.symbol,
      timeframe,
      earliest: signalTime,
      latest: signalTime,
      rows: [],
    };
    group.earliest = Math.min(group.earliest, signalTime);
    group.latest = Math.max(group.latest, signalTime);
    group.rows.push(normalized);
    rowsByGroup.set(groupKey, group);
    const range = timeframeRanges.get(timeframe) ?? { earliest: signalTime, latest: signalTime };
    range.earliest = Math.min(range.earliest, signalTime);
    range.latest = Math.max(range.latest, signalTime);
    timeframeRanges.set(timeframe, range);
  }

  for (const [timeframe, range] of timeframeRanges) {
    const key = keyFor('BTCUSDT', timeframe);
    const existing = rowsByGroup.get(key);
    if (existing) {
      existing.earliest = Math.min(existing.earliest, range.earliest);
      existing.latest = Math.max(existing.latest, range.latest);
    } else {
      rowsByGroup.set(key, {
        symbol: 'BTCUSDT',
        timeframe,
        earliest: range.earliest,
        latest: range.latest,
        rows: [],
      });
    }
  }

  const candlesByGroup = new Map();
  const failuresByGroup = new Map();
  const groups = [...rowsByGroup.values()];
  report.fetchGroups = groups.length;
  await mapConcurrent(groups, 3, async (group) => {
    try {
      candlesByGroup.set(keyFor(group.symbol, group.timeframe), await fetchClosedUsdmKlines({
        symbol: group.symbol,
        timeframe: group.timeframe,
        earliestSignalMs: group.earliest,
        latestSignalMs: group.latest,
      }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'BINANCE_USDM_FETCH_FAILED';
      failuresByGroup.set(keyFor(group.symbol, group.timeframe), reason);
      increment(report.fetchFailures, reason);
    }
  });

  const updates = [];
  for (const row of eligibleRows) {
    const key = keyFor(row.symbol, row.timeframe);
    const fetchFailure = failuresByGroup.get(key);
    const btcKey = keyFor('BTCUSDT', row.timeframe);
    if (fetchFailure || failuresByGroup.has(btcKey)) {
      report.skipped += 1;
      increment(report.reconstructionFailures, fetchFailure ?? failuresByGroup.get(btcKey));
      continue;
    }
    const evidence = reconstructHistoricalMarketEvidence({
      scannerType: row.scanner_type,
      timeframe: row.timeframe,
      side: row.side,
      signalTimeMs: row.signalTime,
      entryPrice: Number.isFinite(row.entryPrice) ? row.entryPrice : null,
      symbolCandles: candlesByGroup.get(key) ?? [],
      btcCandles: candlesByGroup.get(btcKey) ?? [],
    });
    if (!evidence.ok) {
      report.skipped += 1;
      increment(report.reconstructionFailures, evidence.reason);
      continue;
    }

    updates.push({
      snapshot_id: row.snapshot_id,
      indicator_snapshot: mergeSnapshot(row.indicator_snapshot, {
        ...evidence.indicatorSnapshot,
        reconstructedAt,
      }),
      volume_snapshot: mergeSnapshot(row.volume_snapshot, {
        ...evidence.volumeSnapshot,
        reconstructedAt,
      }),
      market_structure_snapshot: mergeSnapshot(row.market_structure_snapshot, {
        ...evidence.marketStructureSnapshot,
        reconstructedAt,
      }),
      derivatives_snapshot: mergeSnapshot(row.derivatives_snapshot, {
        ...evidence.derivativesSnapshot,
        reconstructedAt,
      }),
      data_sources: combineSources(row.data_sources),
    });
  }
  report.reconstructed = updates.length;

  if (applyChanges) {
    for (let offset = 0; offset < updates.length; offset += 100) {
      const batch = updates.slice(offset, offset + 100);
      const applied = await query(`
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
      report.applied += applied.rowCount ?? 0;
    }
    const verified = await query(`
      SELECT COUNT(*)::int AS verified
        FROM public.signal_research_snapshots
       WHERE indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
         AND volume_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
         AND market_structure_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
         AND derivatives_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
    `);
    report.verification = { snapshotsWithAllFourSources: verified.rows[0]?.verified ?? 0 };
  }

  if (outputPath) await writeFile(resolve(outputPath), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

try {
  await main();
} finally {
  await pool().end();
}
