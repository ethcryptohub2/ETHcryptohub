import { authQuery as query } from '../../../lib/db';

export type DashboardScannerFilter = 'ALL' | 'STANDARD' | 'HIGH_RISK';
export type DashboardCycleFilter = 'ALL' | 'CURRENT' | 'PRIOR';

export type FinalSignalItem = {
  id: string;
  signalKey: string;
  scannerType: 'STANDARD' | 'HIGH_RISK';
  symbol: string;
  timeframe: string;
  side: 'LONG' | 'SHORT';
  strategyName: string;
  setupScore: number;
  technicalQualityScore: number;
  aiScore: number | null;
  aiDecision: 'APPROVE';
  aiProvider: string | null;
  aiModel: string | null;
  riskReward: number | null;
  currentPrice: number | null;
  entryPrice: number;
  entryZoneLow: number | null;
  entryZoneHigh: number | null;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number | null;
  generatedAt: string;
  expiresAt: string;
  status: string;
  cycleKey: string;
};

export type AwaitingReviewItem = {
  id: string;
  signalId: string | null;
  signalKey: string;
  scannerType: string;
  symbol: string;
  timeframe: string;
  side: string;
  technicalQualityScore: number;
  aiScore: number | null;
  reviewStatus: 'PENDING_AI' | 'WAIT' | 'REJECTED';
  decisionStatus: string;
  aiStatus: string | null;
  aiDecision: string | null;
  isTerminal: boolean;
  reasons: string[];
  riskReward: number | null;
  createdAt: string;
};

export type ActiveTradeItem = {
  id: string;
  signalId: string | null;
  userId: number;
  userEmail: string | null;
  exchange: string;
  strategy: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  executionStatus: string;
  protectionStatus: string;
  entryPrice: number;
  actualFillPrice: number | null;
  quantity: number;
  leverage: number;
  stopLoss: number;
  takeProfit: number;
  tp1Price: number | null;
  tp2Price: number | null;
  tp3Price: number | null;
  tp1ReachedAt: string | null;
  tp2ReachedAt: string | null;
  tp3ReachedAt: string | null;
  slOrderId: string | null;
  tpOrderId: string | null;
  trailingOrderId: string | null;
  binanceOrderId: string | null;
  realizedPnl: number | null;
  netRealizedPnl: number | null;
  createdAt: string;
  cycleKey: string;
};

export type SignalHistoryItem = {
  id: string;
  signalKey: string;
  scannerType: string;
  symbol: string;
  timeframe: string;
  side: string;
  strategyName: string;
  setupScore: number;
  technicalQualityScore: number | null;
  aiScore: number | null;
  aiDecision: string | null;
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number | null;
  currentPrice: number | null;
  realizedPnl: number | null;
  simulatedPnl: number | null;
  status: string;
  achievedTargets: string[];
  generatedAt: string;
  expiresAt: string;
  closedAt: string | null;
  cycleKey: string;
  isCurrentCycle: boolean;
};

export type SignalDashboardPayload = {
  serverNow: string;
  cycleInfo: {
    currentCycleKey: string;
    currentCycleLabel: string | null;
    priorCycles: Array<{ cycleKey: string; label: string }>;
  };
  finalSignals: FinalSignalItem[];
  awaitingReview: AwaitingReviewItem[];
  activeTrades: ActiveTradeItem[];
  signalHistory: SignalHistoryItem[];
};

function toNum(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseAdvisory(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

function computeRiskReward(
  dbRr: unknown,
  entry: number,
  sl: number,
  tp2: number,
  tp3: number | null,
): number | null {
  const parsed = toNum(dbRr);
  if (parsed !== null && parsed > 0) return parsed;
  const risk = Math.abs(entry - sl);
  const target = tp3 ?? tp2;
  if (!Number.isFinite(entry) || !Number.isFinite(target) || risk <= 0) return null;
  return Number((Math.abs(target - entry) / risk).toFixed(2));
}

type CycleSchemaInfo = {
  hasTradingCycles: boolean;
  hasSignalCycleCols: boolean;
  hasExecCycleCols: boolean;
  hasQualityCycleCols: boolean;
};

const CYCLE_SCHEMA_FALLBACK_TTL_MS = 60_000;
let cachedCycleSchema: { value: CycleSchemaInfo; expiresAt: number } | null = null;
let inflightCycleSchema: Promise<CycleSchemaInfo> | null = null;

async function detectCycleSchema(): Promise<CycleSchemaInfo> {
  if (cachedCycleSchema && cachedCycleSchema.expiresAt > Date.now()) {
    return cachedCycleSchema.value;
  }
  if (inflightCycleSchema) {
    return inflightCycleSchema;
  }
  inflightCycleSchema = (async () => {
    try {
      const res = await query<{
        tc: string | null;
        ms_col: boolean;
        te_col: boolean;
        qd_col: boolean;
      }>(`
        SELECT
          to_regclass('public.trading_cycles')::text AS tc,
          EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'market_signals' AND column_name = 'archived_cycle_id'
          ) AS ms_col,
          EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'trade_executions' AND column_name = 'archived_cycle_id'
          ) AS te_col,
          EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'signal_quality_decisions' AND column_name = 'archived_cycle_id'
          ) AS qd_col
      `);
      const row = res.rows[0];
      const value: CycleSchemaInfo = {
        hasTradingCycles: Boolean(row?.tc),
        hasSignalCycleCols: Boolean(row?.ms_col),
        hasExecCycleCols: Boolean(row?.te_col),
        hasQualityCycleCols: Boolean(row?.qd_col),
      };
      const allDetected =
        value.hasTradingCycles &&
        value.hasSignalCycleCols &&
        value.hasExecCycleCols &&
        value.hasQualityCycleCols;
      cachedCycleSchema = {
        value,
        expiresAt: allDetected ? Number.POSITIVE_INFINITY : Date.now() + CYCLE_SCHEMA_FALLBACK_TTL_MS,
      };
      return value;
    } catch {
      const fallback: CycleSchemaInfo = {
        hasTradingCycles: false,
        hasSignalCycleCols: false,
        hasExecCycleCols: false,
        hasQualityCycleCols: false,
      };
      cachedCycleSchema = {
        value: fallback,
        expiresAt: Date.now() + CYCLE_SCHEMA_FALLBACK_TTL_MS,
      };
      return fallback;
    } finally {
      inflightCycleSchema = null;
    }
  })();
  return inflightCycleSchema;
}

async function runBoundedQueries<T extends readonly (() => Promise<unknown>)[]>(
  tasks: T,
  concurrency: number,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const results = new Array<unknown>(tasks.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < tasks.length) {
        const index = nextIndex++;
        results[index] = await tasks[index]();
      }
    }),
  );
  return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

type SharedDashboardSections = {
  cycleInfo: SignalDashboardPayload['cycleInfo'];
  finalSignals: FinalSignalItem[];
  awaitingReview: AwaitingReviewItem[];
  signalHistory: SignalHistoryItem[];
};

const SHARED_DASHBOARD_TTL_MS = 5_000;
const sharedDashboardCache = new Map<string, { value: SharedDashboardSections; expiresAt: number }>();
const inflightSharedDashboards = new Map<string, Promise<SharedDashboardSections>>();

const inflightDashboards = new Map<string, Promise<SignalDashboardPayload>>();

export function getSignalDashboardData(options: {
  userId: number;
  isAdmin: boolean;
  scannerType?: DashboardScannerFilter;
  symbol?: string;
  cycleFilter?: DashboardCycleFilter;
}): Promise<SignalDashboardPayload> {
  const key = [
    options.userId,
    options.isAdmin ? 'admin' : 'user',
    options.scannerType ?? 'ALL',
    options.symbol?.trim().toUpperCase() || '',
    options.cycleFilter ?? 'ALL',
  ].join('|');
  const existing = inflightDashboards.get(key);
  if (existing) return existing;
  const pending = computeSignalDashboardData(options).finally(() => {
    if (inflightDashboards.get(key) === pending) inflightDashboards.delete(key);
  });
  inflightDashboards.set(key, pending);
  return pending;
}

async function getSharedDashboardSections(
  scannerType: DashboardScannerFilter,
  cycleFilter: DashboardCycleFilter,
  symbolFilter: string,
  schema: CycleSchemaInfo,
): Promise<SharedDashboardSections> {
  if (symbolFilter) {
    return computeSharedDashboardSections(scannerType, cycleFilter, symbolFilter, schema);
  }
  const cacheKey = `${scannerType}|${cycleFilter}`;
  const cached = sharedDashboardCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const inflight = inflightSharedDashboards.get(cacheKey);
  if (inflight) {
    return inflight;
  }
  const pending = computeSharedDashboardSections(scannerType, cycleFilter, '', schema)
    .then((value) => {
      sharedDashboardCache.set(cacheKey, { value, expiresAt: Date.now() + SHARED_DASHBOARD_TTL_MS });
      return value;
    })
    .finally(() => {
      if (inflightSharedDashboards.get(cacheKey) === pending) {
        inflightSharedDashboards.delete(cacheKey);
      }
    });
  inflightSharedDashboards.set(cacheKey, pending);
  return pending;
}

async function computeSharedDashboardSections(
  scannerType: DashboardScannerFilter,
  cycleFilter: DashboardCycleFilter,
  symbolFilter: string,
  schema: CycleSchemaInfo,
): Promise<SharedDashboardSections> {
  let currentCycleKey = 'DEMO-CYCLE-002';
  let currentCycleLabel: string | null = null;
  let priorCycles: Array<{ cycleKey: string; label: string }> = [];

  if (schema.hasTradingCycles) {
    try {
      const cyclesRes = await query<{ cycle_key: string; label: string; status: string }>(
        `SELECT cycle_key, label, status
           FROM public.trading_cycles
          WHERE environment = 'DEMO'
          ORDER BY cycle_number DESC`,
      );
      const active = cyclesRes.rows.find((c) => c.status === 'ACTIVE');
      if (active) {
        currentCycleKey = active.cycle_key;
        currentCycleLabel = active.label;
      }
      priorCycles = cyclesRes.rows
        .filter((c) => c.status !== 'ACTIVE')
        .map((c) => ({ cycleKey: c.cycle_key, label: c.label }));
    } catch {
      // non-blocking fallback
    }
  }

  const scannerWhereMs = scannerType === 'ALL' ? '' : `AND s.scanner_type = '${scannerType}'`;
  const scannerWhereQd = scannerType === 'ALL' ? '' : `AND qd.scanner_type = '${scannerType}'`;
  const symbolWhereMs = symbolFilter ? `AND s.symbol ILIKE $1` : '';
  const symbolWhereQd = symbolFilter ? `AND qd.symbol ILIKE $1` : '';
  const symbolParams = symbolFilter ? [`%${symbolFilter}%`] : [];
  const msActiveCycleClause = schema.hasSignalCycleCols ? 'AND s.archived_cycle_id IS NULL' : '';
  const qdActiveCycleClause = schema.hasQualityCycleCols ? 'AND qd.archived_cycle_id IS NULL' : '';

  // Section A: Final Signals (ONLY deterministic + AI Hub APPROVE & not expired)
  const runFinalSignals = () => query<{
    id: string;
    signal_key: string;
    scanner_type: 'STANDARD' | 'HIGH_RISK';
    symbol: string;
    timeframe: string;
    side: 'LONG' | 'SHORT';
    strategy_name: string;
    setup_score: number;
    entry_price: string;
    entry_zone_low: string | null;
    entry_zone_high: string | null;
    initial_stop: string;
    tp1: string;
    tp2: string;
    tp3: string | null;
    latest_price: string | null;
    generated_at: string;
    expires_at: string;
    status: string;
    quality_score: number;
    risk_reward: string | null;
    ai_advisory: unknown;
  }>(
    `SELECT s.id::TEXT AS id, s.signal_key, s.scanner_type, s.symbol, s.timeframe, s.side,
            s.strategy_name, s.setup_score, s.entry_price::TEXT, s.entry_zone_low::TEXT,
            s.entry_zone_high::TEXT, s.initial_stop::TEXT, s.tp1::TEXT, s.tp2::TEXT, s.tp3::TEXT,
            s.latest_price::TEXT, s.generated_at, s.expires_at, s.status,
            qd.quality_score, qd.risk_reward::TEXT, qd.ai_advisory
       FROM public.market_signals s
       JOIN LATERAL (
         SELECT quality_score, risk_reward, deterministic_approved, ai_advisory
           FROM public.signal_quality_decisions qd
          WHERE qd.signal_id = s.id OR qd.signal_key = s.signal_key
          ORDER BY (qd.signal_id = s.id) DESC, qd.id DESC
          LIMIT 1
       ) qd ON TRUE
      WHERE s.status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')
        AND s.expires_at > NOW()
        AND public.signal_quality_allows(s.id)
        AND qd.deterministic_approved = TRUE
        AND qd.ai_advisory->>'source' = 'AI_HUB'
        AND qd.ai_advisory->>'decision' = 'APPROVE'
        ${msActiveCycleClause}
        ${scannerWhereMs}
        ${symbolWhereMs}
      ORDER BY s.generated_at DESC, s.id DESC
      LIMIT 40`,
    symbolParams,
  );

  // Section B: Awaiting / Review (PENDING_AI, WAIT, REJECTED)
  const runAwaitingReview = () => query<{
    id: string;
    signal_id: string | null;
    signal_key: string;
    scanner_type: string;
    symbol: string;
    timeframe: string;
    side: string;
    quality_score: number;
    risk_reward: string | null;
    deterministic_approved: boolean;
    decision_status: string;
    reasons: unknown;
    ai_advisory: unknown;
    created_at: string;
  }>(
    `SELECT qd.id::TEXT AS id, qd.signal_id::TEXT AS signal_id, qd.signal_key,
            qd.scanner_type, qd.symbol, qd.timeframe, qd.side, qd.quality_score,
            qd.risk_reward::TEXT, qd.deterministic_approved, qd.decision_status,
            qd.reasons, qd.ai_advisory, qd.created_at
       FROM public.signal_quality_decisions qd
       LEFT JOIN public.market_signals s ON s.id = qd.signal_id
      WHERE qd.created_at > NOW() - INTERVAL '24 hours'
        ${qdActiveCycleClause}
        ${scannerWhereQd}
        ${symbolWhereQd}
        AND NOT (
          qd.deterministic_approved = TRUE
          AND qd.ai_advisory->>'source' = 'AI_HUB'
          AND qd.ai_advisory->>'decision' = 'APPROVE'
        )
        AND (s.id IS NULL OR s.expires_at > NOW() OR qd.decision_status = 'REJECT' OR qd.ai_advisory->>'decision' = 'REJECT')
      ORDER BY qd.id DESC
      LIMIT 60`,
    symbolParams,
  );

  // Section D: Signal History with cycle separation
  const historyCycleJoin =
    schema.hasTradingCycles && schema.hasSignalCycleCols
      ? `LEFT JOIN public.trading_cycles tc ON tc.id = COALESCE(s.archived_cycle_id, s.cycle_id)`
      : '';
  const historyCycleSelect =
    schema.hasTradingCycles && schema.hasSignalCycleCols
      ? `tc.cycle_key AS tc_cycle_key, (s.archived_cycle_id IS NULL) AS is_current_cycle`
      : `NULL::text AS tc_cycle_key, TRUE AS is_current_cycle`;
  const historyCycleWhere =
    schema.hasSignalCycleCols && cycleFilter === 'CURRENT'
      ? 'AND s.archived_cycle_id IS NULL'
      : schema.hasSignalCycleCols && cycleFilter === 'PRIOR'
        ? 'AND s.archived_cycle_id IS NOT NULL'
        : '';
  const historyClosedClause = schema.hasSignalCycleCols
    ? `(s.status NOT IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT') OR s.expires_at <= NOW() OR s.archived_cycle_id IS NOT NULL)`
    : `(s.status NOT IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT') OR s.expires_at <= NOW())`;

  const runSignalHistory = () => query<{
    id: string;
    signal_key: string;
    scanner_type: string;
    symbol: string;
    timeframe: string;
    side: string;
    strategy_name: string;
    setup_score: number;
    entry_price: string;
    initial_stop: string;
    tp1: string;
    tp2: string;
    tp3: string | null;
    latest_price: string | null;
    realized_pnl: string | null;
    simulated_pnl: string | null;
    status: string;
    generated_at: string;
    expires_at: string;
    closed_at: string | null;
    quality_score: number | null;
    ai_advisory: unknown;
    achieved_targets: unknown;
    tc_cycle_key: string | null;
    is_current_cycle: boolean;
  }>(
    `SELECT s.id::TEXT AS id, s.signal_key, s.scanner_type, s.symbol, s.timeframe, s.side,
            s.strategy_name, s.setup_score, s.entry_price::TEXT, s.initial_stop::TEXT,
            s.tp1::TEXT, s.tp2::TEXT, s.tp3::TEXT, s.latest_price::TEXT,
            s.realized_pnl::TEXT, s.simulated_pnl::TEXT, s.status,
            s.generated_at, s.expires_at, s.closed_at,
            qd.quality_score, qd.ai_advisory,
            ${historyCycleSelect},
            COALESCE((
              SELECT jsonb_agg(e.event_type ORDER BY e.event_timestamp, e.id)
                FROM public.signal_events e
               WHERE e.signal_id = s.id AND e.event_type IN ('TP1_HIT', 'TP2_HIT', 'TP3_HIT')
            ), '[]'::JSONB) AS achieved_targets
       FROM public.market_signals s
       LEFT JOIN LATERAL (
         SELECT quality_score, ai_advisory
           FROM public.signal_quality_decisions qd
          WHERE qd.signal_id = s.id OR qd.signal_key = s.signal_key
          ORDER BY (qd.signal_id = s.id) DESC, qd.id DESC
          LIMIT 1
       ) qd ON TRUE
       ${historyCycleJoin}
      WHERE ${historyClosedClause}
        ${historyCycleWhere}
        ${scannerWhereMs}
        ${symbolWhereMs}
      ORDER BY s.generated_at DESC, s.id DESC
      LIMIT 60`,
    symbolParams,
  );

  const [finalRes, awaitingRes, historyRes] = await runBoundedQueries(
    [runFinalSignals, runAwaitingReview, runSignalHistory] as const,
    2,
  );

  const finalSignals: FinalSignalItem[] = finalRes.rows.map((row) => {
    const advisory = parseAdvisory(row.ai_advisory);
    const entryPrice = Number(row.entry_price);
    const stopLoss = Number(row.initial_stop);
    const tp2 = Number(row.tp2);
    const tp3 = toNum(row.tp3);
    return {
      id: row.id,
      signalKey: row.signal_key,
      scannerType: row.scanner_type,
      symbol: row.symbol,
      timeframe: row.timeframe,
      side: row.side,
      strategyName: row.strategy_name,
      setupScore: Number(row.setup_score ?? 0),
      technicalQualityScore: Number(row.quality_score ?? 0),
      aiScore: toNum(advisory?.quality_score),
      aiDecision: 'APPROVE',
      aiProvider: typeof advisory?.provider === 'string' ? advisory.provider : null,
      aiModel: typeof advisory?.model === 'string' ? advisory.model : null,
      riskReward: computeRiskReward(row.risk_reward, entryPrice, stopLoss, tp2, tp3),
      currentPrice: toNum(row.latest_price),
      entryPrice,
      entryZoneLow: toNum(row.entry_zone_low),
      entryZoneHigh: toNum(row.entry_zone_high),
      stopLoss,
      tp1: Number(row.tp1),
      tp2,
      tp3,
      generatedAt: row.generated_at,
      expiresAt: row.expires_at,
      status: row.status,
      cycleKey: currentCycleKey,
    };
  });

  // Deduplicate awaitingReview by signal_key (keep latest)
  const seenReviewKeys = new Set<string>();
  const awaitingReview: AwaitingReviewItem[] = [];
  for (const row of awaitingRes.rows) {
    if (seenReviewKeys.has(row.signal_key)) continue;
    seenReviewKeys.add(row.signal_key);
    const advisory = parseAdvisory(row.ai_advisory);
    const aiDecision = typeof advisory?.decision === 'string' ? advisory.decision : null;
    const aiStatus = typeof advisory?.status === 'string' ? advisory.status : null;
    const isRejected = row.decision_status === 'REJECT' || aiDecision === 'REJECT';
    const reviewStatus: AwaitingReviewItem['reviewStatus'] = isRejected
      ? 'REJECTED'
      : row.deterministic_approved
        ? 'PENDING_AI'
        : 'WAIT';

    const reasons: string[] = [];
    if (Array.isArray(row.reasons)) {
      for (const r of row.reasons) if (typeof r === 'string' && r.trim()) reasons.push(r.trim());
    }
    if (Array.isArray(advisory?.risks)) {
      for (const r of advisory.risks) if (typeof r === 'string' && r.trim() && !reasons.includes(r.trim())) reasons.push(r.trim());
    }
    if (typeof advisory?.reason === 'string' && advisory.reason.trim() && !reasons.includes(advisory.reason.trim())) {
      reasons.push(advisory.reason.trim());
    }

    awaitingReview.push({
      id: row.id,
      signalId: row.signal_id,
      signalKey: row.signal_key,
      scannerType: row.scanner_type,
      symbol: row.symbol,
      timeframe: row.timeframe,
      side: row.side,
      technicalQualityScore: Number(row.quality_score ?? 0),
      aiScore: toNum(advisory?.quality_score),
      reviewStatus,
      decisionStatus: row.decision_status,
      aiStatus,
      aiDecision,
      isTerminal: isRejected,
      reasons,
      riskReward: toNum(row.risk_reward),
      createdAt: row.created_at,
    });
  }

  const signalHistory: SignalHistoryItem[] = historyRes.rows.map((row) => {
    const advisory = parseAdvisory(row.ai_advisory);
    const isCurrentCycle = Boolean(row.is_current_cycle);
    return {
      id: row.id,
      signalKey: row.signal_key,
      scannerType: row.scanner_type,
      symbol: row.symbol,
      timeframe: row.timeframe,
      side: row.side,
      strategyName: row.strategy_name,
      setupScore: Number(row.setup_score ?? 0),
      technicalQualityScore: toNum(row.quality_score),
      aiScore: toNum(advisory?.quality_score),
      aiDecision: typeof advisory?.decision === 'string' ? advisory.decision : null,
      entryPrice: Number(row.entry_price),
      stopLoss: Number(row.initial_stop),
      tp1: Number(row.tp1),
      tp2: Number(row.tp2),
      tp3: toNum(row.tp3),
      currentPrice: toNum(row.latest_price),
      realizedPnl: toNum(row.realized_pnl),
      simulatedPnl: toNum(row.simulated_pnl),
      status: row.status,
      achievedTargets: Array.isArray(row.achieved_targets) ? row.achieved_targets.map(String) : [],
      generatedAt: row.generated_at,
      expiresAt: row.expires_at,
      closedAt: row.closed_at,
      cycleKey: row.tc_cycle_key ?? (isCurrentCycle ? currentCycleKey : 'PRIOR-CYCLE'),
      isCurrentCycle,
    };
  });

  return {
    cycleInfo: {
      currentCycleKey,
      currentCycleLabel,
      priorCycles,
    },
    finalSignals,
    awaitingReview,
    signalHistory,
  };
}

async function computeSignalDashboardData(options: {
  userId: number;
  isAdmin: boolean;
  scannerType?: DashboardScannerFilter;
  symbol?: string;
  cycleFilter?: DashboardCycleFilter;
}): Promise<SignalDashboardPayload> {
  const scannerType = options.scannerType ?? 'ALL';
  const symbolFilter = options.symbol?.trim().toUpperCase() || '';
  const cycleFilter = options.cycleFilter ?? 'ALL';
  const schema = await detectCycleSchema();

  const shared = await getSharedDashboardSections(scannerType, cycleFilter, symbolFilter, schema);

  // Section C: Active Trades (Real Binance Demo Executions, per-user and fresh)
  const execParams: unknown[] = [];
  const execClauses: string[] = [
    `te.environment = 'DEMO'`,
    `te.execution_status IN ('EXECUTING', 'ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')`,
    `te.closed_at IS NULL`,
  ];
  if (!options.isAdmin) {
    execParams.push(options.userId);
    execClauses.push(`te.user_id = $${execParams.length}`);
  }
  if (scannerType === 'STANDARD') {
    execClauses.push(`te.strategy = 'STANDARD'`);
  } else if (scannerType === 'HIGH_RISK') {
    execClauses.push(`te.strategy = 'HIGH_RISK_SCALPING'`);
  }
  if (symbolFilter) {
    execParams.push(`%${symbolFilter}%`);
    execClauses.push(`te.symbol ILIKE $${execParams.length}`);
  }
  const tradesRes = await query<{
    id: string;
    signal_id: string | null;
    user_id: number;
    email: string | null;
    exchange: string;
    strategy: string;
    symbol: string;
    side: 'LONG' | 'SHORT';
    execution_status: string;
    protection_status: string;
    entry_price: string;
    actual_fill_price: string | null;
    quantity: string;
    leverage: number;
    stop_loss: string;
    take_profit: string;
    tp1_price: string | null;
    tp2_price: string | null;
    tp3_price: string | null;
    tp1_reached_at: string | null;
    tp2_reached_at: string | null;
    tp3_reached_at: string | null;
    sl_order_id: string | null;
    tp_order_id: string | null;
    trailing_order_id: string | null;
    binance_order_id: string | null;
    realized_pnl: string | null;
    net_realized_pnl: string | null;
    created_at: string;
  }>(
    `SELECT te.id::TEXT AS id, te.signal_id::TEXT AS signal_id, te.user_id, u.email,
            te.exchange, te.strategy, te.symbol, te.side, te.execution_status,
            te.protection_status, te.entry_price::TEXT, te.actual_fill_price::TEXT,
            te.quantity::TEXT, te.leverage, te.stop_loss::TEXT, te.take_profit::TEXT,
            te.tp1_price::TEXT, te.tp2_price::TEXT, te.tp3_price::TEXT,
            te.tp1_reached_at::TEXT, te.tp2_reached_at::TEXT, te.tp3_reached_at::TEXT,
            te.sl_order_id, te.tp_order_id, te.trailing_order_id, te.binance_order_id,
            te.realized_pnl::TEXT, te.net_realized_pnl::TEXT, te.created_at::TEXT
       FROM public.trade_executions te
       LEFT JOIN public.users u ON u.id = te.user_id
      WHERE ${execClauses.join(' AND ')}
      ORDER BY te.created_at DESC
      LIMIT 40`,
    execParams,
  );

  const activeTrades: ActiveTradeItem[] = tradesRes.rows.map((row) => ({
    id: row.id,
    signalId: row.signal_id,
    userId: row.user_id,
    userEmail: row.email,
    exchange: row.exchange,
    strategy: row.strategy,
    symbol: row.symbol,
    side: row.side,
    executionStatus: row.execution_status,
    protectionStatus: row.protection_status,
    entryPrice: Number(row.entry_price),
    actualFillPrice: toNum(row.actual_fill_price),
    quantity: Number(row.quantity),
    leverage: Number(row.leverage),
    stopLoss: Number(row.stop_loss),
    takeProfit: Number(row.take_profit),
    tp1Price: toNum(row.tp1_price),
    tp2Price: toNum(row.tp2_price),
    tp3Price: toNum(row.tp3_price),
    tp1ReachedAt: row.tp1_reached_at,
    tp2ReachedAt: row.tp2_reached_at,
    tp3ReachedAt: row.tp3_reached_at,
    slOrderId: row.sl_order_id,
    tpOrderId: row.tp_order_id,
    trailingOrderId: row.trailing_order_id,
    binanceOrderId: row.binance_order_id,
    realizedPnl: toNum(row.realized_pnl),
    netRealizedPnl: toNum(row.net_realized_pnl),
    createdAt: row.created_at,
    cycleKey: shared.cycleInfo.currentCycleKey,
  }));

  return {
    serverNow: new Date().toISOString(),
    cycleInfo: shared.cycleInfo,
    finalSignals: shared.finalSignals,
    awaitingReview: shared.awaitingReview,
    activeTrades,
    signalHistory: shared.signalHistory,
  };
}
