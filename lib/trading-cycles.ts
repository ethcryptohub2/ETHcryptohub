import * as db from './db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;

export type TradingCycleEnvironment = 'DEMO' | 'TESTNET';
export type TradingCycleStatus = 'ACTIVE' | 'ARCHIVED';

export const TRADING_CYCLE_CONFIRMATION_PHRASE = 'START FRESH DEMO CYCLE';
export const MINIMUM_TRADES_FOR_WIN_RATE = 5;

export const OPEN_EXCHANGE_EXECUTION_STATUSES = [
  'ENTRY_FILLED',
  'PROTECTED',
  'PROTECTION_FAILED',
] as const;

export const IN_FLIGHT_EXECUTION_STATUSES = ['EXECUTING'] as const;
export const PENDING_EXECUTION_JOB_STATUSES = ['AWAITING_CONFIRMATION'] as const;
export const ARCHIVABLE_EXECUTION_STATUSES = [
  'CLOSED',
  'FAILED',
  'REJECTED',
  'CANCELLED',
] as const;

export const ISOLATABLE_AI_TASK_STATUSES = ['pending', 'deferred'] as const;
export const ISOLATABLE_SQUARE_JOB_STATUSES = [
  'PENDING',
  'RETRY_SCHEDULED',
  'QUOTA_HOLD',
  'SCHEDULED',
  'AWAITING_APPROVAL',
] as const;

export type QueryResultLike<Row> = {
  rows: Row[];
  rowCount: number | null;
};

export type QueryFn = <Row = Record<string, unknown>>(
  sql: string,
  values?: readonly unknown[],
) => Promise<QueryResultLike<Row>>;

export type PoolClientLike = {
  query: QueryFn;
  release: (destroy?: boolean) => void;
};

export type PoolLike = {
  connect: () => Promise<PoolClientLike>;
};

export class TradingCycleError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
    readonly blockers: string[] = [],
  ) {
    super(message);
    this.name = 'TradingCycleError';
  }
}

export interface TradingCycleSchemaStatus {
  tradingCyclesTableExists: boolean;
  marketSignalsCycleColumnsPresent: boolean;
  tradeExecutionsCycleColumnsPresent: boolean;
  signalQualityCycleColumnsPresent: boolean;
  aiAdvisoryTasksExists: boolean;
  squarePostQueueExists: boolean;
  highRiskSignalsExists: boolean;
  reconciliationRecordsExists: boolean;
  migrationApplied: boolean;
}

export interface CycleWinRateSummary {
  winRate: number | null;
  winRateLabel: string;
  sufficientSample: boolean;
  minimumTradesRequired: number;
  reason: string | null;
}

export interface CyclePerformanceMetrics {
  totalExecutions: number;
  closedTrades: number;
  verifiedClosedTrades: number;
  unverifiedClosedTrades: number;
  winningTrades: number;
  losingTrades: number;
  breakevenTrades: number;
  openPositions: number;
  protectionFailed: number;
  failedExecutions: number;
  cancelledExecutions: number;
  grossRealizedProfit: number;
  grossRealizedLoss: number;
  totalCommissions: number;
  netFundingFees: number;
  netRealizedPnl: number;
  winRate: number | null;
  winRateLabel: string;
  winRateSufficient: boolean;
  winRateSufficiencyReason: string | null;
  profitFactor: number | null;
  expectancy: number | null;
  signalsCount: number;
  qualityDecisionsCount: number;
}

export interface TradingCycleRecordSummary {
  id: number | null;
  cycleNumber: number;
  cycleKey: string;
  label: string;
  environment: string;
  status: 'ACTIVE' | 'ARCHIVED' | 'BASELINE_UNMIGRATED';
  startedAt: string | null;
  endedAt: string | null;
  startedBy: number | null;
  notes: string | null;
  archiveSummary: Record<string, unknown>;
  metrics: CyclePerformanceMetrics;
}

export interface FreshCyclePreviewData {
  previewOnly: true;
  activationAvailable: boolean;
  migrationApplied: boolean;
  environment: TradingCycleEnvironment;
  generatedAt: string;
  activeCycle: {
    id: number | null;
    cycleNumber: number;
    cycleKey: string;
    label: string;
    status: 'ACTIVE' | 'BASELINE_UNMIGRATED';
    startedAt: string | null;
  };
  nextCyclePreview: {
    cycleNumber: number;
    cycleKey: string;
    proposedLabel: string;
  };
  proposedReportingBaseline: {
    closedTrades: 0;
    netRealizedPnl: 0;
    winRate: null;
    winRateLabel: 'Unavailable';
  };
  preservedHistory: {
    signals: number;
    demoExecutions: number;
    demoEvidenceRecords: number;
    matchedTradeFills: number;
    verifiedClosedTrades: number;
    verifiedNetPnl: number;
    qualityDecisions: number;
  };
  demoReadiness: {
    openPositions: number;
    protectionFailed: number;
    closedPendingReconciliation: number;
    inFlightExecutions: number;
  };
  isolationImpact: {
    archivableSignals: number;
    staleOpenSignals: number;
    highRiskActiveSignals: number;
    archivableCompletedExecutions: number;
    pendingExecutionJobs: number;
    inFlightExecutions: number;
    preservedOpenPositions: number;
    preservedProtectionFailed: number;
    archivableQualityDecisions: number;
    staleAiTasksPending: number;
    staleAiTasksRunning: number;
    staleSquareJobsPending: number;
    staleSquareJobsProcessing: number;
  };
  safetyChecks: {
    canActivate: boolean;
    requiresOpenPositionAcknowledgment: boolean;
    blockers: string[];
    warnings: string[];
    requiredConfirmationPhrase: string;
    minimumTradesForWinRate: number;
  };
  executionsByStatus: Array<{ status: string; count: number }>;
  detectedQueueTables: string[];
  changesMade: {
    recordsArchived: 0;
    jobsCancelled: 0;
    aiTasksExpired: 0;
    cycleActivated: false;
    exchangeBalancesAltered: false;
  };
}

export interface TradingCyclesComparison {
  currentCycleKey: string;
  previousCycleKey: string;
  netRealizedPnlDelta: number;
  verifiedClosedTradesDelta: number;
  winRateDelta: number | null;
  profitFactorDelta: number | null;
  signalsCountDelta: number;
}

export interface TradingCyclesReport {
  migrationApplied: boolean;
  environment: TradingCycleEnvironment;
  generatedAt: string;
  minimumTradesForWinRate: number;
  activeCycle: TradingCycleRecordSummary;
  cycles: TradingCycleRecordSummary[];
  selectedCycle: TradingCycleRecordSummary | null;
  comparison: TradingCyclesComparison | null;
}

export interface ActivateFreshCycleInput {
  environment?: TradingCycleEnvironment;
  adminUserId: number;
  label?: string;
  notes?: string;
  manualBackupConfirmed: boolean;
  ownerApprovalConfirmed: boolean;
  acknowledgeOpenPositionsPreserved?: boolean;
  confirmationPhrase: string;
}

export interface ActivateFreshCycleResult {
  activated: true;
  environment: TradingCycleEnvironment;
  archivedCycle: TradingCycleRecordSummary;
  activeCycle: TradingCycleRecordSummary;
  isolationCounts: {
    archivedExecutions: number;
    cancelledPendingExecutionJobs: number;
    archivedSignals: number;
    archivedQualityDecisions: number;
    expiredAiTasks: number;
    cancelledSquareJobs: number;
    preservedOpenPositions: number;
  };
  newCycleBaseline: {
    closedTrades: 0;
    netRealizedPnl: 0;
    winRate: null;
    winRateLabel: 'Unavailable';
  };
  exchangeBalancesAltered: false;
  recordsDeleted: 0;
}

function toSafeCount(value: unknown, field = 'count'): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid database count for ${field}.`);
  }
  return parsed;
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

export function formatCycleKey(
  environment: TradingCycleEnvironment,
  cycleNumber: number,
): string {
  return `${environment}-CYCLE-${String(cycleNumber).padStart(3, '0')}`;
}

export function computeCycleWinRate(
  winningTrades: number,
  verifiedClosedTrades: number,
  minimumTrades = MINIMUM_TRADES_FOR_WIN_RATE,
): CycleWinRateSummary {
  const safeWins = Math.max(0, Math.trunc(winningTrades));
  const safeClosed = Math.max(0, Math.trunc(verifiedClosedTrades));
  const safeMin = Math.max(1, Math.trunc(minimumTrades));

  if (safeClosed < safeMin) {
    return {
      winRate: null,
      winRateLabel: 'Unavailable',
      sufficientSample: false,
      minimumTradesRequired: safeMin,
      reason: `Unavailable until at least ${safeMin} verified closed trades exist (currently ${safeClosed}).`,
    };
  }

  const pct = Number(((safeWins / safeClosed) * 100).toFixed(1));
  return {
    winRate: pct,
    winRateLabel: `${pct.toFixed(1)}%`,
    sufficientSample: true,
    minimumTradesRequired: safeMin,
    reason: null,
  };
}

export async function inspectTradingCyclesSchema(
  queryFn: QueryFn = query as unknown as QueryFn,
): Promise<TradingCycleSchemaStatus> {
  const res = await queryFn<{
    trading_cycles_tbl: string | null;
    ai_tasks_tbl: string | null;
    square_queue_tbl: string | null;
    high_risk_tbl: string | null;
    recon_tbl: string | null;
    ms_cycle: boolean;
    ms_archived: boolean;
    te_cycle: boolean;
    te_archived: boolean;
    sqd_cycle: boolean;
    sqd_archived: boolean;
  }>(
    `SELECT
       to_regclass('public.trading_cycles')::text AS trading_cycles_tbl,
       to_regclass('public.ai_advisory_tasks')::text AS ai_tasks_tbl,
       to_regclass('public.square_post_queue')::text AS square_queue_tbl,
       to_regclass('public.high_risk_scalping_signals')::text AS high_risk_tbl,
       to_regclass('public.binance_demo_reconciliation_records')::text AS recon_tbl,
       EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'market_signals' AND column_name = 'cycle_id'
       ) AS ms_cycle,
       EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'market_signals' AND column_name = 'archived_cycle_id'
       ) AS ms_archived,
       EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'trade_executions' AND column_name = 'cycle_id'
       ) AS te_cycle,
       EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'trade_executions' AND column_name = 'archived_cycle_id'
       ) AS te_archived,
       EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'signal_quality_decisions' AND column_name = 'cycle_id'
       ) AS sqd_cycle,
       EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'signal_quality_decisions' AND column_name = 'archived_cycle_id'
       ) AS sqd_archived`,
  );
  const row = res.rows[0];
  const tradingCyclesTableExists = Boolean(row?.trading_cycles_tbl);
  const marketSignalsCycleColumnsPresent = Boolean(row?.ms_cycle && row?.ms_archived);
  const tradeExecutionsCycleColumnsPresent = Boolean(row?.te_cycle && row?.te_archived);
  const signalQualityCycleColumnsPresent = Boolean(row?.sqd_cycle && row?.sqd_archived);

  return {
    tradingCyclesTableExists,
    marketSignalsCycleColumnsPresent,
    tradeExecutionsCycleColumnsPresent,
    signalQualityCycleColumnsPresent,
    aiAdvisoryTasksExists: Boolean(row?.ai_tasks_tbl),
    squarePostQueueExists: Boolean(row?.square_queue_tbl),
    highRiskSignalsExists: Boolean(row?.high_risk_tbl),
    reconciliationRecordsExists: Boolean(row?.recon_tbl),
    migrationApplied:
      tradingCyclesTableExists &&
      marketSignalsCycleColumnsPresent &&
      tradeExecutionsCycleColumnsPresent &&
      signalQualityCycleColumnsPresent,
  };
}

type RawMetricsRow = {
  total_executions: string;
  closed_trades: string;
  verified_closed_trades: string;
  unverified_closed_trades: string;
  winning_trades: string;
  losing_trades: string;
  breakeven_trades: string;
  open_positions: string;
  protection_failed: string;
  failed_executions: string;
  cancelled_executions: string;
  gross_realized_profit: string;
  gross_realized_loss: string;
  total_commissions: string;
  net_funding_fees: string;
  net_realized_pnl: string;
};

function buildCycleMetrics(
  raw: RawMetricsRow | undefined,
  signalsCount: number,
  qualityDecisionsCount: number,
): CyclePerformanceMetrics {
  const totalExecutions = toSafeCount(raw?.total_executions ?? 0, 'total_executions');
  const closedTrades = toSafeCount(raw?.closed_trades ?? 0, 'closed_trades');
  const verifiedClosedTrades = toSafeCount(
    raw?.verified_closed_trades ?? 0,
    'verified_closed_trades',
  );
  const unverifiedClosedTrades = toSafeCount(
    raw?.unverified_closed_trades ?? 0,
    'unverified_closed_trades',
  );
  const winningTrades = toSafeCount(raw?.winning_trades ?? 0, 'winning_trades');
  const losingTrades = toSafeCount(raw?.losing_trades ?? 0, 'losing_trades');
  const breakevenTrades = toSafeCount(raw?.breakeven_trades ?? 0, 'breakeven_trades');
  const openPositions = toSafeCount(raw?.open_positions ?? 0, 'open_positions');
  const protectionFailed = toSafeCount(raw?.protection_failed ?? 0, 'protection_failed');
  const failedExecutions = toSafeCount(raw?.failed_executions ?? 0, 'failed_executions');
  const cancelledExecutions = toSafeCount(raw?.cancelled_executions ?? 0, 'cancelled_executions');

  const grossRealizedProfit = round4(toFiniteNumber(raw?.gross_realized_profit, 0));
  const grossRealizedLoss = round4(toFiniteNumber(raw?.gross_realized_loss, 0));
  const totalCommissions = round4(toFiniteNumber(raw?.total_commissions, 0));
  const netFundingFees = round4(toFiniteNumber(raw?.net_funding_fees, 0));
  const netRealizedPnl = round4(toFiniteNumber(raw?.net_realized_pnl, 0));

  const winSummary = computeCycleWinRate(winningTrades, verifiedClosedTrades);
  const profitFactor =
    grossRealizedLoss > 0
      ? Number((grossRealizedProfit / grossRealizedLoss).toFixed(2))
      : null;
  const expectancy =
    verifiedClosedTrades > 0
      ? round4(netRealizedPnl / verifiedClosedTrades)
      : null;

  return {
    totalExecutions,
    closedTrades,
    verifiedClosedTrades,
    unverifiedClosedTrades,
    winningTrades,
    losingTrades,
    breakevenTrades,
    openPositions,
    protectionFailed,
    failedExecutions,
    cancelledExecutions,
    grossRealizedProfit,
    grossRealizedLoss,
    totalCommissions,
    netFundingFees,
    netRealizedPnl,
    winRate: winSummary.winRate,
    winRateLabel: winSummary.winRateLabel,
    winRateSufficient: winSummary.sufficientSample,
    winRateSufficiencyReason: winSummary.reason,
    profitFactor,
    expectancy,
    signalsCount,
    qualityDecisionsCount,
  };
}

async function queryScopedExecutionMetrics(
  queryFn: QueryFn,
  environment: TradingCycleEnvironment,
  scope:
    | { kind: 'ALL' }
    | { kind: 'UNARCHIVED' }
    | { kind: 'ARCHIVED_CYCLE'; cycleId: number },
  hasEvidenceTable: boolean,
): Promise<RawMetricsRow | undefined> {
  const scopeFilter =
    scope.kind === 'ALL'
      ? ''
      : scope.kind === 'UNARCHIVED'
        ? ' AND te.archived_cycle_id IS NULL'
        : ' AND te.archived_cycle_id = $2';
  const params: unknown[] =
    scope.kind === 'ARCHIVED_CYCLE' ? [environment, scope.cycleId] : [environment];

  const evidenceClause = hasEvidenceTable
    ? `AND EXISTS (
         SELECT 1
           FROM public.binance_demo_reconciliation_records evidence
          WHERE evidence.matched_execution_id = te.id
            AND evidence.record_type = 'TRADE_FILL'
       )`
    : '';

  const verifiedCondition = `
    te.execution_status = 'CLOSED'
    AND te.reconciliation_status = 'RECONCILED'
    AND te.net_realized_pnl IS NOT NULL
    ${evidenceClause}
  `;

  const res = await queryFn<RawMetricsRow>(
    `SELECT
       COUNT(*)::TEXT AS total_executions,
       COUNT(*) FILTER (WHERE te.execution_status = 'CLOSED')::TEXT AS closed_trades,
       COUNT(*) FILTER (WHERE ${verifiedCondition})::TEXT AS verified_closed_trades,
       COUNT(*) FILTER (
         WHERE te.execution_status = 'CLOSED' AND NOT (${verifiedCondition})
       )::TEXT AS unverified_closed_trades,
       COUNT(*) FILTER (
         WHERE ${verifiedCondition} AND te.net_realized_pnl > 0.00000001
       )::TEXT AS winning_trades,
       COUNT(*) FILTER (
         WHERE ${verifiedCondition} AND te.net_realized_pnl < -0.00000001
       )::TEXT AS losing_trades,
       COUNT(*) FILTER (
         WHERE ${verifiedCondition} AND ABS(te.net_realized_pnl) <= 0.00000001
       )::TEXT AS breakeven_trades,
       COUNT(*) FILTER (
         WHERE te.execution_status IN ('ENTRY_FILLED', 'PROTECTED')
       )::TEXT AS open_positions,
       COUNT(*) FILTER (
         WHERE te.execution_status = 'PROTECTION_FAILED'
       )::TEXT AS protection_failed,
       COUNT(*) FILTER (
         WHERE te.execution_status = 'FAILED'
       )::TEXT AS failed_executions,
       COUNT(*) FILTER (
         WHERE te.execution_status = 'CANCELLED'
       )::TEXT AS cancelled_executions,
       COALESCE(SUM(te.net_realized_pnl) FILTER (
         WHERE ${verifiedCondition} AND te.net_realized_pnl > 0
       ), 0)::TEXT AS gross_realized_profit,
       COALESCE(SUM(ABS(te.net_realized_pnl)) FILTER (
         WHERE ${verifiedCondition} AND te.net_realized_pnl < 0
       ), 0)::TEXT AS gross_realized_loss,
       COALESCE(SUM(COALESCE(te.commission_usdt, 0)) FILTER (
         WHERE ${verifiedCondition}
       ), 0)::TEXT AS total_commissions,
       COALESCE(SUM(COALESCE(te.funding_fee_usdt, 0)) FILTER (
         WHERE ${verifiedCondition}
       ), 0)::TEXT AS net_funding_fees,
       COALESCE(SUM(te.net_realized_pnl) FILTER (
         WHERE ${verifiedCondition}
       ), 0)::TEXT AS net_realized_pnl
     FROM public.trade_executions te
    WHERE te.exchange = 'BINANCE'
      AND te.environment = $1
      ${scopeFilter}`,
    params,
  );
  return res.rows[0];
}

export async function getFreshCyclePreview(options?: {
  environment?: TradingCycleEnvironment;
  queryFn?: QueryFn;
}): Promise<FreshCyclePreviewData> {
  const environment = options?.environment ?? 'DEMO';
  const queryFn = options?.queryFn ?? (query as unknown as QueryFn);
  const schema = await inspectTradingCyclesSchema(queryFn);

  const cycleFilter = schema.migrationApplied ? 'archived_cycle_id IS NULL' : 'TRUE';

  const [
    activeCycleRes,
    cycleCountRes,
    signalsRes,
    executionsRes,
    evidenceRes,
    readinessRes,
    qualityRes,
    aiTasksRes,
    squareQueueRes,
    highRiskRes,
    queueTablesRes,
  ] = await Promise.all([
    schema.tradingCyclesTableExists
      ? queryFn<{
          id: string;
          cycle_number: number;
          cycle_key: string;
          label: string;
          started_at: string;
        }>(
          `SELECT id::TEXT AS id, cycle_number, cycle_key, label, started_at::TEXT AS started_at
             FROM public.trading_cycles
            WHERE environment = $1 AND status = 'ACTIVE'
            ORDER BY cycle_number DESC
            LIMIT 1`,
          [environment],
        )
      : Promise.resolve({ rows: [], rowCount: 0 }),
    schema.tradingCyclesTableExists
      ? queryFn<{ max_num: number }>(
          `SELECT COALESCE(MAX(cycle_number), 0)::int AS max_num
             FROM public.trading_cycles
            WHERE environment = $1`,
          [environment],
        )
      : Promise.resolve({ rows: [{ max_num: 0 }], rowCount: 1 }),
    queryFn<{
      total_signals: string;
      unarchived_signals: string;
      archivable_signals: string;
      stale_open_signals: string;
    }>(
      `SELECT
         COUNT(*)::TEXT AS total_signals,
         COUNT(*) FILTER (WHERE ${cycleFilter})::TEXT AS unarchived_signals,
         COUNT(*) FILTER (
           WHERE ${cycleFilter}
             AND NOT EXISTS (
               SELECT 1
                 FROM public.trade_executions te
                WHERE te.signal_id = market_signals.id
                  AND te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'EXECUTING')
             )
         )::TEXT AS archivable_signals,
         COUNT(*) FILTER (
           WHERE ${cycleFilter}
             AND status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')
             AND NOT EXISTS (
               SELECT 1
                 FROM public.trade_executions te
                WHERE te.signal_id = market_signals.id
                  AND te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'EXECUTING')
             )
         )::TEXT AS stale_open_signals
       FROM public.market_signals`,
    ),
    queryFn<{ execution_status: string; count: string }>(
      `SELECT execution_status, COUNT(*)::TEXT AS count
         FROM public.trade_executions
        WHERE exchange = 'BINANCE' AND environment = $1
        GROUP BY execution_status
        ORDER BY execution_status`,
      [environment],
    ),
    schema.reconciliationRecordsExists
      ? queryFn<{ total_records: string; matched_trade_fills: string }>(
          `SELECT COUNT(*)::TEXT AS total_records,
                  COUNT(*) FILTER (
                    WHERE record_type = 'TRADE_FILL' AND matched_execution_id IS NOT NULL
                  )::TEXT AS matched_trade_fills
             FROM public.binance_demo_reconciliation_records`,
        )
      : Promise.resolve({ rows: [{ total_records: '0', matched_trade_fills: '0' }], rowCount: 1 }),
    queryFn<{
      open_positions: string;
      protection_failed: string;
      in_flight_executions: string;
      pending_execution_jobs: string;
      archivable_completed: string;
      closed_pending_reconciliation: string;
      verified_closed_trades: string;
      verified_net_pnl: string;
    }>(
      `SELECT
         COUNT(*) FILTER (
           WHERE execution_status IN ('ENTRY_FILLED', 'PROTECTED')
         )::TEXT AS open_positions,
         COUNT(*) FILTER (
           WHERE execution_status = 'PROTECTION_FAILED'
         )::TEXT AS protection_failed,
         COUNT(*) FILTER (
           WHERE execution_status = 'EXECUTING'
         )::TEXT AS in_flight_executions,
         COUNT(*) FILTER (
           WHERE ${cycleFilter} AND execution_status = 'AWAITING_CONFIRMATION'
         )::TEXT AS pending_execution_jobs,
         COUNT(*) FILTER (
           WHERE ${cycleFilter} AND execution_status IN ('CLOSED', 'FAILED', 'REJECTED', 'CANCELLED')
         )::TEXT AS archivable_completed,
         COUNT(*) FILTER (
           WHERE ${cycleFilter}
             AND execution_status = 'CLOSED'
             AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED'
         )::TEXT AS closed_pending_reconciliation,
         COUNT(*) FILTER (
           WHERE execution_status = 'CLOSED'
             AND reconciliation_status = 'RECONCILED'
             AND net_realized_pnl IS NOT NULL
             ${
               schema.reconciliationRecordsExists
                 ? `AND EXISTS (
                      SELECT 1
                        FROM public.binance_demo_reconciliation_records evidence
                       WHERE evidence.matched_execution_id = trade_executions.id
                         AND evidence.record_type = 'TRADE_FILL'
                    )`
                 : ''
             }
         )::TEXT AS verified_closed_trades,
         COALESCE(SUM(net_realized_pnl) FILTER (
           WHERE execution_status = 'CLOSED'
             AND reconciliation_status = 'RECONCILED'
             AND net_realized_pnl IS NOT NULL
             ${
               schema.reconciliationRecordsExists
                 ? `AND EXISTS (
                      SELECT 1
                        FROM public.binance_demo_reconciliation_records evidence
                       WHERE evidence.matched_execution_id = trade_executions.id
                         AND evidence.record_type = 'TRADE_FILL'
                    )`
                 : ''
             }
         ), 0)::TEXT AS verified_net_pnl
       FROM public.trade_executions
      WHERE exchange = 'BINANCE' AND environment = $1`,
      [environment],
    ),
    queryFn<{ total_decisions: string; archivable_decisions: string }>(
      `SELECT
         COUNT(*)::TEXT AS total_decisions,
         COUNT(*) FILTER (
           WHERE ${cycleFilter}
             AND (
               signal_id IS NULL
               OR NOT EXISTS (
                 SELECT 1
                   FROM public.trade_executions te
                  WHERE te.signal_id = signal_quality_decisions.signal_id
                    AND te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'EXECUTING')
               )
             )
         )::TEXT AS archivable_decisions
       FROM public.signal_quality_decisions`,
    ),
    schema.aiAdvisoryTasksExists
      ? queryFn<{ pending_cnt: string; running_cnt: string }>(
          `SELECT
             COUNT(*) FILTER (WHERE status IN ('pending', 'deferred'))::TEXT AS pending_cnt,
             COUNT(*) FILTER (WHERE status = 'running')::TEXT AS running_cnt
           FROM public.ai_advisory_tasks`,
        )
      : Promise.resolve({ rows: [{ pending_cnt: '0', running_cnt: '0' }], rowCount: 1 }),
    schema.squarePostQueueExists
      ? queryFn<{ pending_cnt: string; processing_cnt: string }>(
          `SELECT
             COUNT(*) FILTER (
               WHERE status IN ('PENDING', 'RETRY_SCHEDULED', 'QUOTA_HOLD', 'SCHEDULED', 'AWAITING_APPROVAL')
             )::TEXT AS pending_cnt,
             COUNT(*) FILTER (WHERE status = 'PROCESSING')::TEXT AS processing_cnt
           FROM public.square_post_queue`,
        )
      : Promise.resolve({ rows: [{ pending_cnt: '0', processing_cnt: '0' }], rowCount: 1 }),
    schema.highRiskSignalsExists
      ? queryFn<{ active_cnt: string }>(
          `SELECT COUNT(*) FILTER (WHERE lifecycle_status = 'ACTIVE')::TEXT AS active_cnt
             FROM public.high_risk_scalping_signals`,
        )
      : Promise.resolve({ rows: [{ active_cnt: '0' }], rowCount: 1 }),
    queryFn<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_type = 'BASE TABLE'
          AND (table_name ILIKE '%job%' OR table_name ILIKE '%queue%' OR table_name ILIKE '%task%')
        ORDER BY table_name`,
    ),
  ]);

  const signalsRow = signalsRes.rows[0];
  const evidenceRow = evidenceRes.rows[0];
  const readiness = readinessRes.rows[0];
  const qualityRow = qualityRes.rows[0];
  const aiTasksRow = aiTasksRes.rows[0];
  const squareQueueRow = squareQueueRes.rows[0];
  const highRiskRow = highRiskRes.rows[0];

  if (!signalsRow || !evidenceRow || !readiness || !qualityRow) {
    throw new Error('Fresh cycle preview is missing required database evidence.');
  }

  const verifiedNetPnl = toFiniteNumber(readiness.verified_net_pnl, NaN);
  if (!Number.isFinite(verifiedNetPnl)) {
    throw new Error('Fresh cycle preview returned invalid verified P&L.');
  }

  const executionCounts = executionsRes.rows.map((row) => ({
    status: row.execution_status,
    count: toSafeCount(row.count, 'execution_status_count'),
  }));

  const openPositions = toSafeCount(readiness.open_positions, 'open_positions');
  const protectionFailed = toSafeCount(readiness.protection_failed, 'protection_failed');
  const inFlightExecutions = toSafeCount(readiness.in_flight_executions, 'in_flight_executions');
  const pendingExecutionJobs = toSafeCount(readiness.pending_execution_jobs, 'pending_execution_jobs');
  const archivableCompletedExecutions = toSafeCount(
    readiness.archivable_completed,
    'archivable_completed',
  );
  const closedPendingReconciliation = toSafeCount(
    readiness.closed_pending_reconciliation,
    'closed_pending_reconciliation',
  );
  const staleAiTasksPending = toSafeCount(aiTasksRow?.pending_cnt ?? 0, 'stale_ai_tasks_pending');
  const staleAiTasksRunning = toSafeCount(aiTasksRow?.running_cnt ?? 0, 'stale_ai_tasks_running');
  const staleSquareJobsPending = toSafeCount(
    squareQueueRow?.pending_cnt ?? 0,
    'stale_square_jobs_pending',
  );
  const staleSquareJobsProcessing = toSafeCount(
    squareQueueRow?.processing_cnt ?? 0,
    'stale_square_jobs_processing',
  );

  const blockers: string[] = [];
  if (!schema.migrationApplied) {
    blockers.push(
      'Additive migration 20261206190000_trading_cycles.sql has not been applied to this database yet.',
    );
  }
  if (inFlightExecutions > 0) {
    blockers.push(
      `${inFlightExecutions} execution(s) are currently EXECUTING; wait until exchange submission settles.`,
    );
  }
  if (protectionFailed > 0) {
    blockers.push(
      `${protectionFailed} unresolved exchange position(s) are in PROTECTION_FAILED; repair or close SL/TP protection before activating a new cycle.`,
    );
  }
  if (staleAiTasksRunning > 0) {
    blockers.push(
      `${staleAiTasksRunning} AI advisory task(s) are currently running; wait for lease completion.`,
    );
  }
  if (staleSquareJobsProcessing > 0) {
    blockers.push(
      `${staleSquareJobsProcessing} Binance Square queue job(s) are currently PROCESSING; wait for completion.`,
    );
  }

  const warnings: string[] = [];
  if (openPositions > 0) {
    warnings.push(
      `${openPositions} open Binance Demo position(s) (ENTRY_FILLED/PROTECTED) will NEVER be archived or reset; they remain live, protected, and unarchived.`,
    );
  }
  if (closedPendingReconciliation > 0) {
    warnings.push(
      `${closedPendingReconciliation} closed Demo execution(s) are still awaiting Binance reconciliation.`,
    );
  }

  const activeRow = activeCycleRes.rows[0];
  const maxCycleNumber = Number(cycleCountRes.rows[0]?.max_num ?? 0);
  const currentCycleNumber = activeRow
    ? activeRow.cycle_number
    : Math.max(1, maxCycleNumber + 1);
  const nextCycleNumber = activeRow
    ? activeRow.cycle_number + 1
    : Math.max(2, maxCycleNumber + 1);

  return {
    previewOnly: true,
    activationAvailable: schema.migrationApplied && blockers.length === 0,
    migrationApplied: schema.migrationApplied,
    environment,
    generatedAt: new Date().toISOString(),
    activeCycle: activeRow
      ? {
          id: Number(activeRow.id),
          cycleNumber: activeRow.cycle_number,
          cycleKey: activeRow.cycle_key,
          label: activeRow.label,
          status: 'ACTIVE',
          startedAt: activeRow.started_at,
        }
      : {
          id: null,
          cycleNumber: currentCycleNumber,
          cycleKey: formatCycleKey(environment, currentCycleNumber),
          label: `Baseline ${environment} Cycle #${currentCycleNumber}`,
          status: 'BASELINE_UNMIGRATED',
          startedAt: null,
        },
    nextCyclePreview: {
      cycleNumber: nextCycleNumber,
      cycleKey: formatCycleKey(environment, nextCycleNumber),
      proposedLabel: `${environment === 'DEMO' ? 'Demo' : 'Testnet'} Cycle #${nextCycleNumber}`,
    },
    proposedReportingBaseline: {
      closedTrades: 0,
      netRealizedPnl: 0,
      winRate: null,
      winRateLabel: 'Unavailable',
    },
    preservedHistory: {
      signals: toSafeCount(signalsRow.total_signals, 'total_signals'),
      demoExecutions: executionCounts.reduce((sum, item) => sum + item.count, 0),
      demoEvidenceRecords: toSafeCount(evidenceRow.total_records, 'total_records'),
      matchedTradeFills: toSafeCount(evidenceRow.matched_trade_fills, 'matched_trade_fills'),
      verifiedClosedTrades: toSafeCount(readiness.verified_closed_trades, 'verified_closed_trades'),
      verifiedNetPnl: round4(verifiedNetPnl),
      qualityDecisions: toSafeCount(qualityRow.total_decisions, 'total_decisions'),
    },
    demoReadiness: {
      openPositions,
      protectionFailed,
      closedPendingReconciliation,
      inFlightExecutions,
    },
    isolationImpact: {
      archivableSignals: toSafeCount(signalsRow.archivable_signals, 'archivable_signals'),
      staleOpenSignals: toSafeCount(signalsRow.stale_open_signals, 'stale_open_signals'),
      highRiskActiveSignals: toSafeCount(highRiskRow?.active_cnt ?? 0, 'high_risk_active_signals'),
      archivableCompletedExecutions,
      pendingExecutionJobs,
      inFlightExecutions,
      preservedOpenPositions: openPositions,
      preservedProtectionFailed: protectionFailed,
      archivableQualityDecisions: toSafeCount(
        qualityRow.archivable_decisions,
        'archivable_decisions',
      ),
      staleAiTasksPending,
      staleAiTasksRunning,
      staleSquareJobsPending,
      staleSquareJobsProcessing,
    },
    safetyChecks: {
      canActivate: schema.migrationApplied && blockers.length === 0,
      requiresOpenPositionAcknowledgment: openPositions > 0,
      blockers,
      warnings,
      requiredConfirmationPhrase: TRADING_CYCLE_CONFIRMATION_PHRASE,
      minimumTradesForWinRate: MINIMUM_TRADES_FOR_WIN_RATE,
    },
    executionsByStatus: executionCounts,
    detectedQueueTables: queueTablesRes.rows.map((row) => row.table_name),
    changesMade: {
      recordsArchived: 0,
      jobsCancelled: 0,
      aiTasksExpired: 0,
      cycleActivated: false,
      exchangeBalancesAltered: false,
    },
  };
}

export async function getTradingCyclesReport(options?: {
  environment?: TradingCycleEnvironment;
  cycleId?: number;
  queryFn?: QueryFn;
}): Promise<TradingCyclesReport> {
  const environment = options?.environment ?? 'DEMO';
  const queryFn = options?.queryFn ?? (query as unknown as QueryFn);
  const schema = await inspectTradingCyclesSchema(queryFn);

  const activeScope = schema.migrationApplied
    ? ({ kind: 'UNARCHIVED' } as const)
    : ({ kind: 'ALL' } as const);
  const activeSignalWhere = schema.migrationApplied ? 'WHERE archived_cycle_id IS NULL' : '';

  const [activeExecRaw, activeCountsRes, cycleRowsRes] = await Promise.all([
    queryScopedExecutionMetrics(
      queryFn,
      environment,
      activeScope,
      schema.reconciliationRecordsExists,
    ),
    queryFn<{ signals_cnt: string; quality_cnt: string }>(
      `SELECT
         (SELECT COUNT(*)::TEXT FROM public.market_signals ${activeSignalWhere}) AS signals_cnt,
         (SELECT COUNT(*)::TEXT FROM public.signal_quality_decisions ${activeSignalWhere}) AS quality_cnt`,
    ),
    schema.tradingCyclesTableExists
      ? queryFn<{
          id: string;
          cycle_number: number;
          cycle_key: string;
          label: string;
          environment: string;
          status: 'ACTIVE' | 'ARCHIVED';
          started_at: string;
          ended_at: string | null;
          started_by: number | null;
          notes: string | null;
          archive_summary_json: Record<string, unknown> | null;
        }>(
          `SELECT id::TEXT AS id, cycle_number, cycle_key, label, environment, status,
                  started_at::TEXT AS started_at, ended_at::TEXT AS ended_at,
                  started_by, notes, archive_summary_json
             FROM public.trading_cycles
            WHERE environment = $1
            ORDER BY cycle_number DESC`,
          [environment],
        )
      : Promise.resolve({ rows: [], rowCount: 0 }),
  ]);

  const activeCounts = activeCountsRes.rows[0];
  const activeMetrics = buildCycleMetrics(
    activeExecRaw,
    toSafeCount(activeCounts?.signals_cnt ?? 0, 'active_signals_cnt'),
    toSafeCount(activeCounts?.quality_cnt ?? 0, 'active_quality_cnt'),
  );

  const activeDbRow = cycleRowsRes.rows.find((row) => row.status === 'ACTIVE');
  const activeCycle: TradingCycleRecordSummary = activeDbRow
    ? {
        id: Number(activeDbRow.id),
        cycleNumber: activeDbRow.cycle_number,
        cycleKey: activeDbRow.cycle_key,
        label: activeDbRow.label,
        environment: activeDbRow.environment,
        status: 'ACTIVE',
        startedAt: activeDbRow.started_at,
        endedAt: null,
        startedBy: activeDbRow.started_by,
        notes: activeDbRow.notes,
        archiveSummary: activeDbRow.archive_summary_json ?? {},
        metrics: activeMetrics,
      }
    : {
        id: null,
        cycleNumber: 1,
        cycleKey: formatCycleKey(environment, 1),
        label: `Baseline ${environment} Cycle #1`,
        environment,
        status: 'BASELINE_UNMIGRATED',
        startedAt: null,
        endedAt: null,
        startedBy: null,
        notes: 'Pre-isolation baseline reporting across unarchived records.',
        archiveSummary: {},
        metrics: activeMetrics,
      };

  const archivedRows = cycleRowsRes.rows.filter((row) => row.status === 'ARCHIVED');
  const archivedSummaries: TradingCycleRecordSummary[] = await Promise.all(
    archivedRows.map(async (row) => {
      const cid = Number(row.id);
      const [execRaw, cntRes] = await Promise.all([
        queryScopedExecutionMetrics(
          queryFn,
          environment,
          { kind: 'ARCHIVED_CYCLE', cycleId: cid },
          schema.reconciliationRecordsExists,
        ),
        queryFn<{ signals_cnt: string; quality_cnt: string }>(
          `SELECT
             (SELECT COUNT(*)::TEXT FROM public.market_signals WHERE archived_cycle_id = $1) AS signals_cnt,
             (SELECT COUNT(*)::TEXT FROM public.signal_quality_decisions WHERE archived_cycle_id = $1) AS quality_cnt`,
          [cid],
        ),
      ]);
      const counts = cntRes.rows[0];
      return {
        id: cid,
        cycleNumber: row.cycle_number,
        cycleKey: row.cycle_key,
        label: row.label,
        environment: row.environment,
        status: 'ARCHIVED',
        startedAt: row.started_at,
        endedAt: row.ended_at,
        startedBy: row.started_by,
        notes: row.notes,
        archiveSummary: row.archive_summary_json ?? {},
        metrics: buildCycleMetrics(
          execRaw,
          toSafeCount(counts?.signals_cnt ?? 0, 'archived_signals_cnt'),
          toSafeCount(counts?.quality_cnt ?? 0, 'archived_quality_cnt'),
        ),
      };
    }),
  );

  const cycles: TradingCycleRecordSummary[] = [activeCycle, ...archivedSummaries];
  const previousArchived = archivedSummaries[0] ?? null;

  const comparison: TradingCyclesComparison | null = previousArchived
    ? {
        currentCycleKey: activeCycle.cycleKey,
        previousCycleKey: previousArchived.cycleKey,
        netRealizedPnlDelta: round4(
          activeCycle.metrics.netRealizedPnl - previousArchived.metrics.netRealizedPnl,
        ),
        verifiedClosedTradesDelta:
          activeCycle.metrics.verifiedClosedTrades -
          previousArchived.metrics.verifiedClosedTrades,
        winRateDelta:
          activeCycle.metrics.winRate !== null && previousArchived.metrics.winRate !== null
            ? Number((activeCycle.metrics.winRate - previousArchived.metrics.winRate).toFixed(1))
            : null,
        profitFactorDelta:
          activeCycle.metrics.profitFactor !== null &&
          previousArchived.metrics.profitFactor !== null
            ? Number(
                (activeCycle.metrics.profitFactor - previousArchived.metrics.profitFactor).toFixed(2),
              )
            : null,
        signalsCountDelta:
          activeCycle.metrics.signalsCount - previousArchived.metrics.signalsCount,
      }
    : null;

  const selectedCycle =
    options?.cycleId !== undefined
      ? cycles.find((c) => c.id === options.cycleId) ?? null
      : null;

  return {
    migrationApplied: schema.migrationApplied,
    environment,
    generatedAt: new Date().toISOString(),
    minimumTradesForWinRate: MINIMUM_TRADES_FOR_WIN_RATE,
    activeCycle,
    cycles,
    selectedCycle,
    comparison,
  };
}

export async function activateFreshTradingCycle(
  input: ActivateFreshCycleInput,
  deps?: { poolLike?: PoolLike },
): Promise<ActivateFreshCycleResult> {
  const environment = input.environment ?? 'DEMO';
  if (environment !== 'DEMO' && environment !== 'TESTNET') {
    throw new TradingCycleError(
      'INVALID_ENVIRONMENT',
      'Fresh trading cycle activation is restricted to DEMO or TESTNET environments.',
      422,
    );
  }
  if (!Number.isSafeInteger(input.adminUserId) || input.adminUserId <= 0) {
    throw new TradingCycleError(
      'INVALID_ADMIN',
      'Valid administrator identity is required to activate a trading cycle.',
      403,
    );
  }
  if (input.manualBackupConfirmed !== true) {
    throw new TradingCycleError(
      'BACKUP_CONFIRMATION_REQUIRED',
      'Manual database/evidence backup confirmation is required before activating a fresh cycle.',
      400,
    );
  }
  if (input.ownerApprovalConfirmed !== true) {
    throw new TradingCycleError(
      'OWNER_APPROVAL_REQUIRED',
      'Explicit owner approval confirmation is required before activating a fresh cycle.',
      400,
    );
  }
  if (input.confirmationPhrase.trim() !== TRADING_CYCLE_CONFIRMATION_PHRASE) {
    throw new TradingCycleError(
      'CONFIRMATION_PHRASE_MISMATCH',
      `Type the exact confirmation phrase "${TRADING_CYCLE_CONFIRMATION_PHRASE}" to activate.`,
      400,
    );
  }

  const dbPool = deps?.poolLike ?? (pool() as unknown as PoolLike);
  const client = await dbPool.connect();
  let discard = false;

  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '10s'");
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1))`,
      [`smartexit_trading_cycle:${environment}`],
    );

    const schema = await inspectTradingCyclesSchema(client.query.bind(client));
    if (!schema.migrationApplied) {
      throw new TradingCycleError(
        'MIGRATION_NOT_APPLIED',
        'Additive migration 20261206190000_trading_cycles.sql must be applied before activating a cycle.',
        409,
      );
    }

    const [execStateRes, aiRunningRes, squareProcessingRes] = await Promise.all([
      client.query<{
        open_positions: string;
        protection_failed: string;
        in_flight_executions: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE execution_status IN ('ENTRY_FILLED', 'PROTECTED'))::TEXT AS open_positions,
           COUNT(*) FILTER (WHERE execution_status = 'PROTECTION_FAILED')::TEXT AS protection_failed,
           COUNT(*) FILTER (WHERE execution_status = 'EXECUTING')::TEXT AS in_flight_executions
         FROM public.trade_executions
        WHERE exchange = 'BINANCE' AND environment = $1`,
        [environment],
      ),
      schema.aiAdvisoryTasksExists
        ? client.query<{ running_cnt: string }>(
            `SELECT COUNT(*) FILTER (WHERE status = 'running')::TEXT AS running_cnt
               FROM public.ai_advisory_tasks`,
          )
        : Promise.resolve({ rows: [{ running_cnt: '0' }], rowCount: 1 }),
      schema.squarePostQueueExists
        ? client.query<{ processing_cnt: string }>(
            `SELECT COUNT(*) FILTER (WHERE status = 'PROCESSING')::TEXT AS processing_cnt
               FROM public.square_post_queue`,
          )
        : Promise.resolve({ rows: [{ processing_cnt: '0' }], rowCount: 1 }),
    ]);

    const execState = execStateRes.rows[0];
    const openPositions = toSafeCount(execState?.open_positions ?? 0, 'open_positions');
    const protectionFailed = toSafeCount(execState?.protection_failed ?? 0, 'protection_failed');
    const inFlightExecutions = toSafeCount(
      execState?.in_flight_executions ?? 0,
      'in_flight_executions',
    );
    const runningAiTasks = toSafeCount(aiRunningRes.rows[0]?.running_cnt ?? 0, 'running_ai_tasks');
    const processingSquareJobs = toSafeCount(
      squareProcessingRes.rows[0]?.processing_cnt ?? 0,
      'processing_square_jobs',
    );

    const blockers: string[] = [];
    if (inFlightExecutions > 0) {
      blockers.push(`${inFlightExecutions} execution(s) are currently EXECUTING.`);
    }
    if (protectionFailed > 0) {
      blockers.push(
        `${protectionFailed} unresolved exchange position(s) are in PROTECTION_FAILED.`,
      );
    }
    if (runningAiTasks > 0) {
      blockers.push(`${runningAiTasks} AI advisory task(s) are currently running.`);
    }
    if (processingSquareJobs > 0) {
      blockers.push(`${processingSquareJobs} Square queue job(s) are currently PROCESSING.`);
    }
    if (openPositions > 0 && input.acknowledgeOpenPositionsPreserved !== true) {
      blockers.push(
        `${openPositions} open exchange position(s) exist; explicitly confirm they remain open, protected, and unarchived.`,
      );
    }

    if (blockers.length > 0) {
      throw new TradingCycleError(
        'CYCLE_ACTIVATION_BLOCKED',
        blockers[0]!,
        409,
        blockers,
      );
    }

    const [activeCycleRes, maxCycleRes, outgoingExecRaw, outgoingCountsRes] = await Promise.all([
      client.query<{
        id: string;
        cycle_number: number;
        cycle_key: string;
        label: string;
        environment: string;
        started_at: string;
        started_by: number | null;
        notes: string | null;
      }>(
        `SELECT id::TEXT AS id, cycle_number, cycle_key, label, environment,
                started_at::TEXT AS started_at, started_by, notes
           FROM public.trading_cycles
          WHERE environment = $1 AND status = 'ACTIVE'
          ORDER BY cycle_number DESC
          LIMIT 1
          FOR UPDATE`,
        [environment],
      ),
      client.query<{ max_num: number }>(
        `SELECT COALESCE(MAX(cycle_number), 0)::int AS max_num
           FROM public.trading_cycles
          WHERE environment = $1`,
        [environment],
      ),
      queryScopedExecutionMetrics(
        client.query.bind(client),
        environment,
        { kind: 'UNARCHIVED' },
        schema.reconciliationRecordsExists,
      ),
      client.query<{ signals_cnt: string; quality_cnt: string }>(
        `SELECT
           (SELECT COUNT(*)::TEXT FROM public.market_signals WHERE archived_cycle_id IS NULL) AS signals_cnt,
           (SELECT COUNT(*)::TEXT FROM public.signal_quality_decisions WHERE archived_cycle_id IS NULL) AS quality_cnt`,
      ),
    ]);

    const outgoingMetrics = buildCycleMetrics(
      outgoingExecRaw,
      toSafeCount(outgoingCountsRes.rows[0]?.signals_cnt ?? 0, 'outgoing_signals'),
      toSafeCount(outgoingCountsRes.rows[0]?.quality_cnt ?? 0, 'outgoing_quality'),
    );

    const existingActive = activeCycleRes.rows[0];
    const maxCycleNum = Number(maxCycleRes.rows[0]?.max_num ?? 0);
    const archivedCycleNumber = existingActive
      ? existingActive.cycle_number
      : Math.max(1, maxCycleNum + 1);
    const archivedCycleKey = existingActive
      ? existingActive.cycle_key
      : formatCycleKey(environment, archivedCycleNumber);
    const archivedCycleLabel = existingActive
      ? existingActive.label
      : `Baseline ${environment} Cycle #${archivedCycleNumber}`;

    const archiveSummary = {
      ...outgoingMetrics,
      manualBackupConfirmed: true,
      archivedByAdminId: input.adminUserId,
      preservedOpenPositions: openPositions,
      archivedAt: new Date().toISOString(),
    };

    let archivedRow: {
      id: string;
      cycle_number: number;
      cycle_key: string;
      label: string;
      environment: string;
      started_at: string;
      ended_at: string;
      started_by: number | null;
      notes: string | null;
    };

    if (existingActive) {
      const updated = await client.query<typeof archivedRow>(
        `UPDATE public.trading_cycles
            SET status = 'ARCHIVED',
                ended_at = NOW(),
                archive_summary_json = $2::jsonb,
                updated_at = NOW()
          WHERE id = $1
          RETURNING id::TEXT AS id, cycle_number, cycle_key, label, environment,
                    started_at::TEXT AS started_at, ended_at::TEXT AS ended_at,
                    started_by, notes`,
        [Number(existingActive.id), JSON.stringify(archiveSummary)],
      );
      archivedRow = updated.rows[0]!;
    } else {
      const insertedArchived = await client.query<typeof archivedRow>(
        `INSERT INTO public.trading_cycles (
           cycle_number, cycle_key, label, environment, status,
           started_at, ended_at, started_by, notes, archive_summary_json
         )
         VALUES (
           $1, $2, $3, $4::TEXT, 'ARCHIVED',
           COALESCE(
             (SELECT MIN(created_at) FROM public.trade_executions WHERE exchange = 'BINANCE' AND environment::TEXT = $4::TEXT),
             NOW()
           ),
           NOW(),
           $5,
           'Initial historical baseline archived on first fresh cycle activation.',
           $6::jsonb
         )
         RETURNING id::TEXT AS id, cycle_number, cycle_key, label, environment,
                   started_at::TEXT AS started_at, ended_at::TEXT AS ended_at,
                   started_by, notes`,
        [
          archivedCycleNumber,
          archivedCycleKey,
          archivedCycleLabel,
          environment,
          input.adminUserId,
          JSON.stringify(archiveSummary),
        ],
      );
      archivedRow = insertedArchived.rows[0]!;
    }

    const archivedCycleId = Number(archivedRow.id);

    // 1. Archive completed historical executions (ZERO deletion, NEVER touches ENTRY_FILLED/PROTECTED/PROTECTION_FAILED/EXECUTING)
    const archivedExecRes = await client.query<{ id: string }>(
      `UPDATE public.trade_executions
          SET archived_cycle_id = $1,
              cycle_id = COALESCE(cycle_id, $1),
              updated_at = NOW()
        WHERE exchange = 'BINANCE'
          AND environment = $2
          AND archived_cycle_id IS NULL
          AND execution_status IN ('CLOSED', 'FAILED', 'REJECTED', 'CANCELLED')
        RETURNING id::TEXT AS id`,
      [archivedCycleId, environment],
    );

    // 2. Isolate unsubmitted AWAITING_CONFIRMATION execution jobs so they cannot enter the new cycle
    const cancelledPendingRes = await client.query<{ id: string }>(
      `UPDATE public.trade_executions
          SET execution_status = 'CANCELLED',
              archived_cycle_id = $1,
              cycle_id = COALESCE(cycle_id, $1),
              error_code = 'CYCLE_ISOLATED',
              error_message = $3,
              updated_at = NOW()
        WHERE exchange = 'BINANCE'
          AND environment = $2
          AND archived_cycle_id IS NULL
          AND execution_status = 'AWAITING_CONFIRMATION'
        RETURNING id::TEXT AS id`,
      [
        archivedCycleId,
        environment,
        `Isolated before fresh trading cycle (${archivedCycleKey}).`,
      ],
    );

    // 3. Verify invariant: zero unresolved open/unprotected exchange positions were archived
    const invariantRes = await client.query<{ violated_count: string }>(
      `SELECT COUNT(*)::TEXT AS violated_count
         FROM public.trade_executions
        WHERE exchange = 'BINANCE'
          AND environment = $1
          AND execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'EXECUTING')
          AND archived_cycle_id IS NOT NULL`,
      [environment],
    );
    if (toSafeCount(invariantRes.rows[0]?.violated_count ?? 0, 'violated_count') > 0) {
      throw new TradingCycleError(
        'OPEN_POSITION_INVARIANT_VIOLATION',
        'Safety abort: open or unprotected exchange positions cannot be archived.',
        500,
      );
    }

    // 4. Archive signals not backing any unresolved open/in-flight position (ZERO deletion)
    const archivedSignalsRes = await client.query<{ id: string }>(
      `UPDATE public.market_signals
          SET archived_cycle_id = $1,
              cycle_id = COALESCE(cycle_id, $1)
        WHERE archived_cycle_id IS NULL
          AND NOT EXISTS (
            SELECT 1
              FROM public.trade_executions te
             WHERE te.signal_id = market_signals.id
               AND te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'EXECUTING')
          )
        RETURNING id::TEXT AS id`,
      [archivedCycleId],
    );

    // 5. Archive signal quality decisions not backing any unresolved open/in-flight position
    const archivedDecisionsRes = await client.query<{ id: string }>(
      `UPDATE public.signal_quality_decisions
          SET archived_cycle_id = $1,
              cycle_id = COALESCE(cycle_id, $1)
        WHERE archived_cycle_id IS NULL
          AND (
            signal_id IS NULL
            OR NOT EXISTS (
              SELECT 1
                FROM public.trade_executions te
               WHERE te.signal_id = signal_quality_decisions.signal_id
                 AND te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'EXECUTING')
            )
          )
        RETURNING id::TEXT AS id`,
      [archivedCycleId],
    );

    const nextCycleNumber = archivedCycleNumber + 1;
    const nextCycleKey = formatCycleKey(environment, nextCycleNumber);
    const isolationReason = `Isolated before fresh trading cycle ${nextCycleKey}.`;

    // 6. Isolate stale pending AI advisory tasks so they cannot enter the new cycle
    const expiredAiTasksRes = schema.aiAdvisoryTasksExists
      ? await client.query<{ id: string }>(
          `UPDATE public.ai_advisory_tasks
              SET status = 'expired',
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  completed_at = NOW(),
                  updated_at = NOW(),
                  last_error = $1
            WHERE status IN ('pending', 'deferred')
            RETURNING id::TEXT AS id`,
          [isolationReason],
        )
      : { rows: [], rowCount: 0 };

    // 7. Isolate stale pending Binance Square queue jobs so they cannot post old-cycle signals
    const cancelledSquareRes = schema.squarePostQueueExists
      ? await client.query<{ id: string }>(
          `UPDATE public.square_post_queue
              SET status = 'CANCELLED',
                  cancelled_at = COALESCE(cancelled_at, NOW()),
                  cancelled_by_admin_id = $1,
                  lease_owner = NULL,
                  lease_until = NULL,
                  error_code = 'CYCLE_ISOLATED',
                  error_reason = $2,
                  updated_at = NOW()
            WHERE status IN ('PENDING', 'RETRY_SCHEDULED', 'QUOTA_HOLD', 'SCHEDULED', 'AWAITING_APPROVAL')
            RETURNING id::TEXT AS id`,
          [input.adminUserId, isolationReason],
        )
      : { rows: [], rowCount: 0 };

    // 8. Create the new ACTIVE cycle starting with 0 trades, 0 PnL, Unavailable win rate
    const nextLabel =
      input.label?.trim().slice(0, 120) ||
      `${environment === 'DEMO' ? 'Demo' : 'Testnet'} Cycle #${nextCycleNumber}`;
    const nextNotes = input.notes?.trim().slice(0, 1000) || null;

    const newActiveRes = await client.query<{
      id: string;
      cycle_number: number;
      cycle_key: string;
      label: string;
      environment: string;
      started_at: string;
      started_by: number | null;
      notes: string | null;
    }>(
      `INSERT INTO public.trading_cycles (
         cycle_number, cycle_key, label, environment, status,
         started_at, ended_at, started_by, notes, archive_summary_json
       )
       VALUES ($1, $2, $3, $4, 'ACTIVE', NOW(), NULL, $5, $6, '{}'::jsonb)
       RETURNING id::TEXT AS id, cycle_number, cycle_key, label, environment,
                 started_at::TEXT AS started_at, started_by, notes`,
      [
        nextCycleNumber,
        nextCycleKey,
        nextLabel,
        environment,
        input.adminUserId,
        nextNotes,
      ],
    );
    const newActiveRow = newActiveRes.rows[0]!;

    await client.query('COMMIT');

    const emptyMetrics = buildCycleMetrics(undefined, 0, 0);

    return {
      activated: true,
      environment,
      archivedCycle: {
        id: archivedCycleId,
        cycleNumber: archivedRow.cycle_number,
        cycleKey: archivedRow.cycle_key,
        label: archivedRow.label,
        environment: archivedRow.environment,
        status: 'ARCHIVED',
        startedAt: archivedRow.started_at,
        endedAt: archivedRow.ended_at,
        startedBy: archivedRow.started_by,
        notes: archivedRow.notes,
        archiveSummary,
        metrics: outgoingMetrics,
      },
      activeCycle: {
        id: Number(newActiveRow.id),
        cycleNumber: newActiveRow.cycle_number,
        cycleKey: newActiveRow.cycle_key,
        label: newActiveRow.label,
        environment: newActiveRow.environment,
        status: 'ACTIVE',
        startedAt: newActiveRow.started_at,
        endedAt: null,
        startedBy: newActiveRow.started_by,
        notes: newActiveRow.notes,
        archiveSummary: {},
        metrics: {
          ...emptyMetrics,
          openPositions,
        },
      },
      isolationCounts: {
        archivedExecutions: archivedExecRes.rowCount ?? archivedExecRes.rows.length,
        cancelledPendingExecutionJobs:
          cancelledPendingRes.rowCount ?? cancelledPendingRes.rows.length,
        archivedSignals: archivedSignalsRes.rowCount ?? archivedSignalsRes.rows.length,
        archivedQualityDecisions:
          archivedDecisionsRes.rowCount ?? archivedDecisionsRes.rows.length,
        expiredAiTasks: expiredAiTasksRes.rowCount ?? expiredAiTasksRes.rows.length,
        cancelledSquareJobs: cancelledSquareRes.rowCount ?? cancelledSquareRes.rows.length,
        preservedOpenPositions: openPositions,
      },
      newCycleBaseline: {
        closedTrades: 0,
        netRealizedPnl: 0,
        winRate: null,
        winRateLabel: 'Unavailable',
      },
      exchangeBalancesAltered: false,
      recordsDeleted: 0,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    client.release(discard);
  }
}
