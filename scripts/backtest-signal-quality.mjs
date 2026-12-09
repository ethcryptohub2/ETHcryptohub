import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';
import {
  computeSignalExecutionCosts,
  DEFAULT_SIGNAL_QUALITY_POLICY,
  evaluateSignalQuality,
} from '../lib/signal-quality-supervisor.ts';
import { assertDatabaseTargetIsolation, isDatabaseConfigured, pool, query } from '../lib/db.ts';

const STAGING_PROJECT_REF = 'ghecpkpaxbrvehquhzkr';
const output = process.argv.find((argument) => argument.startsWith('--output='))?.slice(9);

function databaseProjectRef() {
  const connectionString = process.env.NEON_DATABASE_URL ?? process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
  const host = connectionString
    ? new URL(connectionString).hostname
    : process.env.SUPABASE_DB_HOST?.trim() ?? '';
  if (/\.neon\.tech$/i.test(host)) return 'neon';
  const directRef = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(host)?.[1];
  if (directRef) return directRef.toLowerCase();
  const username = connectionString
    ? decodeURIComponent(new URL(connectionString).username)
    : process.env.SUPABASE_DB_USER?.trim() ?? '';
  return /^postgres\.([a-z0-9-]+)$/i.exec(username)?.[1]?.toLowerCase() ?? null;
}

function assertVerifiedStagingTarget() {
  assertDatabaseTargetIsolation(process.env);
  const ref = databaseProjectRef();
  const isStagingNeon = ref === 'neon' && process.env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase() === 'staging';
  if (ref !== STAGING_PROJECT_REF && !isStagingNeon) {
    throw new Error('Signal-quality backtest requires the verified SmartExit Staging database.');
  }
}

let queryStarted = false;

const REFERENCE_NOTIONAL_USD = 100;

function computeLifecycleOutcome(row, riskMultiplier = 1) {
  if (row.status !== 'COMPLETED' && row.status !== 'STOP_LOSS_HIT') return null;
  const closedAtMs = timestampMs(row.signal_closed_at);
  const entry = finiteNumber(row.entry_price);
  const stop = finiteNumber(row.initial_stop);
  const tp2 = finiteNumber(row.tp2);
  const tp3 = finiteNumber(row.tp3);
  if (!Number.isFinite(closedAtMs) || entry === null || entry <= 0 || stop === null || stop <= 0) return null;
  const exit = row.status === 'STOP_LOSS_HIT'
    ? stop
    : (row.scanner_type === 'HIGH_RISK' ? (tp2 ?? tp3) : (tp3 ?? tp2));
  if (exit === null || exit <= 0) return null;
  const dir = row.side === 'LONG' ? 1 : row.side === 'SHORT' ? -1 : 0;
  if (dir === 0) return null;
  const grossReturn = dir * (exit - entry) / entry;
  const isWin = grossReturn > 0;
  const costs = computeSignalExecutionCosts(row.scanner_type, finiteNumber(row.quote_volume));
  const notional = REFERENCE_NOTIONAL_USD * riskMultiplier;
  const grossPnl = notional * grossReturn;
  const fees = notional * (2 * costs.feeBpsPerLeg) / 10_000;
  const slippage = notional * ((isWin ? 1 : 2) * costs.slippageBpsPerSide) / 10_000;
  const spread = notional * ((isWin ? 1 : 2) * costs.halfSpreadBps) / 10_000;
  const funding = notional * costs.fundingAllowanceBps / 10_000;
  const netPnl = grossPnl - fees - slippage - spread - funding;
  return { closedAtMs, grossPnl, netPnl, fees, slippage, spread, funding };
}

function summarizeFinancialSeries(items) {
  const wins = items.filter((item) => item.netPnl > 0);
  const losses = items.filter((item) => item.netPnl < 0);
  const grossProfit = wins.reduce((sum, item) => sum + item.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, item) => sum + item.netPnl, 0));
  let equity = 0; let peak = 0; let drawdown = 0;
  let grossPnl = 0; let fees = 0; let slippage = 0; let spread = 0; let funding = 0;
  for (const item of items) {
    equity += item.netPnl;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, peak - equity);
    grossPnl += item.grossPnl;
    fees += item.fees;
    slippage += item.slippage;
    spread += item.spread;
    funding += item.funding;
  }
  return {
    trades: items.length,
    wins: wins.length,
    losses: losses.length,
    winRate: items.length ? wins.length / items.length : null,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    expectancy: items.length ? equity / items.length : null,
    grossPnl,
    netPnl: equity,
    fees,
    slippage,
    spread,
    funding,
    maximumDrawdown: drawdown,
  };
}

function metrics(rows, approvedById = null) {
  const verifiedRows = rows.filter((row) => typeof row.netPnl === 'number' && Number.isFinite(row.netPnl));
  const realized = verifiedRows.map((row) => {
    const mult = approvedById ? (approvedById.get(row.id)?.riskMultiplier ?? 1) : 1;
    return row.netPnl * mult;
  });
  const wins = realized.filter((value) => value > 0);
  const losses = realized.filter((value) => value < 0);
  const grossProfit = wins.reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(losses.reduce((sum, value) => sum + value, 0));
  let equity = 0; let peak = 0; let drawdown = 0;
  for (const value of realized) { equity += value; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, peak - equity); }
  const verifiedGrossPnl = verifiedRows.reduce((sum, row) => {
    const mult = approvedById ? (approvedById.get(row.id)?.riskMultiplier ?? 1) : 1;
    return sum + (row.grossPnl ?? 0) * mult;
  }, 0);
  const verifiedCommission = verifiedRows.reduce((sum, row) => {
    const mult = approvedById ? (approvedById.get(row.id)?.riskMultiplier ?? 1) : 1;
    return sum + (row.commissionUsdt ?? 0) * mult;
  }, 0);
  const verifiedFunding = verifiedRows.reduce((sum, row) => {
    const mult = approvedById ? (approvedById.get(row.id)?.riskMultiplier ?? 1) : 1;
    return sum + (row.fundingFeeUsdt ?? 0) * mult;
  }, 0);
  const lifecycleItems = rows
    .map((row) => {
      const mult = approvedById ? (approvedById.get(row.id)?.riskMultiplier ?? 1) : 1;
      return computeLifecycleOutcome(row, mult);
    })
    .filter((item) => item !== null);
  return {
    signals: rows.length,
    verifiedTrades: realized.length,
    wins: wins.length,
    losses: losses.length,
    winRate: realized.length ? wins.length / realized.length : null,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    expectancy: realized.length ? equity / realized.length : null,
    grossPnl: verifiedGrossPnl,
    commission: verifiedCommission,
    funding: verifiedFunding,
    netPnl: equity,
    maximumDrawdown: drawdown,
    missed: rows.filter((row) => row.status === 'MISSED').length,
    lifecycleAccounting: summarizeFinancialSeries(lifecycleItems),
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

function mappedInput(row, approvedToday, consecutiveLosses, lastLossAtMs = null, recoveryProbeActive = false) {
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
    lastLossAtMs,
    recoveryProbeActive,
  };
}

function runStatefulSimulation(normalized, policy = DEFAULT_SIGNAL_QUALITY_POLICY) {
  const approved = [];
  const approvedById = new Map();
  const statelessApproved = [];
  const approvedClosures = [];
  const rejectionReasonCounts = new Map();
  const rejectionReasonCountsByScanner = new Map();
  const oosStatelessRejectedReasons = new Map();
  const warmup = Math.floor(normalized.length * 0.3);
  let consecutiveLosses = 0;
  let lastLossAtMs = null;
  let day = '';
  let approvedToday = 0;
  let lastBreakerTripIndex = null;
  let lastBreakerTripAt = null;
  let statelessApprovedUnexecuted = 0;
  let statelessApprovedVerified = 0;
  let statelessOosVerified = 0;
  let statefulOosVerified = 0;
  const circuitBreakerStats = {
    trips: 0,
    cooldownBlocks: 0,
    halfOpenProbes: 0,
    recoveryWins: 0,
    recoveryLosses: 0,
  };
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
      if (event.pnl < 0) {
        consecutiveLosses += 1;
        lastLossAtMs = event.at;
        if (event.isRecovery) circuitBreakerStats.recoveryLosses += 1;
        if (consecutiveLosses === policy.maximumConsecutiveLosses) {
          circuitBreakerStats.trips += 1;
          lastBreakerTripIndex = index;
          lastBreakerTripAt = row.generated_at instanceof Date ? row.generated_at.toISOString() : String(row.generated_at);
        }
      } else {
        if (event.isRecovery) circuitBreakerStats.recoveryWins += 1;
        consecutiveLosses = 0;
        lastLossAtMs = null;
      }
    }
    const recoveryProbeActive =
      consecutiveLosses >= policy.maximumConsecutiveLosses &&
      lastLossAtMs !== null &&
      approvedClosures.some((c) => c.openedAt > lastLossAtMs && c.at > signalAt);
    const baseInput = mappedInput(row, approvedToday, consecutiveLosses, lastLossAtMs, recoveryProbeActive);
    const decision = evaluateSignalQuality(baseInput, policy);
    const statelessDecision = evaluateSignalQuality(
      { ...baseInput, approvedToday: 0, consecutiveLosses: 0, lastLossAtMs: null, recoveryProbeActive: false },
      policy,
    );
    const hasVerifiedExec = row.closed_at && row.netPnl !== null && Number.isFinite(row.netPnl);
    if (statelessDecision.approved) {
      statelessApproved.push({ ...row, qualityScore: statelessDecision.score });
      if (hasVerifiedExec) {
        statelessApprovedVerified += 1;
        if (index >= warmup) {
          statelessOosVerified += 1;
          if (!decision.approved) {
            const key = decision.reasons.join('+');
            oosStatelessRejectedReasons.set(key, (oosStatelessRejectedReasons.get(key) ?? 0) + 1);
          }
        }
      } else {
        statelessApprovedUnexecuted += 1;
      }
    }
    if (decision.reasons.includes('CONSECUTIVE_LOSS_CIRCUIT_BREAKER')) {
      circuitBreakerStats.cooldownBlocks += 1;
    }
    for (const reason of decision.reasons) {
      rejectionReasonCounts.set(reason, (rejectionReasonCounts.get(reason) ?? 0) + 1);
      const strategyCounts = rejectionReasonCountsByScanner.get(row.scanner_type) ?? new Map();
      strategyCounts.set(reason, (strategyCounts.get(reason) ?? 0) + 1);
      rejectionReasonCountsByScanner.set(row.scanner_type, strategyCounts);
    }
    if (decision.approved) {
      if (decision.circuitBreakerState === 'HALF_OPEN') {
        circuitBreakerStats.halfOpenProbes += 1;
      }
      const approvedRow = {
        ...row,
        qualityScore: decision.score,
        riskMultiplier: decision.riskMultiplier,
        circuitBreakerState: decision.circuitBreakerState,
      };
      approved.push(approvedRow);
      approvedById.set(row.id, approvedRow);
      // Only count executed trades toward daily cap & closure breaker so unexecuted/missed signals
      // do not starve verified trades of daily capacity.
      if (hasVerifiedExec) {
        approvedToday += 1;
        if (index >= warmup) statefulOosVerified += 1;
        const closureAt = timestampMs(row.closed_at);
        const closurePnl = row.netPnl * decision.riskMultiplier;
        if (Number.isFinite(closureAt) && Number.isFinite(closurePnl)) {
          approvedClosures.push({
            openedAt: signalAt,
            at: closureAt,
            pnl: closurePnl,
            isRecovery: decision.circuitBreakerState === 'HALF_OPEN',
          });
          approvedClosures.sort((a, b) => a.at - b.at);
        }
      }
    }
  }
  return {
    approved,
    approvedById,
    statelessApproved,
    rejectionReasonCounts,
    rejectionReasonCountsByScanner,
    oosStatelessRejectedReasons,
    lastBreakerTripIndex,
    lastBreakerTripAt,
    circuitBreakerStats,
    statelessVsStatefulDiagnosis: {
      statelessApprovedTotal: statelessApproved.length,
      statelessApprovedUnexecuted,
      statelessApprovedVerified,
      statelessOosVerified,
      statefulOosVerified,
      oosRejectedCount: statelessOosVerified - statefulOosVerified,
      oosRejectedReasons: Object.fromEntries(
        [...oosStatelessRejectedReasons.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
    },
  };
}

async function main() {
  assertVerifiedStagingTarget();
  queryStarted = true;
  const result = await query(`SELECT s.id::text, s.scanner_type, s.symbol, s.side, s.timeframe,
      s.generated_at, s.status, s.closed_at AS signal_closed_at, s.setup_score, s.entry_price::text, s.initial_stop::text,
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
      execution.net_realized_pnl::float8 AS net_pnl,
      execution.realized_pnl::float8 AS gross_pnl,
      execution.commission_usdt::float8 AS commission_usdt,
      execution.funding_fee_usdt::float8 AS funding_fee_usdt,
      execution.closed_at
    FROM public.market_signals s
    LEFT JOIN public.signal_research_snapshots snapshot ON snapshot.signal_id=s.id
    LEFT JOIN LATERAL (
      SELECT SUM(net_realized_pnl)::numeric AS net_realized_pnl,
             SUM(realized_pnl)::numeric AS realized_pnl,
             SUM(commission_usdt)::numeric AS commission_usdt,
             SUM(funding_fee_usdt)::numeric AS funding_fee_usdt,
             MAX(closed_at) AS closed_at
      FROM public.trade_executions e
      WHERE e.signal_id=s.id AND e.exchange='BINANCE' AND e.environment='DEMO'
        AND e.execution_status='CLOSED' AND e.reconciliation_status='RECONCILED'
        AND e.net_realized_pnl IS NOT NULL
    ) execution ON TRUE
    WHERE s.generated_at < NOW() - INTERVAL '15 minutes'
    ORDER BY s.generated_at, s.id`);
  const rows = result.rows;
  if (process.env.MONGODB_URI && rows.some((r) => !r.structure_source && !r.ema9)) {
    const mongoClient = new MongoClient(process.env.MONGODB_URI);
    await mongoClient.connect();
    try {
      const docs = await mongoClient.db().collection('signal_research_snapshots').find(
        {},
        {
          projection: {
            _id: 0,
            signal_id: 1,
            indicator_snapshot: 1,
            volume_snapshot: 1,
            market_structure_snapshot: 1,
            derivatives_snapshot: 1,
          },
        },
      ).toArray();
      const bySignalId = new Map(docs.map((d) => [String(d.signal_id), d]));
      for (const row of rows) {
        if (row.structure_source || row.ema9) continue;
        const snap = bySignalId.get(String(row.id));
        if (!snap) continue;
        const ind = snap.indicator_snapshot ?? {};
        const vol = snap.volume_snapshot ?? {};
        const ms = snap.market_structure_snapshot ?? {};
        const deriv = snap.derivatives_snapshot ?? {};
        const isClosedKlines = ind.source === 'BINANCE_USDM_CLOSED_KLINES';
        const strOrNull = (v) => (v === undefined || v === null ? null : String(v));
        row.structure_source = strOrNull(ms.source);
        row.support_lvl = strOrNull(ms.support);
        row.resistance_lvl = strOrNull(ms.resistance);
        row.structure_observed_at = strOrNull(ms.observedAt);
        if (typeof ms.structureAligned === 'boolean') row.structure_aligned = ms.structureAligned;
        if (isClosedKlines) {
          row.ema9 = strOrNull(ind.ema?.ema9 ?? ind.context?.ema9);
          row.ema20 = strOrNull(ind.ema?.ema20 ?? ind.context?.ema20);
          row.ema50 = strOrNull(ind.ema?.ema50);
          row.ema200 = strOrNull(ind.ema?.ema200);
          row.rsi14 = strOrNull(ind.indicators?.rsi14);
          row.macd_line = strOrNull(ind.indicators?.macdLine);
          row.macd_signal = strOrNull(ind.indicators?.macdSignal);
          row.macd_histogram = strOrNull(ind.indicators?.macdHistogram);
          row.adx14 = strOrNull(ind.indicators?.adx14);
          row.vwap = strOrNull(ind.indicators?.rollingVwap20);
          row.price_change_pct = strOrNull(ind.priceChangePercent24h);
          row.ema_dir = strOrNull(ind.ema?.direction);
          row.atr = strOrNull(ind.supertrend?.atr);
          row.supertrend_dir = strOrNull(ind.supertrend?.direction);
        }
        if (vol.source === 'BINANCE_USDM_CLOSED_KLINES') {
          row.quote_volume = strOrNull(vol.quoteVolume24h);
          row.relative_volume = strOrNull(vol.relativeVolume);
        }
        if (deriv.source === 'BINANCE_USDM_CLOSED_KLINES') {
          row.btc_regime = strOrNull(deriv.btcRegime);
        }
      }
    } finally {
      await mongoClient.close();
    }
  }
  const normalized = rows.map((row) => ({
    ...row,
    netPnl: row.net_pnl === null ? null : Number(row.net_pnl),
    grossPnl: row.gross_pnl === null ? null : Number(row.gross_pnl),
    commissionUsdt: row.commission_usdt === null ? null : Number(row.commission_usdt),
    fundingFeeUsdt: row.funding_fee_usdt === null ? null : Number(row.funding_fee_usdt),
    lifecycleOutcome: computeLifecycleOutcome(row, 1),
  }));
  const sim = runStatefulSimulation(normalized, DEFAULT_SIGNAL_QUALITY_POLICY);
  const {
    approved,
    approvedById,
    statelessApproved,
    rejectionReasonCounts,
    rejectionReasonCountsByScanner,
    lastBreakerTripIndex,
    lastBreakerTripAt,
    circuitBreakerStats,
    statelessVsStatefulDiagnosis,
  } = sim;
  const warmup = Math.floor(rows.length * 0.3);
  const testRows = normalized.slice(warmup);
  const approvedIds = new Set(approved.map((row) => row.id));
  const statelessApprovedIds = new Set(statelessApproved.map((row) => row.id));
  const executedDailyCapSensitivity = Object.fromEntries(
    [5, 8, 10].map((cap) => {
      const capSim = runStatefulSimulation(normalized, {
        ...DEFAULT_SIGNAL_QUALITY_POLICY,
        maximumApprovedDaily: cap,
      });
      const capIds = new Set(capSim.approved.map((row) => row.id));
      return [
        `maxDaily_${cap}`,
        {
          completeHistory: metrics(capSim.approved, capSim.approvedById),
          outOfSample: metrics(testRows.filter((row) => capIds.has(row.id)), capSim.approvedById),
          statelessVsStatefulDiagnosis: capSim.statelessVsStatefulDiagnosis,
        },
      ];
    }),
  );
  const folds = chronologicalFoldRanges(rows.length, warmup).map(({ start, end }) => {
    const test = normalized.slice(start, end);
    return {
      trainingEnd: normalized[start - 1]?.generated_at ?? null,
      testStart: test[0]?.generated_at ?? null,
      testEnd: test.at(-1)?.generated_at ?? null,
      baseline: metrics(test),
      proposed: metrics(test.filter((row) => approvedIds.has(row.id)), approvedById),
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
      proposed: metrics(test.filter((row) => approvedIds.has(row.id)), approvedById),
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
        proposed: metrics(strategyApproved, approvedById),
        statelessDiagnostic: metrics(allSignals.filter((row) => statelessApprovedIds.has(row.id))),
      },
      outOfSample: {
        baseline: metrics(oosSignals),
        proposed: metrics(oosSignals.filter((row) => strategyApprovedIds.has(row.id)), approvedById),
        statelessDiagnostic: metrics(oosSignals.filter((row) => statelessApprovedIds.has(row.id))),
      },
      verifiedTradeHorizon: {
        baseline: metrics(strategyVerifiedOos),
        proposed: metrics(strategyVerifiedOos.filter((row) => strategyApprovedIds.has(row.id)), approvedById),
        statelessDiagnostic: metrics(strategyVerifiedOos.filter((row) => statelessApprovedIds.has(row.id))),
      },
      walkForwardFolds: chronologicalFoldRanges(allSignals.length, Math.floor(allSignals.length * 0.3)).map(({ start, end }) => {
        const test = allSignals.slice(start, end);
        return {
          testStart: test[0]?.generated_at ?? null,
          testEnd: test.at(-1)?.generated_at ?? null,
          baseline: metrics(test),
          proposed: metrics(test.filter((row) => strategyApprovedIds.has(row.id)), approvedById),
        };
      }),
    }];
  }));
  const trainEnd = Math.floor(rows.length * 0.5);
  const valEnd = Math.floor(rows.length * 0.75);
  const trainValidationHoldout = {
    train: {
      baseline: metrics(normalized.slice(0, trainEnd)),
      proposed: metrics(normalized.slice(0, trainEnd).filter((row) => approvedIds.has(row.id)), approvedById),
    },
    validation: {
      baseline: metrics(normalized.slice(trainEnd, valEnd)),
      proposed: metrics(normalized.slice(trainEnd, valEnd).filter((row) => approvedIds.has(row.id)), approvedById),
    },
    holdout: {
      baseline: metrics(normalized.slice(valEnd)),
      proposed: metrics(normalized.slice(valEnd).filter((row) => approvedIds.has(row.id)), approvedById),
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
  const outOfSampleProposed = metrics(testRows.filter((row) => approvedIds.has(row.id)), approvedById);
  const oosApprovedCount = outOfSampleProposed.signals;
  const isDeadlocked =
    oosApprovedCount === 0 &&
    (rejectionReasonCounts.get('CONSECUTIVE_LOSS_CIRCUIT_BREAKER') ?? 0) > 0 &&
    lastBreakerTripAt !== null;
  const zeroOosDiagnosis = summarizeZeroOosDiagnosis({
    outOfSampleBaseline,
    outOfSampleProposed,
    deadlockSignalIndex: isDeadlocked ? lastBreakerTripIndex : null,
    deadlockAt: isDeadlocked ? lastBreakerTripAt : null,
    rejectedByCircuitBreaker: rejectionReasonCounts.get('CONSECUTIVE_LOSS_CIRCUIT_BREAKER') ?? 0,
    statelessOosApprovals: {
      STANDARD: strategyResults.STANDARD.outOfSample.statelessDiagnostic.signals,
      HIGH_RISK: strategyResults.HIGH_RISK.outOfSample.statelessDiagnostic.signals,
    },
  });

  const report = {
    generatedAt: new Date().toISOString(),
    methodology: 'Fixed policy; chronological 30% warmup followed by five equal, non-overlapping forward test folds plus 50/25/25 train/validation/holdout split. Decisions use only signal-time snapshots and prior approved closed outcomes; daily caps reset at UTC day boundaries while the loss breaker enforces escalated cooldown (240m-1440m) and 0.5x half-open single-probe recovery.',
    caveats: ['Historical MFE/MAE is unavailable from signal rows alone.', 'Missing reconciled net P&L is excluded from reconciled execution metrics; lifecycleAccounting models $100 reference notional with Binance USD-M fees, spread, slippage, and funding allowances.', 'Results do not authorize customer enforcement.'],
    policy: {
      minimumScore: DEFAULT_SIGNAL_QUALITY_POLICY.minimumScore,
      minimumRiskReward: DEFAULT_SIGNAL_QUALITY_POLICY.minimumRiskReward,
      maximumApprovedDaily: DEFAULT_SIGNAL_QUALITY_POLICY.maximumApprovedDaily,
      maximumConsecutiveLosses: DEFAULT_SIGNAL_QUALITY_POLICY.maximumConsecutiveLosses,
      minimumQuoteVolume: DEFAULT_SIGNAL_QUALITY_POLICY.minimumQuoteVolume,
      circuitBreakerCooldownMinutes: DEFAULT_SIGNAL_QUALITY_POLICY.circuitBreakerCooldownMinutes,
      circuitBreakerMaxCooldownMinutes: DEFAULT_SIGNAL_QUALITY_POLICY.circuitBreakerMaxCooldownMinutes,
      reducedRiskMultiplier: DEFAULT_SIGNAL_QUALITY_POLICY.reducedRiskMultiplier,
    },
    circuitBreakerStats,
    statelessVsStatefulDiagnosis,
    executedDailyCapSensitivity,
    zeroOosDiagnosis,
    completeHistory: metrics(normalized),
    completeHistoryProposed: metrics(approved, approvedById),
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
