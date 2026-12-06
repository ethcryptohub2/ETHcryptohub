import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { evaluateSignalQuality } from '../lib/signal-quality-supervisor.ts';
import { assertDatabaseTargetIsolation, isDatabaseConfigured, pool, query } from '../lib/db.ts';

const STAGING_PROJECT_REF = 'ghecpkpaxbrvehquhzkr';
const output = process.argv.find((argument) => argument.startsWith('--output='))?.slice(9);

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
    throw new Error('Signal-quality backtest requires the verified SmartExit Staging database.');
  }
}

let queryStarted = false;

function metrics(rows) {
  const realized = rows.map((row) => row.netPnl).filter((value) => typeof value === 'number' && Number.isFinite(value));
  const wins = realized.filter((value) => value > 0);
  const losses = realized.filter((value) => value < 0);
  const grossProfit = wins.reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(losses.reduce((sum, value) => sum + value, 0));
  let equity = 0; let peak = 0; let drawdown = 0;
  for (const value of realized) { equity += value; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, peak - equity); }
  return {
    signals: rows.length,
    verifiedTrades: realized.length,
    wins: wins.length,
    losses: losses.length,
    winRate: realized.length ? wins.length / realized.length : null,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    expectancy: realized.length ? equity / realized.length : null,
    netPnl: equity,
    maximumDrawdown: drawdown,
    missed: rows.filter((row) => row.status === 'MISSED').length,
  };
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestampMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value !== 'string') return Number.NaN;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return Date.parse(value);
}

function direction(value, allowNeutral = false) {
  if (value === 'BULLISH' || value === 'BEARISH' || (allowNeutral && value === 'NEUTRAL')) return value;
  return 'UNAVAILABLE';
}

export function resolveStructureAlignment(row) {
  const hasExplicitAlignment = typeof row.structure_aligned === 'boolean';
  if (row.structure_source !== 'BINANCE_USDM_CLOSED_KLINES') return null;

  const generatedAt = timestampMs(row.generated_at);
  const candleCloseAt = timestampMs(row.last_candle_close_at);
  const observedAt = timestampMs(row.structure_observed_at);
  const entryPrice = finiteNumber(row.entry_price);
  const support = finiteNumber(row.support_lvl);
  const resistance = finiteNumber(row.resistance_lvl);
  const timeframe = /^(\d+)(m|h)$/.exec(row.timeframe ?? '');
  if (
    !Number.isFinite(generatedAt) ||
    !Number.isFinite(candleCloseAt) ||
    !Number.isFinite(observedAt) ||
    !timeframe ||
    observedAt > generatedAt ||
    candleCloseAt > generatedAt
  ) return null;

  const intervalMs = Number(timeframe[1]) * (timeframe[2] === 'h' ? 3_600_000 : 60_000);
  const candleAgeMs = generatedAt - candleCloseAt;
  if (candleAgeMs < 0 || candleAgeMs > Math.max(intervalMs * 1.5, 5 * 60_000)) return null;

  if (hasExplicitAlignment) return row.structure_aligned;
  if (row.scanner_type !== 'STANDARD' || entryPrice === null || support === null || resistance === null) return null;
  if (row.side === 'SHORT' || row.side === 'LONG') return support < entryPrice && entryPrice < resistance;
  return null;
}

export function chronologicalFoldRanges(length, warmup, foldCount = 5) {
  if (!Number.isInteger(length) || !Number.isInteger(warmup) || !Number.isInteger(foldCount) ||
      length < 0 || warmup < 0 || warmup > length || foldCount < 1) {
    throw new RangeError('Invalid chronological fold dimensions.');
  }
  const remaining = length - warmup;
  const ranges = [];
  for (let index = 0; index < foldCount; index += 1) {
    const start = warmup + Math.floor(remaining * index / foldCount);
    const end = warmup + Math.floor(remaining * (index + 1) / foldCount);
    if (end > start) ranges.push({ start, end });
  }
  return ranges;
}

export function summarizeZeroOosDiagnosis(input) {
  const oosVerified = input.outOfSampleBaseline?.verifiedTrades ?? 0;
  const oosProposedTrades = input.outOfSampleProposed?.verifiedTrades ?? 0;
  const oosProposedPf = input.outOfSampleProposed?.profitFactor ?? null;
  const oosProposedExp = input.outOfSampleProposed?.expectancy ?? null;
  const liveTradingAuthorized =
    oosProposedTrades >= 30 &&
    oosProposedPf !== null && oosProposedPf > 1.2 &&
    oosProposedExp !== null && oosProposedExp > 0;
  return {
    circuitBreakerDeadlocked: input.deadlockAt !== null,
    deadlockSignalIndex: input.deadlockSignalIndex,
    deadlockAt: input.deadlockAt,
    rejectedByCircuitBreaker: input.rejectedByCircuitBreaker,
    oosVerifiedTrades: oosVerified,
    statelessOosApprovals: input.statelessOosApprovals,
    liveTradingAuthorized,
  };
}

function mappedInput(row, approvedToday, consecutiveLosses) {
  const ema9 = finiteNumber(row.ema9);
  const ema20 = finiteNumber(row.ema20);
  const emaDirection = row.ema_dir ??
    (ema9 !== null && ema20 !== null ? (ema9 > ema20 ? 'BULLISH' : ema9 < ema20 ? 'BEARISH' : 'MIXED') : 'UNAVAILABLE');
  const entryPrice = finiteNumber(row.entry_price);
  return {
    scannerType: row.scanner_type,
    symbol: row.symbol,
    side: row.side,
    timeframe: row.timeframe,
    generatedAtMs: timestampMs(row.generated_at),
    evaluatedAtMs: timestampMs(row.generated_at),
    entryPrice,
    stopLoss: finiteNumber(row.initial_stop),
    tp1: finiteNumber(row.tp1),
    tp2: finiteNumber(row.tp2),
    tp3: finiteNumber(row.tp3),
    setupScore: finiteNumber(row.setup_score),
    quoteVolume24h: finiteNumber(row.quote_volume),
    relativeVolume: finiteNumber(row.relative_volume),
    atr: finiteNumber(row.atr),
    supertrend: direction(row.supertrend_dir),
    emaDirection: direction(emaDirection),
    btcRegime: direction(row.btc_regime, true),
    structureAligned: resolveStructureAlignment(row),
    rsi: finiteNumber(row.rsi14),
    macdLine: finiteNumber(row.macd_line),
    macdSignal: finiteNumber(row.macd_signal),
    macdHistogram: finiteNumber(row.macd_histogram),
    adx: finiteNumber(row.adx14),
    vwap: finiteNumber(row.vwap),
    ema9,
    ema20,
    ema50: finiteNumber(row.ema50),
    ema200: finiteNumber(row.ema200),
    support: finiteNumber(row.support_lvl),
    resistance: finiteNumber(row.resistance_lvl),
    priceChangePercent24h: finiteNumber(row.price_change_pct),
    duplicate: false,
    approvedToday,
    consecutiveLosses,
  };
}

async function main() {
  assertVerifiedStagingTarget();
  queryStarted = true;
  const result = await query(`SELECT s.id::text, s.scanner_type, s.symbol, s.side, s.timeframe,
      s.generated_at, s.status, s.setup_score, s.entry_price::text, s.initial_stop::text,
      s.tp1::text, s.tp2::text, s.tp3::text,
      s.last_candle_close_at,
      snapshot.market_structure_snapshot->>'source' AS structure_source,
      snapshot.market_structure_snapshot->>'support' AS support_lvl,
      snapshot.market_structure_snapshot->>'resistance' AS resistance_lvl,
      snapshot.market_structure_snapshot->>'observedAt' AS structure_observed_at,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN COALESCE(snapshot.indicator_snapshot->'ema'->>'ema9',snapshot.indicator_snapshot->'context'->>'ema9') END AS ema9,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN COALESCE(snapshot.indicator_snapshot->'ema'->>'ema20',snapshot.indicator_snapshot->'context'->>'ema20') END AS ema20,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'ema'->>'ema50' END AS ema50,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'ema'->>'ema200' END AS ema200,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'indicators'->>'rsi14' END AS rsi14,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'indicators'->>'macdLine' END AS macd_line,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'indicators'->>'macdSignal' END AS macd_signal,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'indicators'->>'macdHistogram' END AS macd_histogram,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'indicators'->>'adx14' END AS adx14,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'indicators'->>'rollingVwap20' END AS vwap,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->>'priceChangePercent24h' END AS price_change_pct,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'ema'->>'direction' END AS ema_dir,
      CASE WHEN jsonb_typeof(snapshot.market_structure_snapshot->'structureAligned')='boolean'
        THEN (snapshot.market_structure_snapshot->>'structureAligned')::boolean END AS structure_aligned,
      CASE WHEN snapshot.volume_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.volume_snapshot->>'quoteVolume24h' END AS quote_volume,
      CASE WHEN snapshot.volume_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.volume_snapshot->>'relativeVolume' END AS relative_volume,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'supertrend'->>'atr' END AS atr,
      CASE WHEN snapshot.indicator_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.indicator_snapshot->'supertrend'->>'direction' END AS supertrend_dir,
      CASE WHEN snapshot.derivatives_snapshot->>'source'='BINANCE_USDM_CLOSED_KLINES'
        THEN snapshot.derivatives_snapshot->>'btcRegime' END AS btc_regime,
      execution.net_realized_pnl::float8 AS net_pnl, execution.closed_at
    FROM public.market_signals s
    LEFT JOIN public.signal_research_snapshots snapshot ON snapshot.signal_id=s.id
    LEFT JOIN LATERAL (
      SELECT SUM(net_realized_pnl)::numeric AS net_realized_pnl, MAX(closed_at) AS closed_at
      FROM public.trade_executions e
      WHERE e.signal_id=s.id AND e.exchange='BINANCE' AND e.environment='DEMO'
        AND e.execution_status='CLOSED' AND e.reconciliation_status='RECONCILED'
        AND e.net_realized_pnl IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.binance_demo_reconciliation_records evidence
          WHERE evidence.user_id=e.user_id AND evidence.symbol=e.symbol
            AND evidence.matched_execution_id=e.id AND evidence.record_type='TRADE_FILL'
        )
    ) execution ON TRUE
    WHERE s.generated_at < NOW() - INTERVAL '15 minutes'
    ORDER BY s.generated_at, s.id`);
  const rows = result.rows;
  const normalized = rows.map((row) => ({ ...row, netPnl: row.net_pnl === null ? null : Number(row.net_pnl) }));
  const approved = [];
  const statelessApproved = [];
  const approvedClosures = [];
  const rejectionReasonCounts = new Map();
  const rejectionReasonCountsByScanner = new Map();
  let consecutiveLosses = 0; let day = ''; let approvedToday = 0;
  let deadlockSignalIndex = null; let deadlockAt = null;
  for (let index = 0; index < normalized.length; index += 1) {
    const row = normalized[index];
    const signalAt = timestampMs(row.generated_at);
    const signalDay = new Date(signalAt).toISOString().slice(0, 10);
    if (signalDay !== day) {
      day = signalDay;
      approvedToday = 0;
    }
    while (approvedClosures.length > 0 && approvedClosures[0].at <= signalAt) {
      const event = approvedClosures.shift();
      consecutiveLosses = event.pnl < 0 ? consecutiveLosses + 1 : 0;
    }
    if (consecutiveLosses >= 2 && deadlockAt === null) {
      deadlockSignalIndex = index;
      deadlockAt = row.generated_at instanceof Date ? row.generated_at.toISOString() : String(row.generated_at);
    }
    const baseInput = mappedInput(row, approvedToday, consecutiveLosses);
    const decision = evaluateSignalQuality(baseInput);
    const statelessDecision = evaluateSignalQuality({ ...baseInput, approvedToday: 0, consecutiveLosses: 0 });
    if (statelessDecision.approved) {
      statelessApproved.push({ ...row, qualityScore: statelessDecision.score });
    }
    for (const reason of decision.reasons) {
      rejectionReasonCounts.set(reason, (rejectionReasonCounts.get(reason) ?? 0) + 1);
      const strategyCounts = rejectionReasonCountsByScanner.get(row.scanner_type) ?? new Map();
      strategyCounts.set(reason, (strategyCounts.get(reason) ?? 0) + 1);
      rejectionReasonCountsByScanner.set(row.scanner_type, strategyCounts);
    }
    if (decision.approved) {
      approvedToday += 1;
      approved.push({ ...row, qualityScore: decision.score });
      if (row.closed_at && row.netPnl !== null && Number.isFinite(row.netPnl)) {
        approvedClosures.push({ at: timestampMs(row.closed_at), pnl: row.netPnl });
        approvedClosures.sort((a, b) => a.at - b.at);
      }
    }
  }
  const warmup = Math.floor(rows.length * 0.3);
  const testRows = normalized.slice(warmup);
  const approvedIds = new Set(approved.map((row) => row.id));
  const statelessApprovedIds = new Set(statelessApproved.map((row) => row.id));
  const folds = chronologicalFoldRanges(rows.length, warmup).map(({ start, end }) => {
    const test = normalized.slice(start, end);
    return {
      trainingEnd: normalized[start - 1]?.generated_at ?? null,
      testStart: test[0]?.generated_at ?? null,
      testEnd: test.at(-1)?.generated_at ?? null,
      baseline: metrics(test),
      proposed: metrics(test.filter((row) => approvedIds.has(row.id))),
    };
  });

  const verifiedRows = normalized.filter((row) => row.netPnl !== null);
  const verifiedWarmup = Math.floor(verifiedRows.length * 0.3);
  const verifiedOos = verifiedRows.slice(verifiedWarmup);
  const verifiedFolds = chronologicalFoldRanges(verifiedRows.length, verifiedWarmup).map(({ start, end }) => {
    const test = verifiedRows.slice(start, end);
    return {
      trainingEnd: verifiedRows[start - 1]?.generated_at ?? null,
      testStart: test[0]?.generated_at ?? null,
      testEnd: test.at(-1)?.generated_at ?? null,
      baseline: metrics(test),
      proposed: metrics(test.filter((row) => approvedIds.has(row.id))),
    };
  });
  const strategyResults = Object.fromEntries(['STANDARD', 'HIGH_RISK'].map((scannerType) => {
    const allSignals = normalized.filter((row) => row.scanner_type === scannerType);
    const strategyApproved = approved.filter((row) => row.scanner_type === scannerType);
    const oosSignals = testRows.filter((row) => row.scanner_type === scannerType);
    const strategyVerified = verifiedRows.filter((row) => row.scanner_type === scannerType);
    const strategyVerifiedOos = strategyVerified.slice(Math.floor(strategyVerified.length * 0.3));
    const strategyApprovedIds = new Set(strategyApproved.map((row) => row.id));
    return [scannerType, {
      completeHistory: {
        baseline: metrics(allSignals),
        proposed: metrics(strategyApproved),
        statelessDiagnostic: metrics(allSignals.filter((row) => statelessApprovedIds.has(row.id))),
      },
      outOfSample: {
        baseline: metrics(oosSignals),
        proposed: metrics(oosSignals.filter((row) => strategyApprovedIds.has(row.id))),
        statelessDiagnostic: metrics(oosSignals.filter((row) => statelessApprovedIds.has(row.id))),
      },
      verifiedTradeHorizon: {
        baseline: metrics(strategyVerifiedOos),
        proposed: metrics(strategyVerifiedOos.filter((row) => strategyApprovedIds.has(row.id))),
        statelessDiagnostic: metrics(strategyVerifiedOos.filter((row) => statelessApprovedIds.has(row.id))),
      },
    }];
  }));
  const trainEnd = Math.floor(rows.length * 0.5);
  const valEnd = Math.floor(rows.length * 0.75);
  const trainValidationHoldout = {
    train: {
      baseline: metrics(normalized.slice(0, trainEnd)),
      proposed: metrics(normalized.slice(0, trainEnd).filter((row) => approvedIds.has(row.id))),
    },
    validation: {
      baseline: metrics(normalized.slice(trainEnd, valEnd)),
      proposed: metrics(normalized.slice(trainEnd, valEnd).filter((row) => approvedIds.has(row.id))),
    },
    holdout: {
      baseline: metrics(normalized.slice(valEnd)),
      proposed: metrics(normalized.slice(valEnd).filter((row) => approvedIds.has(row.id))),
    },
  };
  const regimeBreakdown = Object.fromEntries(
    ['BULLISH', 'BEARISH', 'NEUTRAL', 'UNAVAILABLE'].map((regime) => {
      const subset = normalized.filter((row) => direction(row.btc_regime, true) === regime);
      return [regime, {
        baseline: metrics(subset),
        proposed: metrics(subset.filter((row) => approvedIds.has(row.id))),
      }];
    }),
  );
  const formatCounts = (counts) => Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));

  const outOfSampleBaseline = metrics(testRows);
  const outOfSampleProposed = metrics(testRows.filter((row) => approvedIds.has(row.id)));
  const zeroOosDiagnosis = summarizeZeroOosDiagnosis({
    outOfSampleBaseline,
    outOfSampleProposed,
    deadlockSignalIndex,
    deadlockAt,
    rejectedByCircuitBreaker: rejectionReasonCounts.get('CONSECUTIVE_LOSS_CIRCUIT_BREAKER') ?? 0,
    statelessOosApprovals: {
      STANDARD: strategyResults.STANDARD.outOfSample.statelessDiagnostic.signals,
      HIGH_RISK: strategyResults.HIGH_RISK.outOfSample.statelessDiagnostic.signals,
    },
  });

  const report = {
    generatedAt: new Date().toISOString(),
    methodology: 'Fixed policy; chronological 30% warmup followed by five equal, non-overlapping forward test folds plus 50/25/25 train/validation/holdout split. Decisions use only signal-time snapshots and prior approved closed outcomes; daily caps reset at UTC day boundaries while the loss breaker persists across days.',
    caveats: ['Historical MFE/MAE is unavailable from signal rows alone.', 'Missing net P&L is excluded from financial metrics.', 'Results do not authorize customer enforcement.'],
    policy: { minimumScore: 85, minimumRiskReward: 2, maximumApprovedDaily: 5, maximumConsecutiveLosses: 2, minimumQuoteVolume: 10_000_000 },
    zeroOosDiagnosis,
    completeHistory: metrics(normalized),
    completeHistoryProposed: metrics(approved),
    outOfSampleBaseline,
    outOfSampleProposed,
    trainValidationHoldout,
    regimeBreakdown,
    folds,
    verifiedTradeHorizonBaseline: metrics(verifiedOos),
    verifiedTradeHorizonProposed: metrics(verifiedOos.filter((row) => approvedIds.has(row.id))),
    verifiedFolds,
    strategyResults,
    rejectionReasonCounts: formatCounts(rejectionReasonCounts),
    rejectionReasonCountsByScanner: Object.fromEntries(
      [...rejectionReasonCountsByScanner.entries()].map(([scannerType, counts]) => [scannerType, formatCounts(counts)]),
    ),
  };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (output) await writeFile(output, serialized, 'utf8');
  process.stdout.write(serialized);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } finally {
    if (queryStarted && isDatabaseConfigured()) await pool().end();
  }
}
