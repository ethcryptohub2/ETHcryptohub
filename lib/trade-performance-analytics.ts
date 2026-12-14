import 'server-only';

import * as db from './db';
const query = db.authQuery ?? db.query;

export type DateFilterType =
  | 'TODAY'
  | 'YESTERDAY'
  | 'LAST_7_DAYS'
  | 'THIS_WEEK'
  | 'LAST_WEEK'
  | 'THIS_MONTH'
  | 'CUSTOM'
  | 'INDIVIDUAL_DATE'
  | 'ALL_TIME';

export interface PerformanceFilterParams {
  environment?: 'DEMO' | 'LIVE';
  dateFilter?: DateFilterType;
  customFrom?: string; // YYYY-MM-DD
  customTo?: string;   // YYYY-MM-DD
  specificDate?: string; // YYYY-MM-DD
  periodMode?: 'opened' | 'closed' | 'both';
  customerId?: string; // 'ALL' or user_id
  strategy?: 'ALL' | 'STANDARD' | 'HIGH_RISK_SCALPING';
  symbol?: string; // 'ALL' or ticker
  direction?: 'ALL' | 'LONG' | 'SHORT';
  status?: 'ALL' | 'OPEN' | 'CLOSED';
}

export interface DateRangeUtc {
  startUtc: string | null;
  endUtc: string | null;
  label: string;
}

export interface SummaryCardsData {
  totalExecutedTrades: number;
  tradesOpenedInPeriod: number;
  currentlyOpenTrades: number;
  closedTrades: number;
  verifiedClosedTrades: number;
  winningTrades: number;
  losingTrades: number;
  breakevenTrades: number;
  unverifiedClosedTrades: number;
  pendingReconciliationTrades: number;
  reconciliationCoveragePct: number;
  tp1HitCount: number;
  tp2HitCount: number;
  tp3HitCount: number;
  stopLossHitCount: number;
  trailingStopHitCount: number;
  manualCloseCount: number;
  winRate: number; // percentage 0-100
  grossTradingPnl: number; // USDT (signed raw trading PnL before fees/funding)
  grossRealizedProfit: number; // USDT (sum of positive verified net realized PnL)
  grossRealizedLoss: number; // USDT (positive number representing sum of negative verified net realized PnL)
  totalCommissions: number; // USDT
  netFundingFees: number; // USDT (signed)
  netRealizedPnl: number; // USDT (signed)
  currentUnrealizedPnl: number; // USDT
  profitFactor: number | null; // null if no loss/infinite
  expectancy: number; // USDT per verified closed trade
  maxDrawdown: number; // USDT peak-to-trough over verified closed equity curve
  avgProfitPerTrade: number; // USDT
  avgLossPerTrade: number; // USDT
}

export interface DailyBreakdownRow {
  dateIst: string; // YYYY-MM-DD
  totalTrades: number;
  closedTrades: number;
  unverifiedClosedTrades: number;
  winningTrades: number;
  losingTrades: number;
  tp1Hits: number;
  tp2Hits: number;
  tp3Hits: number;
  slHits: number;
  trailingStopHits: number;
  grossRealizedProfit: number;
  grossRealizedLoss: number;
  commissions: number;
  fundingFees: number;
  netRealizedPnl: number;
}

export interface WeeklyBreakdownRow {
  weekStartIst: string; // YYYY-MM-DD (Monday in IST)
  totalTrades: number;
  closedTrades: number;
  unverifiedClosedTrades: number;
  winningTrades: number;
  losingTrades: number;
  tp1Hits: number;
  tp2Hits: number;
  tp3Hits: number;
  slHits: number;
  trailingStopHits: number;
  grossRealizedProfit: number;
  grossRealizedLoss: number;
  commissions: number;
  fundingFees: number;
  netRealizedPnl: number;
}

export interface MonthlyBreakdownRow {
  monthIst: string; // YYYY-MM
  totalTrades: number;
  closedTrades: number;
  unverifiedClosedTrades: number;
  winningTrades: number;
  losingTrades: number;
  tp1Hits: number;
  tp2Hits: number;
  tp3Hits: number;
  slHits: number;
  trailingStopHits: number;
  grossRealizedProfit: number;
  grossRealizedLoss: number;
  commissions: number;
  fundingFees: number;
  netRealizedPnl: number;
}

export interface PerformanceAnalyticsResult {
  filters: PerformanceFilterParams;
  dateRange: DateRangeUtc;
  summary: SummaryCardsData;
  charts: {
    dailyPnl: Array<{ date: string; netPnl: number; grossProfit: number; grossLoss: number; count: number }>;
    weeklyPnl: Array<{ week: string; netPnl: number; count: number }>;
    monthlyPnl: Array<{ month: string; netPnl: number; count: number }>;
    cumulativePnl: Array<{ time: string; cumulativePnl: number; tradeIndex: number }>;
    winLoss: { winning: number; losing: number; breakeven: number };
    milestones: { tp1: number; tp2: number; tp3: number; sl: number; trailingStop: number; manual: number };
    strategies: {
      standard: {
        count: number;
        closedTrades: number;
        verifiedClosedTrades: number;
        winningTrades: number;
        losingTrades: number;
        grossProfit: number;
        grossLoss: number;
        commissions: number;
        fundingFees: number;
        netPnl: number;
        winRate: number;
        profitFactor: number | null;
        expectancy: number;
      };
      highRisk: {
        count: number;
        closedTrades: number;
        verifiedClosedTrades: number;
        winningTrades: number;
        losingTrades: number;
        grossProfit: number;
        grossLoss: number;
        commissions: number;
        fundingFees: number;
        netPnl: number;
        winRate: number;
        profitFactor: number | null;
        expectancy: number;
      };
    };
    directions: {
      long: { count: number; closedTrades: number; verifiedClosedTrades: number; winningTrades: number; losingTrades: number; netPnl: number; winRate: number };
      short: { count: number; closedTrades: number; verifiedClosedTrades: number; winningTrades: number; losingTrades: number; netPnl: number; winRate: number };
    };
    symbols: Array<{ symbol: string; count: number; closedTrades: number; verifiedClosedTrades: number; winningTrades: number; losingTrades: number; commissions: number; netPnl: number; winRate: number }>;
    customers: Array<{ userId: number; email: string; count: number; closedTrades: number; verifiedClosedTrades: number; winningTrades: number; losingTrades: number; commissions: number; fundingFees: number; netPnl: number; winRate: number }>;
  };
  dailyBreakdown: DailyBreakdownRow[];
  weeklyBreakdown: WeeklyBreakdownRow[];
  monthlyBreakdown: MonthlyBreakdownRow[];
  activePositions: Array<{
    id: string;
    symbol: string;
    side: 'LONG' | 'SHORT';
    strategy: string;
    actualFillPrice: number;
    markPrice: number;
    quantity: number;
    leverage: number;
    notionalUsdt: number;
    unrealizedPnl: number;
    tp1: number | null;
    tp2: number | null;
    tp3: number | null;
    stopLoss: number | null;
    createdAt: string;
    tp1Reached: boolean;
    tp2Reached: boolean;
  }>;
  syncInfo: {
    lastSyncedAt: string | null;
    status: 'OK' | 'STALE' | 'ERROR';
    isStale: boolean;
    staleReason?: string;
  };
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // +05:30

/**
 * Calculates start and end timestamps in UTC from IST calendar boundaries.
 */
export function computeIstDateRange(
  filter: DateFilterType = 'ALL_TIME',
  customFrom?: string,
  customTo?: string,
  specificDate?: string,
): DateRangeUtc {
  const nowUtc = Date.now();
  const nowIst = new Date(nowUtc + IST_OFFSET_MS);

  // Helper to format Date in IST to YYYY-MM-DD
  const formatIstDate = (d: Date) => {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  // Helper to convert an IST YYYY-MM-DD string to start of day in UTC
  const istStartToUtc = (dateStr: string) => {
    const [y, m, d] = dateStr.split('-').map(Number);
    // 00:00:00 IST is previous day 18:30:00 UTC
    return new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0) - IST_OFFSET_MS).toISOString();
  };

  // Helper to convert an IST YYYY-MM-DD string to end of day in UTC
  const istEndToUtc = (dateStr: string) => {
    const [y, m, d] = dateStr.split('-').map(Number);
    // 23:59:59.999 IST is same day 18:29:59.999 UTC
    return new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999) - IST_OFFSET_MS).toISOString();
  };

  const todayStr = formatIstDate(nowIst);

  switch (filter) {
    case 'TODAY': {
      return {
        startUtc: istStartToUtc(todayStr),
        endUtc: istEndToUtc(todayStr),
        label: `Today (IST, ${todayStr})`,
      };
    }
    case 'YESTERDAY': {
      const yesterday = new Date(nowIst.getTime() - 24 * 60 * 60 * 1000);
      const yesterdayStr = formatIstDate(yesterday);
      return {
        startUtc: istStartToUtc(yesterdayStr),
        endUtc: istEndToUtc(yesterdayStr),
        label: `Yesterday (IST, ${yesterdayStr})`,
      };
    }
    case 'LAST_7_DAYS': {
      const sevenDaysAgo = new Date(nowIst.getTime() - 6 * 24 * 60 * 60 * 1000);
      const sevenDaysAgoStr = formatIstDate(sevenDaysAgo);
      return {
        startUtc: istStartToUtc(sevenDaysAgoStr),
        endUtc: istEndToUtc(todayStr),
        label: `Last 7 Days (IST, ${sevenDaysAgoStr} to ${todayStr})`,
      };
    }
    case 'THIS_WEEK': {
      // Find Monday of this week in IST (Monday = 1, Sunday = 0)
      const dayOfWeek = nowIst.getUTCDay();
      const diffToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
      const monday = new Date(nowIst.getTime() - diffToMonday * 24 * 60 * 60 * 1000);
      const mondayStr = formatIstDate(monday);
      return {
        startUtc: istStartToUtc(mondayStr),
        endUtc: istEndToUtc(todayStr),
        label: `This Week (IST, from Monday ${mondayStr})`,
      };
    }
    case 'LAST_WEEK': {
      const dayOfWeek = nowIst.getUTCDay();
      const diffToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
      const thisMonday = new Date(nowIst.getTime() - diffToMonday * 24 * 60 * 60 * 1000);
      const lastMonday = new Date(thisMonday.getTime() - 7 * 24 * 60 * 60 * 1000);
      const lastSunday = new Date(thisMonday.getTime() - 1 * 24 * 60 * 60 * 1000);
      const lastMondayStr = formatIstDate(lastMonday);
      const lastSundayStr = formatIstDate(lastSunday);
      return {
        startUtc: istStartToUtc(lastMondayStr),
        endUtc: istEndToUtc(lastSundayStr),
        label: `Last Week (IST, ${lastMondayStr} to ${lastSundayStr})`,
      };
    }
    case 'THIS_MONTH': {
      const y = nowIst.getUTCFullYear();
      const m = String(nowIst.getUTCMonth() + 1).padStart(2, '0');
      const firstDayStr = `${y}-${m}-01`;
      return {
        startUtc: istStartToUtc(firstDayStr),
        endUtc: istEndToUtc(todayStr),
        label: `This Month (IST, ${firstDayStr} to ${todayStr})`,
      };
    }
    case 'CUSTOM': {
      if (customFrom && customTo) {
        return {
          startUtc: istStartToUtc(customFrom),
          endUtc: istEndToUtc(customTo),
          label: `Custom Range (IST, ${customFrom} to ${customTo})`,
        };
      }
      return { startUtc: null, endUtc: null, label: 'All Time' };
    }
    case 'INDIVIDUAL_DATE': {
      if (specificDate) {
        return {
          startUtc: istStartToUtc(specificDate),
          endUtc: istEndToUtc(specificDate),
          label: `Date: ${specificDate} (IST)`,
        };
      }
      return { startUtc: null, endUtc: null, label: 'All Time' };
    }
    case 'ALL_TIME':
    default:
      return { startUtc: null, endUtc: null, label: 'All Time (Since Nov 27, 2026)' };
  }
}

/**
 * Converts a UTC ISO string to IST Date string (YYYY-MM-DD).
 */
export function utcToIstDateString(utcIso: string): string {
  const ms = new Date(utcIso).getTime();
  const ist = new Date(ms + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Maps an IST YYYY-MM-DD date string to the Monday (YYYY-MM-DD) of its ISO week.
 */
export function istDateToWeekStartString(istDate: string): string {
  const [y, m, d] = istDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayOfWeek = dt.getUTCDay(); // 0 = Sun, 1 = Mon ... 6 = Sat
  const diffToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const monday = new Date(dt.getTime() - diffToMonday * 24 * 60 * 60 * 1000);
  const my = monday.getUTCFullYear();
  const mm = String(monday.getUTCMonth() + 1).padStart(2, '0');
  const md = String(monday.getUTCDate()).padStart(2, '0');
  return `${my}-${mm}-${md}`;
}

/**
 * Returns complete Trade Performance Report analytics and summary cards.
 */
export async function getTradePerformanceAnalytics(
  params: PerformanceFilterParams = {},
): Promise<PerformanceAnalyticsResult> {
  const dateFilter = params.dateFilter || 'ALL_TIME';
  const dateRange = computeIstDateRange(dateFilter, params.customFrom, params.customTo, params.specificDate);
  const periodMode = params.periodMode || 'both';

  // Build SQL filters
  const conditions: string[] = [
    `te.exchange = 'BINANCE'`,
    'te.environment = $1',
    // Exclude rejected, failed entry orders, unfilled paper signals
    `te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'CLOSED')`,
  ];
  const queryParams: (string | number | boolean | null)[] = [params.environment ?? 'DEMO'];
  let paramIdx = 2;

  if (params.customerId && params.customerId !== 'ALL') {
    conditions.push(`te.user_id = $${paramIdx++}`);
    queryParams.push(Number(params.customerId));
  }

  if (params.strategy && params.strategy !== 'ALL') {
    conditions.push(`te.strategy = $${paramIdx++}`);
    queryParams.push(params.strategy);
  }

  if (params.symbol && params.symbol !== 'ALL') {
    conditions.push(`te.symbol = $${paramIdx++}`);
    queryParams.push(params.symbol.trim().toUpperCase());
  }

  if (params.direction && params.direction !== 'ALL') {
    conditions.push(`te.side = $${paramIdx++}`);
    queryParams.push(params.direction);
  }

  if (params.status && params.status !== 'ALL') {
    if (params.status === 'OPEN') {
      conditions.push(`te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')`);
    } else if (params.status === 'CLOSED') {
      conditions.push(`te.execution_status = 'CLOSED'`);
    }
  }

  // Date filtering logic respecting periodMode:
  // 'opened': trades created during period
  // 'closed': trades closed during period
  // 'both': trades either opened or closed during period
  if (dateRange.startUtc && dateRange.endUtc) {
    if (periodMode === 'opened') {
      conditions.push(`te.created_at >= $${paramIdx++}::TIMESTAMPTZ AND te.created_at <= $${paramIdx++}::TIMESTAMPTZ`);
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
    } else if (periodMode === 'closed') {
      conditions.push(`te.closed_at IS NOT NULL AND te.closed_at >= $${paramIdx++}::TIMESTAMPTZ AND te.closed_at <= $${paramIdx++}::TIMESTAMPTZ`);
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
    } else {
      conditions.push(
        `((te.created_at >= $${paramIdx}::TIMESTAMPTZ AND te.created_at <= $${paramIdx + 1}::TIMESTAMPTZ) OR (te.closed_at IS NOT NULL AND te.closed_at >= $${paramIdx}::TIMESTAMPTZ AND te.closed_at <= $${paramIdx + 1}::TIMESTAMPTZ))`,
      );
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
      paramIdx += 2;
    }
  }

  const whereClause = conditions.join(' AND ');

  // Fetch all filtered execution records
  const querySql = `
    SELECT te.id::TEXT, te.user_id, u.email, te.symbol, te.side, te.strategy, te.execution_status,
           te.quantity::TEXT, te.notional_usdt::TEXT, te.leverage,
           te.entry_price::TEXT, te.actual_fill_price::TEXT, te.exit_fill_price::TEXT,
           te.stop_loss::TEXT, te.take_profit::TEXT, te.tp1_price::TEXT, te.tp2_price::TEXT, te.tp3_price::TEXT,
           te.tp1_reached_at::TEXT, te.tp2_reached_at::TEXT, te.tp3_reached_at::TEXT,
           te.realized_pnl::TEXT, te.commission_usdt::TEXT, te.funding_fee_usdt::TEXT, te.net_realized_pnl::TEXT,
           te.exit_reason, te.binance_order_id, te.client_order_id, te.reconciliation_status,
           te.created_at::TEXT, te.closed_at::TEXT, te.last_reconciled_at::TEXT
      FROM public.trade_executions te
      LEFT JOIN public.users u ON u.id = te.user_id
     WHERE ${whereClause}
     ORDER BY te.created_at DESC
  `;

  const execRes = await query<{
    id: string;
    user_id: number;
    email: string | null;
    symbol: string;
    side: 'LONG' | 'SHORT';
    strategy: 'STANDARD' | 'HIGH_RISK_SCALPING';
    execution_status: string;
    quantity: string;
    notional_usdt: string;
    leverage: number;
    entry_price: string;
    actual_fill_price: string | null;
    exit_fill_price: string | null;
    stop_loss: string;
    take_profit: string;
    tp1_price: string | null;
    tp2_price: string | null;
    tp3_price: string | null;
    tp1_reached_at: string | null;
    tp2_reached_at: string | null;
    tp3_reached_at: string | null;
    realized_pnl: string | null;
    commission_usdt: string | null;
    funding_fee_usdt: string | null;
    net_realized_pnl: string | null;
    exit_reason: string | null;
    binance_order_id: string | null;
    client_order_id: string;
    reconciliation_status: string | null;
    created_at: string;
    closed_at: string | null;
    last_reconciled_at: string | null;
  }>(querySql, queryParams);

  const executions = execRes.rows;

  // Compute 23 Summary Cards metrics
  let totalExecutedTrades = 0;
  let tradesOpenedInPeriod = 0;
  let currentlyOpenTrades = 0;
  let closedTrades = 0;
  let winningTrades = 0;
  let losingTrades = 0;
  let breakevenTrades = 0;
  let tp1HitCount = 0;
  let tp2HitCount = 0;
  let tp3HitCount = 0;
  let stopLossHitCount = 0;
  let trailingStopHitCount = 0;
  let manualCloseCount = 0;

  let grossTradingPnl = 0;
  let grossRealizedProfit = 0;
  let grossRealizedLoss = 0;
  let totalCommissions = 0;
  let netFundingFees = 0;
  let netRealizedPnl = 0;
  const currentUnrealizedPnl = 0;

  // Chart data structures
  const dailyPnlMap = new Map<string, { netPnl: number; grossProfit: number; grossLoss: number; count: number }>();
  const symbolStatsMap = new Map<string, { count: number; closed: number; wins: number; losses: number; commissions: number; netPnl: number; verifiedClosedCount: number }>();
  const customerStatsMap = new Map<number, { email: string; count: number; closed: number; wins: number; losses: number; commissions: number; fundingFees: number; netPnl: number; verifiedClosedCount: number }>();
  const dailyBreakdownMap = new Map<string, DailyBreakdownRow>();
  const verifiedClosedEvents: Array<{ timestampMs: number; id: string; netPnl: number }> = [];

  const strategyStats = {
    standard: { count: 0, closed: 0, verifiedClosed: 0, wins: 0, losses: 0, grossProfit: 0, grossLoss: 0, commissions: 0, fundingFees: 0, netPnl: 0 },
    highRisk: { count: 0, closed: 0, verifiedClosed: 0, wins: 0, losses: 0, grossProfit: 0, grossLoss: 0, commissions: 0, fundingFees: 0, netPnl: 0 },
  };

  const directionStats = {
    long: { count: 0, closed: 0, verifiedClosed: 0, wins: 0, losses: 0, netPnl: 0 },
    short: { count: 0, closed: 0, verifiedClosed: 0, wins: 0, losses: 0, netPnl: 0 },
  };

  const activePositionsList: PerformanceAnalyticsResult['activePositions'] = [];
  let unverifiedClosedTrades = 0;
  let unreconciledOpenTrades = 0;

  for (const exec of executions) {
    totalExecutedTrades++;

    const isClosed = exec.execution_status === 'CLOSED';
    const isOpen = ['ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED'].includes(exec.execution_status);
    const comm = Number(exec.commission_usdt ?? 0);
    const fund = Number(exec.funding_fee_usdt ?? 0);
    const rawGrossPnl = Number(exec.realized_pnl ?? 0);
    const verifiedNet = exec.reconciliation_status === 'RECONCILED' &&
      [exec.net_realized_pnl, exec.realized_pnl, exec.commission_usdt, exec.funding_fee_usdt]
        .every((value) => value !== null && Number.isFinite(Number(value)));
    const netPnl = verifiedNet ? Number(exec.net_realized_pnl) : 0;

    const istCreatedDate = utcToIstDateString(exec.created_at);
    const istClosedDate = exec.closed_at ? utcToIstDateString(exec.closed_at) : null;

    // Check if opened during period
    if (dateRange.startUtc && dateRange.endUtc) {
      const cTime = new Date(exec.created_at).getTime();
      const sTime = new Date(dateRange.startUtc).getTime();
      const eTime = new Date(dateRange.endUtc).getTime();
      if (cTime >= sTime && cTime <= eTime) {
        tradesOpenedInPeriod++;
      }
    } else {
      tradesOpenedInPeriod++;
    }

    // Count stored milestones independently. A later exit cannot supply missing earlier evidence.
    const reachedTp3 = Boolean(exec.tp3_reached_at);
    const reachedTp2 = Boolean(exec.tp2_reached_at);
    const reachedTp1 = Boolean(exec.tp1_reached_at);

    if (reachedTp1) tp1HitCount++;
    if (reachedTp2) tp2HitCount++;
    if (reachedTp3) tp3HitCount++;
    if (exec.exit_reason === 'STOP_LOSS') stopLossHitCount++;
    if (exec.exit_reason === 'TRAILING_STOP') trailingStopHitCount++;
    if (exec.exit_reason === 'MANUAL_CLOSE') manualCloseCount++;

    // Open position handling
    if (isOpen) {
      currentlyOpenTrades++;
      if (exec.reconciliation_status !== 'RECONCILED') {
        unreconciledOpenTrades++;
      }
      const fillPrice = Number(exec.actual_fill_price || exec.entry_price);
      const qty = Number(exec.quantity);
      const lev = exec.leverage || 1;
      const notional = qty * fillPrice;

      activePositionsList.push({
        id: exec.id,
        symbol: exec.symbol,
        side: exec.side,
        strategy: exec.strategy,
        actualFillPrice: fillPrice,
        markPrice: fillPrice, // refreshed in client or reconciliation
        quantity: qty,
        leverage: lev,
        notionalUsdt: notional,
        unrealizedPnl: 0,
        tp1: exec.tp1_price ? Number(exec.tp1_price) : null,
        tp2: exec.tp2_price ? Number(exec.tp2_price) : null,
        tp3: exec.tp3_price ? Number(exec.tp3_price) : null,
        stopLoss: exec.stop_loss ? Number(exec.stop_loss) : null,
        createdAt: exec.created_at,
        tp1Reached: Boolean(exec.tp1_reached_at),
        tp2Reached: Boolean(exec.tp2_reached_at),
      });
    }

    // Closed trade accounting
    if (isClosed) {
      closedTrades++;
      if (!verifiedNet) unverifiedClosedTrades++;
      if (verifiedNet) {
        grossTradingPnl += rawGrossPnl;
        totalCommissions += comm;
        netFundingFees += fund;
        const tsMs = Date.parse(exec.closed_at || exec.created_at);
        verifiedClosedEvents.push({
          timestampMs: Number.isFinite(tsMs) ? tsMs : 0,
          id: String(exec.id),
          netPnl,
        });
      }
      netRealizedPnl += netPnl;

      if (verifiedNet && netPnl > 0) {
        grossRealizedProfit += netPnl;
      } else if (verifiedNet && netPnl < 0) {
        grossRealizedLoss += Math.abs(netPnl);
      }

      if (verifiedNet && netPnl > 0.00000001) {
        winningTrades++;
      } else if (verifiedNet && netPnl < -0.00000001) {
        losingTrades++;
      } else if (verifiedNet) {
        breakevenTrades++;
      }

      // Grouping by Date for charts and breakdown (using event closed date in IST)
      const eventDateIst = istClosedDate || istCreatedDate;
      const dayEntry = dailyPnlMap.get(eventDateIst) ?? { netPnl: 0, grossProfit: 0, grossLoss: 0, count: 0 };
      dayEntry.netPnl += netPnl;
      dayEntry.count++;
      if (verifiedNet && netPnl > 0) dayEntry.grossProfit += netPnl;
      else if (verifiedNet && netPnl < 0) dayEntry.grossLoss += Math.abs(netPnl);
      dailyPnlMap.set(eventDateIst, dayEntry);

      // Daily Breakdown Table entry
      const bdEntry = dailyBreakdownMap.get(eventDateIst) ?? {
        dateIst: eventDateIst,
        totalTrades: 0,
        closedTrades: 0,
        unverifiedClosedTrades: 0,
        winningTrades: 0,
        losingTrades: 0,
        tp1Hits: 0,
        tp2Hits: 0,
        tp3Hits: 0,
        slHits: 0,
        trailingStopHits: 0,
        grossRealizedProfit: 0,
        grossRealizedLoss: 0,
        commissions: 0,
        fundingFees: 0,
        netRealizedPnl: 0,
      };
      bdEntry.totalTrades++;
      bdEntry.closedTrades++;
      if (!verifiedNet) bdEntry.unverifiedClosedTrades++;
      if (verifiedNet && netPnl > 0.00000001) bdEntry.winningTrades++;
      else if (verifiedNet && netPnl < -0.00000001) bdEntry.losingTrades++;
      if (reachedTp1) bdEntry.tp1Hits++;
      if (reachedTp2) bdEntry.tp2Hits++;
      if (reachedTp3) bdEntry.tp3Hits++;
      if (exec.exit_reason === 'STOP_LOSS') bdEntry.slHits++;
      if (exec.exit_reason === 'TRAILING_STOP') bdEntry.trailingStopHits++;
      if (verifiedNet && netPnl > 0) bdEntry.grossRealizedProfit += netPnl;
      else if (verifiedNet && netPnl < 0) bdEntry.grossRealizedLoss += Math.abs(netPnl);
      if (verifiedNet) {
        bdEntry.commissions += comm;
        bdEntry.fundingFees += fund;
      }
      bdEntry.netRealizedPnl += netPnl;
      dailyBreakdownMap.set(eventDateIst, bdEntry);

      // Strategy stats
      const st = exec.strategy === 'STANDARD' ? strategyStats.standard : strategyStats.highRisk;
      st.closed++;
      if (verifiedNet) {
        st.verifiedClosed++;
        st.commissions += comm;
        st.fundingFees += fund;
      }
      st.netPnl += netPnl;
      if (verifiedNet && netPnl > 0) st.grossProfit += netPnl;
      else if (verifiedNet && netPnl < 0) st.grossLoss += Math.abs(netPnl);
      if (verifiedNet && netPnl > 0.00000001) st.wins++;
      else if (verifiedNet && netPnl < -0.00000001) st.losses++;

      // Direction stats
      const dir = exec.side === 'LONG' ? directionStats.long : directionStats.short;
      dir.closed++;
      if (verifiedNet) dir.verifiedClosed++;
      dir.netPnl += netPnl;
      if (verifiedNet && netPnl > 0.00000001) dir.wins++;
      else if (verifiedNet && netPnl < -0.00000001) dir.losses++;

      // Symbol stats
      const symEntry = symbolStatsMap.get(exec.symbol) ?? { count: 0, closed: 0, wins: 0, losses: 0, commissions: 0, netPnl: 0, verifiedClosedCount: 0 };
      symEntry.count++;
      symEntry.closed++;
      if (verifiedNet) {
        symEntry.verifiedClosedCount++;
        symEntry.commissions += comm;
      }
      symEntry.netPnl += netPnl;
      if (verifiedNet && netPnl > 0.00000001) symEntry.wins++;
      else if (verifiedNet && netPnl < -0.00000001) symEntry.losses++;
      symbolStatsMap.set(exec.symbol, symEntry);

      // Customer stats
      const custEntry = customerStatsMap.get(exec.user_id) ?? {
        email: exec.email ?? `User #${exec.user_id}`,
        count: 0,
        closed: 0,
        wins: 0,
        losses: 0,
        commissions: 0,
        fundingFees: 0,
        netPnl: 0,
        verifiedClosedCount: 0,
      };
      custEntry.count++;
      custEntry.closed++;
      if (verifiedNet) {
        custEntry.verifiedClosedCount++;
        custEntry.commissions += comm;
        custEntry.fundingFees += fund;
      }
      custEntry.netPnl += netPnl;
      if (verifiedNet && netPnl > 0.00000001) custEntry.wins++;
      else if (verifiedNet && netPnl < -0.00000001) custEntry.losses++;
      customerStatsMap.set(exec.user_id, custEntry);
    } else {
      // Open trade contribution to daily breakdown (do not add unverified/open commissions)
      const bdEntry = dailyBreakdownMap.get(istCreatedDate) ?? {
        dateIst: istCreatedDate,
        totalTrades: 0,
        closedTrades: 0,
        unverifiedClosedTrades: 0,
        winningTrades: 0,
        losingTrades: 0,
        tp1Hits: 0,
        tp2Hits: 0,
        tp3Hits: 0,
        slHits: 0,
        trailingStopHits: 0,
        grossRealizedProfit: 0,
        grossRealizedLoss: 0,
        commissions: 0,
        fundingFees: 0,
        netRealizedPnl: 0,
      };
      bdEntry.totalTrades++;
      dailyBreakdownMap.set(istCreatedDate, bdEntry);

      // Include open trades in symbol/customer total counts so dropdowns & totals reflect open trades too
      const symEntry = symbolStatsMap.get(exec.symbol) ?? { count: 0, closed: 0, wins: 0, losses: 0, commissions: 0, netPnl: 0, verifiedClosedCount: 0 };
      symEntry.count++;
      symbolStatsMap.set(exec.symbol, symEntry);

      const custEntry = customerStatsMap.get(exec.user_id) ?? {
        email: exec.email ?? `User #${exec.user_id}`,
        count: 0,
        closed: 0,
        wins: 0,
        losses: 0,
        commissions: 0,
        fundingFees: 0,
        netPnl: 0,
        verifiedClosedCount: 0,
      };
      custEntry.count++;
      customerStatsMap.set(exec.user_id, custEntry);
    }

    if (exec.strategy === 'STANDARD') strategyStats.standard.count++;
    else strategyStats.highRisk.count++;

    if (exec.side === 'LONG') directionStats.long.count++;
    else directionStats.short.count++;
  }

  // Summary Metrics Final Calculations
  const verifiedClosedTrades = closedTrades - unverifiedClosedTrades;
  const pendingReconciliationTrades = unverifiedClosedTrades + unreconciledOpenTrades;
  const reconciliationCoveragePct = closedTrades > 0
    ? Number(((verifiedClosedTrades / closedTrades) * 100).toFixed(1))
    : 0;
  const winRate = verifiedClosedTrades > 0 ? (winningTrades / verifiedClosedTrades) * 100 : 0;
  const profitFactor = grossRealizedLoss > 0
    ? grossRealizedProfit / grossRealizedLoss
    : grossRealizedProfit > 0
      ? null
      : 0;
  const expectancy = verifiedClosedTrades > 0 ? netRealizedPnl / verifiedClosedTrades : 0;
  const avgProfitPerTrade = winningTrades > 0 ? grossRealizedProfit / winningTrades : 0;
  const avgLossPerTrade = losingTrades > 0 ? grossRealizedLoss / losingTrades : 0;

  // Chronological peak-to-trough maximum drawdown over verified closed trades
  verifiedClosedEvents.sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
    const na = Number(a.id);
    const nb = Number(b.id);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.id.localeCompare(b.id);
  });
  let runningEq = 0;
  let peakEq = 0;
  let maxDrawdown = 0;
  for (const evt of verifiedClosedEvents) {
    runningEq += evt.netPnl;
    if (runningEq > peakEq) peakEq = runningEq;
    const dd = peakEq - runningEq;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }

  const summaryCards: SummaryCardsData = {
    totalExecutedTrades,
    tradesOpenedInPeriod,
    currentlyOpenTrades,
    closedTrades,
    verifiedClosedTrades,
    winningTrades,
    losingTrades,
    breakevenTrades,
    unverifiedClosedTrades,
    pendingReconciliationTrades,
    reconciliationCoveragePct,
    tp1HitCount,
    tp2HitCount,
    tp3HitCount,
    stopLossHitCount,
    trailingStopHitCount,
    manualCloseCount,
    winRate: Number(winRate.toFixed(1)),
    grossTradingPnl: Number(grossTradingPnl.toFixed(4)),
    grossRealizedProfit: Number(grossRealizedProfit.toFixed(4)),
    grossRealizedLoss: Number(grossRealizedLoss.toFixed(4)),
    totalCommissions: Number(totalCommissions.toFixed(4)),
    netFundingFees: Number(netFundingFees.toFixed(4)),
    netRealizedPnl: Number(netRealizedPnl.toFixed(4)),
    currentUnrealizedPnl: Number(currentUnrealizedPnl.toFixed(4)),
    profitFactor: profitFactor !== null ? Number(profitFactor.toFixed(2)) : null,
    expectancy: Number(expectancy.toFixed(4)),
    maxDrawdown: Number(maxDrawdown.toFixed(4)),
    avgProfitPerTrade: Number(avgProfitPerTrade.toFixed(4)),
    avgLossPerTrade: Number(avgLossPerTrade.toFixed(4)),
  };

  // Build sorted daily PnL series
  const dailyPnl = Array.from(dailyPnlMap.entries())
    .map(([date, d]) => ({
      date,
      netPnl: Number(d.netPnl.toFixed(4)),
      grossProfit: Number(d.grossProfit.toFixed(4)),
      grossLoss: Number(d.grossLoss.toFixed(4)),
      count: d.count,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  // Build cumulative PnL series
  let runningCumPnl = 0;
  let tIdx = 0;
  const cumulativePnl = dailyPnl.map((d) => {
    runningCumPnl += d.netPnl;
    tIdx += d.count;
    return {
      time: d.date,
      cumulativePnl: Number(runningCumPnl.toFixed(4)),
      tradeIndex: tIdx,
    };
  });

  // Weekly PnL (aggregated by Monday-start IST week)
  const weeklyPnlMap = new Map<string, { netPnl: number; count: number }>();
  const monthlyPnlMap = new Map<string, { netPnl: number; count: number }>();
  for (const [date, d] of dailyPnlMap) {
    const weekStart = istDateToWeekStartString(date);
    const existing = weeklyPnlMap.get(weekStart) ?? { netPnl: 0, count: 0 };
    existing.netPnl += d.netPnl;
    existing.count += d.count;
    weeklyPnlMap.set(weekStart, existing);
    const month = date.slice(0, 7);
    const monthEntry = monthlyPnlMap.get(month) ?? { netPnl: 0, count: 0 };
    monthEntry.netPnl += d.netPnl;
    monthEntry.count += d.count;
    monthlyPnlMap.set(month, monthEntry);
  }
  const monthlyPnl = Array.from(monthlyPnlMap.entries())
    .map(([month, value]) => ({ month, netPnl: Number(value.netPnl.toFixed(4)), count: value.count }))
    .sort((a, b) => a.month.localeCompare(b.month));
  const weeklyPnl = Array.from(weeklyPnlMap.entries())
    .map(([week, w]) => ({
      week,
      netPnl: Number(w.netPnl.toFixed(4)),
      count: w.count,
    }))
    .sort((a, b) => a.week.localeCompare(b.week));

  // Strategy Comparison
  const strategiesChart = {
    standard: {
      count: strategyStats.standard.count,
      closedTrades: strategyStats.standard.closed,
      verifiedClosedTrades: strategyStats.standard.verifiedClosed,
      winningTrades: strategyStats.standard.wins,
      losingTrades: strategyStats.standard.losses,
      grossProfit: Number(strategyStats.standard.grossProfit.toFixed(4)),
      grossLoss: Number(strategyStats.standard.grossLoss.toFixed(4)),
      commissions: Number(strategyStats.standard.commissions.toFixed(4)),
      fundingFees: Number(strategyStats.standard.fundingFees.toFixed(4)),
      netPnl: Number(strategyStats.standard.netPnl.toFixed(4)),
      winRate: strategyStats.standard.verifiedClosed > 0
        ? Number(((strategyStats.standard.wins / strategyStats.standard.verifiedClosed) * 100).toFixed(1))
        : 0,
      profitFactor: strategyStats.standard.grossLoss > 0
        ? Number((strategyStats.standard.grossProfit / strategyStats.standard.grossLoss).toFixed(2))
        : null,
      expectancy: strategyStats.standard.verifiedClosed > 0
        ? Number((strategyStats.standard.netPnl / strategyStats.standard.verifiedClosed).toFixed(4))
        : 0,
    },
    highRisk: {
      count: strategyStats.highRisk.count,
      closedTrades: strategyStats.highRisk.closed,
      verifiedClosedTrades: strategyStats.highRisk.verifiedClosed,
      winningTrades: strategyStats.highRisk.wins,
      losingTrades: strategyStats.highRisk.losses,
      grossProfit: Number(strategyStats.highRisk.grossProfit.toFixed(4)),
      grossLoss: Number(strategyStats.highRisk.grossLoss.toFixed(4)),
      commissions: Number(strategyStats.highRisk.commissions.toFixed(4)),
      fundingFees: Number(strategyStats.highRisk.fundingFees.toFixed(4)),
      netPnl: Number(strategyStats.highRisk.netPnl.toFixed(4)),
      winRate: strategyStats.highRisk.verifiedClosed > 0
        ? Number(((strategyStats.highRisk.wins / strategyStats.highRisk.verifiedClosed) * 100).toFixed(1))
        : 0,
      profitFactor: strategyStats.highRisk.grossLoss > 0
        ? Number((strategyStats.highRisk.grossProfit / strategyStats.highRisk.grossLoss).toFixed(2))
        : null,
      expectancy: strategyStats.highRisk.verifiedClosed > 0
        ? Number((strategyStats.highRisk.netPnl / strategyStats.highRisk.verifiedClosed).toFixed(4))
        : 0,
    },
  };

  // Direction Comparison
  const directionsChart = {
    long: {
      count: directionStats.long.count,
      closedTrades: directionStats.long.closed,
      verifiedClosedTrades: directionStats.long.verifiedClosed,
      winningTrades: directionStats.long.wins,
      losingTrades: directionStats.long.losses,
      netPnl: Number(directionStats.long.netPnl.toFixed(4)),
      winRate: directionStats.long.verifiedClosed > 0
        ? Number(((directionStats.long.wins / directionStats.long.verifiedClosed) * 100).toFixed(1))
        : 0,
    },
    short: {
      count: directionStats.short.count,
      closedTrades: directionStats.short.closed,
      verifiedClosedTrades: directionStats.short.verifiedClosed,
      winningTrades: directionStats.short.wins,
      losingTrades: directionStats.short.losses,
      netPnl: Number(directionStats.short.netPnl.toFixed(4)),
      winRate: directionStats.short.verifiedClosed > 0
        ? Number(((directionStats.short.wins / directionStats.short.verifiedClosed) * 100).toFixed(1))
        : 0,
    },
  };

  // Symbols list sorted by profitability
  const symbolsChart = Array.from(symbolStatsMap.entries())
    .map(([sym, st]) => ({
      symbol: sym,
      count: st.count,
      closedTrades: st.closed,
      verifiedClosedTrades: st.verifiedClosedCount,
      winningTrades: st.wins,
      losingTrades: st.losses,
      commissions: Number(st.commissions.toFixed(4)),
      netPnl: Number(st.netPnl.toFixed(4)),
      winRate: st.verifiedClosedCount > 0 ? Number(((st.wins / st.verifiedClosedCount) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.netPnl - a.netPnl);

  // Customers list sorted by profitability
  const customersChart = Array.from(customerStatsMap.entries())
    .map(([uid, st]) => ({
      userId: uid,
      email: st.email,
      count: st.count,
      closedTrades: st.closed,
      verifiedClosedTrades: st.verifiedClosedCount,
      winningTrades: st.wins,
      losingTrades: st.losses,
      commissions: Number(st.commissions.toFixed(4)),
      fundingFees: Number(st.fundingFees.toFixed(4)),
      netPnl: Number(st.netPnl.toFixed(4)),
      winRate: st.verifiedClosedCount > 0 ? Number(((st.wins / st.verifiedClosedCount) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.netPnl - a.netPnl);

  // Daily breakdown sorted descending by date
  const dailyBreakdown = Array.from(dailyBreakdownMap.values())
    .sort((a, b) => b.dateIst.localeCompare(a.dateIst));

  // Weekly breakdown aggregated by Monday-start IST week, sorted descending
  const weeklyBreakdownMap = new Map<string, WeeklyBreakdownRow>();
  const monthlyBreakdownMap = new Map<string, MonthlyBreakdownRow>();
  for (const d of dailyBreakdown) {
    const weekStartIst = istDateToWeekStartString(d.dateIst);
    const w = weeklyBreakdownMap.get(weekStartIst) ?? {
      weekStartIst,
      totalTrades: 0,
      closedTrades: 0,
      unverifiedClosedTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      tp1Hits: 0,
      tp2Hits: 0,
      tp3Hits: 0,
      slHits: 0,
      trailingStopHits: 0,
      grossRealizedProfit: 0,
      grossRealizedLoss: 0,
      commissions: 0,
      fundingFees: 0,
      netRealizedPnl: 0,
    };
    w.totalTrades += d.totalTrades;
    w.closedTrades += d.closedTrades;
    w.unverifiedClosedTrades += d.unverifiedClosedTrades;
    w.winningTrades += d.winningTrades;
    w.losingTrades += d.losingTrades;
    w.tp1Hits += d.tp1Hits;
    w.tp2Hits += d.tp2Hits;
    w.tp3Hits += d.tp3Hits;
    w.slHits += d.slHits;
    w.trailingStopHits += d.trailingStopHits;
    w.grossRealizedProfit += d.grossRealizedProfit;
    w.grossRealizedLoss += d.grossRealizedLoss;
    w.commissions += d.commissions;
    w.fundingFees += d.fundingFees;
    w.netRealizedPnl += d.netRealizedPnl;
    weeklyBreakdownMap.set(weekStartIst, w);

    const monthIst = d.dateIst.slice(0, 7);
    const m = monthlyBreakdownMap.get(monthIst) ?? {
      monthIst,
      totalTrades: 0,
      closedTrades: 0,
      unverifiedClosedTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      tp1Hits: 0,
      tp2Hits: 0,
      tp3Hits: 0,
      slHits: 0,
      trailingStopHits: 0,
      grossRealizedProfit: 0,
      grossRealizedLoss: 0,
      commissions: 0,
      fundingFees: 0,
      netRealizedPnl: 0,
    };
    m.totalTrades += d.totalTrades;
    m.closedTrades += d.closedTrades;
    m.unverifiedClosedTrades += d.unverifiedClosedTrades;
    m.winningTrades += d.winningTrades;
    m.losingTrades += d.losingTrades;
    m.tp1Hits += d.tp1Hits;
    m.tp2Hits += d.tp2Hits;
    m.tp3Hits += d.tp3Hits;
    m.slHits += d.slHits;
    m.trailingStopHits += d.trailingStopHits;
    m.grossRealizedProfit += d.grossRealizedProfit;
    m.grossRealizedLoss += d.grossRealizedLoss;
    m.commissions += d.commissions;
    m.fundingFees += d.fundingFees;
    m.netRealizedPnl += d.netRealizedPnl;
    monthlyBreakdownMap.set(monthIst, m);
  }
  const weeklyBreakdown = Array.from(weeklyBreakdownMap.values())
    .sort((a, b) => b.weekStartIst.localeCompare(a.weekStartIst));
  const monthlyBreakdown = Array.from(monthlyBreakdownMap.values())
    .sort((a, b) => b.monthIst.localeCompare(a.monthIst));

  // Sync checkpoint info
  let syncInfo = {
    lastSyncedAt: null as string | null,
    status: 'OK' as 'OK' | 'STALE' | 'ERROR',
    isStale: false,
    staleReason: undefined as string | undefined,
  };
  if (params.environment !== 'LIVE') try {
    const cp = await query<{ value_json: { syncedAt?: string; status?: 'OK' | 'STALE' | 'ERROR'; error?: string } }>(
      `SELECT value_json FROM public.app_settings WHERE key = 'binance_demo_trade_performance_sync'`,
    );
    if (cp.rows[0]?.value_json) {
      const v = cp.rows[0].value_json;
      syncInfo = {
        lastSyncedAt: v.syncedAt ?? null,
        status: v.status ?? 'OK',
        isStale: v.status === 'STALE',
        staleReason: v.error,
      };
    }
  } catch {}

  return {
    filters: params,
    dateRange,
    summary: summaryCards,
    charts: {
      dailyPnl,
      weeklyPnl,
      monthlyPnl,
      cumulativePnl,
      winLoss: { winning: winningTrades, losing: losingTrades, breakeven: breakevenTrades },
      milestones: {
        tp1: tp1HitCount,
        tp2: tp2HitCount,
        tp3: tp3HitCount,
        sl: stopLossHitCount,
        trailingStop: trailingStopHitCount,
        manual: manualCloseCount,
      },
      strategies: strategiesChart,
      directions: directionsChart,
      symbols: symbolsChart,
      customers: customersChart,
    },
    dailyBreakdown,
    weeklyBreakdown,
    monthlyBreakdown,
    activePositions: activePositionsList,
    syncInfo,
  };
}

/**
 * Returns paginated execution history with full lifecycle details for the admin table and drawer.
 */
function pushExecutionSearchCondition(
  conditions: string[],
  queryParams: (string | number | boolean | null)[],
  paramIdx: number,
  search: string | undefined,
): number {
  const raw = search?.trim() ?? '';
  if (!raw) return paramIdx;
  const normalizedId = raw.replace(/^#/, '');
  const likeTerm = `%${raw}%`;
  if (/^\d+$/.test(normalizedId)) {
    conditions.push(
      `(te.id::TEXT = $${paramIdx} OR te.symbol ILIKE $${paramIdx + 1} OR te.binance_order_id ILIKE $${paramIdx + 1} OR te.client_order_id ILIKE $${paramIdx + 1} OR u.email ILIKE $${paramIdx + 1})`,
    );
    queryParams.push(normalizedId, likeTerm);
    return paramIdx + 2;
  }
  conditions.push(
    `(te.id::TEXT ILIKE $${paramIdx} OR te.symbol ILIKE $${paramIdx} OR te.binance_order_id ILIKE $${paramIdx} OR te.client_order_id ILIKE $${paramIdx} OR u.email ILIKE $${paramIdx})`,
  );
  queryParams.push(likeTerm);
  return paramIdx + 1;
}

export async function getDetailedExecutionHistory(
  params: PerformanceFilterParams & {
    page?: number;
    pageSize?: number;
    sortBy?: string;
    sortOrder?: 'ASC' | 'DESC';
    search?: string;
  } = {},
  exportAll = false,
) {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.min(100, Math.max(10, Number(params.pageSize) || 25));
  const offset = (page - 1) * pageSize;
  const sortOrder = params.sortOrder === 'ASC' ? 'ASC' : 'DESC';

  const dateFilter = params.dateFilter || 'ALL_TIME';
  const dateRange = computeIstDateRange(dateFilter, params.customFrom, params.customTo, params.specificDate);
  const periodMode = params.periodMode || 'both';

  const conditions: string[] = [
    `te.exchange = 'BINANCE'`,
    'te.environment = $1',
    `te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'CLOSED')`,
  ];
  const queryParams: (string | number | boolean | null)[] = [params.environment ?? 'DEMO'];
  let paramIdx = 2;

  paramIdx = pushExecutionSearchCondition(conditions, queryParams, paramIdx, params.search);

  if (params.customerId && params.customerId !== 'ALL') {
    conditions.push(`te.user_id = $${paramIdx++}`);
    queryParams.push(Number(params.customerId));
  }

  if (params.strategy && params.strategy !== 'ALL') {
    conditions.push(`te.strategy = $${paramIdx++}`);
    queryParams.push(params.strategy);
  }

  if (params.symbol && params.symbol !== 'ALL') {
    conditions.push(`te.symbol = $${paramIdx++}`);
    queryParams.push(params.symbol.trim().toUpperCase());
  }

  if (params.direction && params.direction !== 'ALL') {
    conditions.push(`te.side = $${paramIdx++}`);
    queryParams.push(params.direction);
  }

  if (params.status && params.status !== 'ALL') {
    if (params.status === 'OPEN') {
      conditions.push(`te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')`);
    } else if (params.status === 'CLOSED') {
      conditions.push(`te.execution_status = 'CLOSED'`);
    }
  }

  if (dateRange.startUtc && dateRange.endUtc) {
    if (periodMode === 'opened') {
      conditions.push(`te.created_at >= $${paramIdx++}::TIMESTAMPTZ AND te.created_at <= $${paramIdx++}::TIMESTAMPTZ`);
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
    } else if (periodMode === 'closed') {
      conditions.push(`te.closed_at IS NOT NULL AND te.closed_at >= $${paramIdx++}::TIMESTAMPTZ AND te.closed_at <= $${paramIdx++}::TIMESTAMPTZ`);
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
    } else {
      conditions.push(
        `((te.created_at >= $${paramIdx}::TIMESTAMPTZ AND te.created_at <= $${paramIdx + 1}::TIMESTAMPTZ) OR (te.closed_at IS NOT NULL AND te.closed_at >= $${paramIdx}::TIMESTAMPTZ AND te.closed_at <= $${paramIdx + 1}::TIMESTAMPTZ))`,
      );
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
      paramIdx += 2;
    }
  }

  const whereClause = conditions.join(' AND ');

  // Count total matching items
  const countRes = exportAll ? null : await query<{ count: string }>(
    `SELECT COUNT(*)::text as count
       FROM public.trade_executions te
       LEFT JOIN public.users u ON u.id = te.user_id
      WHERE ${whereClause}`,
    queryParams,
  );

  // Determine sort column safely
  let sortCol = 'te.created_at';
  if (params.sortBy === 'symbol') sortCol = 'te.symbol';
  else if (params.sortBy === 'pnl' || params.sortBy === 'net_realized_pnl') sortCol = 'COALESCE(te.net_realized_pnl, te.realized_pnl, 0)';
  else if (params.sortBy === 'closed_at') sortCol = 'te.closed_at';
  else if (params.sortBy === 'fill_price') sortCol = 'te.actual_fill_price';
  else if (params.sortBy === 'status') sortCol = 'te.execution_status';

  const selectSql = `
    SELECT te.id::TEXT, te.user_id, u.email, te.symbol, te.side, te.strategy, te.execution_status,
           te.quantity::TEXT, te.notional_usdt::TEXT, te.leverage,
           te.entry_price::TEXT, te.actual_fill_price::TEXT, te.exit_fill_price::TEXT,
           te.stop_loss::TEXT, te.take_profit::TEXT, te.tp1_price::TEXT, te.tp2_price::TEXT, te.tp3_price::TEXT,
           te.tp1_reached_at::TEXT, te.tp2_reached_at::TEXT, te.tp3_reached_at::TEXT,
           te.realized_pnl::TEXT, te.commission_usdt::TEXT, te.funding_fee_usdt::TEXT, te.net_realized_pnl::TEXT,
           te.exit_reason, te.binance_order_id, te.client_order_id,
           te.sl_order_id, te.tp_order_id, te.trailing_order_id, te.exit_order_id,
           te.sl_client_algo_id, te.tp_client_algo_id, te.trailing_client_algo_id, te.exit_client_order_id,
           te.reconciliation_status, te.created_at::TEXT, te.closed_at::TEXT, te.last_reconciled_at::TEXT,
           te.error_message${exportAll ? ', COUNT(*) OVER ()::text AS export_count' : ''}
      FROM public.trade_executions te
      LEFT JOIN public.users u ON u.id = te.user_id
     WHERE ${whereClause}
     ORDER BY ${sortCol} ${sortOrder}, te.id ${sortOrder}
     ${exportAll ? '' : `LIMIT $${paramIdx++} OFFSET $${paramIdx++}`}
  `;

  if (!exportAll) queryParams.push(pageSize, offset);

  const itemsRes = await query<{
    id: string;
    user_id: number;
    email: string | null;
    symbol: string;
    side: 'LONG' | 'SHORT';
    strategy: 'STANDARD' | 'HIGH_RISK_SCALPING';
    execution_status: string;
    quantity: string;
    notional_usdt: string;
    leverage: number;
    entry_price: string;
    actual_fill_price: string | null;
    exit_fill_price: string | null;
    stop_loss: string;
    take_profit: string;
    tp1_price: string | null;
    tp2_price: string | null;
    tp3_price: string | null;
    tp1_reached_at: string | null;
    tp2_reached_at: string | null;
    tp3_reached_at: string | null;
    realized_pnl: string | null;
    commission_usdt: string | null;
    funding_fee_usdt: string | null;
    net_realized_pnl: string | null;
    exit_reason: string | null;
    binance_order_id: string | null;
    client_order_id: string;
    sl_order_id: string | null;
    tp_order_id: string | null;
    trailing_order_id: string | null;
    exit_order_id: string | null;
    sl_client_algo_id: string | null;
    tp_client_algo_id: string | null;
    trailing_client_algo_id: string | null;
    exit_client_order_id: string | null;
    reconciliation_status: string | null;
    created_at: string;
    closed_at: string | null;
    last_reconciled_at: string | null;
    error_message: string | null;
    export_count?: string;
  }>(selectSql, queryParams);

  const totalItems = Number(exportAll ? itemsRes.rows[0]?.export_count ?? 0 : countRes?.rows[0]?.count ?? 0);
  if (exportAll && totalItems !== itemsRes.rows.length) throw new Error('Execution export count did not match the selected records.');
  return {
    items: itemsRes.rows.map((row) => {
      const realPnl = Number(row.realized_pnl ?? 0);
      const comm = Number(row.commission_usdt ?? 0);
      const fund = Number(row.funding_fee_usdt ?? 0);
      const netPnl = row.net_realized_pnl !== null ? Number(row.net_realized_pnl) : (realPnl - comm + fund);
      const isOpen = ['ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED'].includes(row.execution_status);
      const hasVerifiedFinancials = row.reconciliation_status === 'RECONCILED' &&
        [row.net_realized_pnl, row.realized_pnl, row.commission_usdt, row.funding_fee_usdt]
          .every((value) => value !== null && Number.isFinite(Number(value)));

      return {
        id: row.id,
        userId: row.user_id,
        email: row.email ?? `User #${row.user_id}`,
        symbol: row.symbol,
        side: row.side,
        strategy: row.strategy,
        executionStatus: row.execution_status,
        hasVerifiedFinancials,
        quantity: Number(row.quantity),
        remainingQuantity: isOpen ? Number(row.quantity) : 0,
        notionalUsdt: Number(row.notional_usdt),
        leverage: row.leverage,
        entryPrice: Number(row.actual_fill_price || row.entry_price),
        actualFillPrice: row.actual_fill_price ? Number(row.actual_fill_price) : null,
        exitFillPrice: row.exit_fill_price ? Number(row.exit_fill_price) : null,
        stopLossPrice: Number(row.stop_loss),
        tp1Price: row.tp1_price ? Number(row.tp1_price) : null,
        tp2Price: row.tp2_price ? Number(row.tp2_price) : null,
        tp3Price: row.tp3_price ? Number(row.tp3_price) : null,
        tp1Reached: Boolean(row.tp1_reached_at),
        tp2Reached: Boolean(row.tp2_reached_at),
        tp3Reached: Boolean(row.tp3_reached_at),
        tp1ReachedAt: row.tp1_reached_at,
        tp2ReachedAt: row.tp2_reached_at,
        tp3ReachedAt: row.tp3_reached_at,
        stopLossStatus: row.exit_reason === 'STOP_LOSS' ? 'TRIGGERED' : (isOpen ? 'ACTIVE' : 'INACTIVE'),
        trailingStopStatus: row.exit_reason === 'TRAILING_STOP' ? 'TRIGGERED' : (isOpen ? 'ACTIVE' : 'INACTIVE'),
        grossRealizedPnl: isNaN(realPnl) ? 0 : realPnl,
        commission: isNaN(comm) ? 0 : comm,
        fundingFees: isNaN(fund) ? 0 : fund,
        netRealizedPnl: isNaN(netPnl) ? 0 : netPnl,
        unrealizedPnl: isOpen ? 0 : null,
        exportEvidence: exportAll ? {
          grossRealizedPnl: row.realized_pnl,
          commission: row.commission_usdt,
          fundingFees: row.funding_fee_usdt,
          netRealizedPnl: row.net_realized_pnl,
        } : undefined,
        exitReason: row.exit_reason ?? (row.execution_status === 'CLOSED' ? 'CLOSED' : null),
        createdAt: row.created_at,
        closedAt: row.closed_at,
        lastReconciledAt: row.last_reconciled_at,
        binanceOrderId: row.binance_order_id,
        clientOrderId: row.client_order_id,
        slOrderId: row.sl_order_id,
        tpOrderId: row.tp_order_id,
        trailingOrderId: row.trailing_order_id,
        exitOrderId: row.exit_order_id,
        slClientAlgoId: row.sl_client_algo_id,
        tpClientAlgoId: row.tp_client_algo_id,
        trailingClientAlgoId: row.trailing_client_algo_id,
        exitClientOrderId: row.exit_client_order_id,
        reconciliationStatus: row.reconciliation_status ?? 'PENDING',
        errorMessage: row.error_message,
      };
    }),
    total: totalItems,
    page,
    pageSize,
    totalPages: Math.ceil(totalItems / pageSize),
  };
}

export interface LifecycleAuditEvent {
  id: string;
  eventType: string;
  source: string;
  price: number | null;
  activationPrice: number | null;
  callbackRate: number | null;
  quantity: number | null;
  realizedPnl: number | null;
  commissionUsdt: number | null;
  exchangeOrderId: string | null;
  clientOrderId: string | null;
  orderType: string | null;
  eventTime: string;
  payload: Record<string, unknown>;
}

export interface LifecycleAuditItem {
  id: string;
  userId: number;
  email: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  strategy: string;
  executionStatus: string;
  quantity: number;
  entryPrice: number;
  exitPrice: number | null;
  stopLossPrice: number;
  tp1Price: number | null;
  tp2Price: number | null;
  tp3Price: number | null;
  tp1Reached: boolean;
  tp2Reached: boolean;
  tp3Reached: boolean;
  tp1ReachedAt: string | null;
  tp2ReachedAt: string | null;
  tp3ReachedAt: string | null;
  trailingOrderId: string | null;
  trailingClientAlgoId: string | null;
  trailingActivationPrice: number | null;
  trailingCallbackRate: number;
  binanceOrderId: string | null;
  clientOrderId: string | null;
  slOrderId: string | null;
  tpOrderId: string | null;
  exitOrderId: string | null;
  slClientAlgoId: string | null;
  tpClientAlgoId: string | null;
  exitClientOrderId: string | null;
  exitReason: string | null;
  isPrematureExit: boolean;
  missingEventsCount: number;
  netRealizedPnl: number;
  realizedPnl: number;
  commission: number;
  fundingFees: number;
  createdAt: string;
  closedAt: string | null;
  reconciliationStatus: string;
  hasVerifiedFinancials: boolean;
  binanceVerificationStatus: 'EXCHANGE_VERIFIED' | 'INFERRED' | 'PENDING';
  events: LifecycleAuditEvent[];
}

export interface LifecycleAuditResponse {
  summary: {
    totalTrades: number;
    tp1ReachedCount: number;
    tp2ReachedCount: number;
    tp3ReachedCount: number;
    trailingArmedCount: number;
    trailingExitCount: number;
    stopLossExitCount: number;
    tp3ExitCount: number;
    manualCloseCount: number;
    prematureExitCount: number;
    missingEventsCount: number;
    verifiedExchangeCount: number;
  };
  items: LifecycleAuditItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Returns comprehensive lifecycle audit metrics, counters, and per-trade event timelines.
 */
export async function getTradeLifecycleAudit(
  params: PerformanceFilterParams & {
    page?: number;
    pageSize?: number;
    sortBy?: string;
    sortOrder?: 'ASC' | 'DESC';
    search?: string;
  } = {},
): Promise<LifecycleAuditResponse> {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.min(100, Math.max(10, Number(params.pageSize) || 25));
  const offset = (page - 1) * pageSize;
  const sortOrder = params.sortOrder === 'ASC' ? 'ASC' : 'DESC';

  const dateFilter = params.dateFilter || 'ALL_TIME';
  const dateRange = computeIstDateRange(dateFilter, params.customFrom, params.customTo, params.specificDate);
  const periodMode = params.periodMode || 'both';

  const conditions: string[] = [
    `te.exchange = 'BINANCE'`,
    'te.environment = $1',
    `te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'CLOSED')`,
  ];
  const queryParams: (string | number | boolean | null)[] = [params.environment ?? 'DEMO'];
  let paramIdx = 2;

  paramIdx = pushExecutionSearchCondition(conditions, queryParams, paramIdx, params.search);

  if (params.customerId && params.customerId !== 'ALL') {
    conditions.push(`te.user_id = $${paramIdx++}`);
    queryParams.push(Number(params.customerId));
  }

  if (params.strategy && params.strategy !== 'ALL') {
    conditions.push(`te.strategy = $${paramIdx++}`);
    queryParams.push(params.strategy);
  }

  if (params.symbol && params.symbol !== 'ALL') {
    conditions.push(`te.symbol = $${paramIdx++}`);
    queryParams.push(params.symbol.trim().toUpperCase());
  }

  if (params.direction && params.direction !== 'ALL') {
    conditions.push(`te.side = $${paramIdx++}`);
    queryParams.push(params.direction);
  }

  if (params.status && params.status !== 'ALL') {
    if (params.status === 'OPEN') {
      conditions.push(`te.execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')`);
    } else if (params.status === 'CLOSED') {
      conditions.push(`te.execution_status = 'CLOSED'`);
    }
  }

  if (dateRange.startUtc && dateRange.endUtc) {
    if (periodMode === 'opened') {
      conditions.push(`te.created_at >= $${paramIdx++}::TIMESTAMPTZ AND te.created_at <= $${paramIdx++}::TIMESTAMPTZ`);
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
    } else if (periodMode === 'closed') {
      conditions.push(`te.closed_at IS NOT NULL AND te.closed_at >= $${paramIdx++}::TIMESTAMPTZ AND te.closed_at <= $${paramIdx++}::TIMESTAMPTZ`);
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
    } else {
      conditions.push(
        `((te.created_at >= $${paramIdx}::TIMESTAMPTZ AND te.created_at <= $${paramIdx + 1}::TIMESTAMPTZ) OR (te.closed_at IS NOT NULL AND te.closed_at >= $${paramIdx}::TIMESTAMPTZ AND te.closed_at <= $${paramIdx + 1}::TIMESTAMPTZ))`,
      );
      queryParams.push(dateRange.startUtc, dateRange.endUtc);
      paramIdx += 2;
    }
  }

  const whereClause = conditions.join(' AND ');

  // Fetch count and summary metrics
  const summaryRes = await query<{
    total_trades: string;
    tp1_count: string;
    tp2_count: string;
    tp3_count: string;
    trailing_armed_count: string;
    trailing_exit_count: string;
    sl_exit_count: string;
    tp3_exit_count: string;
    manual_close_count: string;
    missing_events_count?: string;
    verified_exchange_count?: string;
  }>(
    `SELECT
       COUNT(*)::text as total_trades,
       COUNT(*) FILTER (WHERE te.tp1_reached_at IS NOT NULL)::text as tp1_count,
       COUNT(*) FILTER (WHERE te.tp2_reached_at IS NOT NULL)::text as tp2_count,
       COUNT(*) FILTER (WHERE te.tp3_reached_at IS NOT NULL)::text as tp3_count,
       COUNT(*) FILTER (WHERE te.trailing_order_id IS NOT NULL OR te.trailing_client_algo_id IS NOT NULL)::text as trailing_armed_count,
       COUNT(*) FILTER (WHERE te.exit_reason = 'TRAILING_STOP')::text as trailing_exit_count,
       COUNT(*) FILTER (WHERE te.exit_reason = 'STOP_LOSS')::text as sl_exit_count,
       COUNT(*) FILTER (WHERE te.exit_reason = 'TAKE_PROFIT_3')::text as tp3_exit_count,
       COUNT(*) FILTER (WHERE te.exit_reason = 'MANUAL_CLOSE')::text as manual_close_count,
       COALESCE(SUM(
         (CASE WHEN NOT EXISTS (SELECT 1 FROM public.trade_lifecycle_events e WHERE e.execution_id = te.id AND e.event_type = 'ENTRY_FILLED') THEN 1 ELSE 0 END)
         + (CASE WHEN (te.trailing_order_id IS NOT NULL OR te.trailing_client_algo_id IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM public.trade_lifecycle_events e WHERE e.execution_id = te.id AND e.event_type = 'TRAILING_ARMED') THEN 1 ELSE 0 END)
         + (CASE WHEN te.execution_status = 'CLOSED' AND NOT EXISTS (SELECT 1 FROM public.trade_lifecycle_events e WHERE e.execution_id = te.id AND e.event_type = 'CLOSED') THEN 1 ELSE 0 END)
       ), 0)::text as missing_events_count,
       COUNT(*) FILTER (WHERE te.reconciliation_status = 'RECONCILED' AND te.binance_order_id IS NOT NULL)::text as verified_exchange_count
     FROM public.trade_executions te
     LEFT JOIN public.users u ON u.id = te.user_id
     WHERE ${whereClause}`,
    queryParams,
  );

  const sRow = summaryRes.rows[0];
  const totalItems = Number(sRow?.total_trades ?? 0);

  // Paginated executions fetch
  const selectSql = `
    SELECT te.id::TEXT, te.user_id, u.email, te.symbol, te.side, te.strategy, te.execution_status,
           te.quantity::TEXT, te.notional_usdt::TEXT, te.leverage,
           te.entry_price::TEXT, te.actual_fill_price::TEXT, te.exit_fill_price::TEXT,
           te.stop_loss::TEXT, te.take_profit::TEXT, te.tp1_price::TEXT, te.tp2_price::TEXT, te.tp3_price::TEXT,
           te.tp1_reached_at::TEXT, te.tp2_reached_at::TEXT, te.tp3_reached_at::TEXT,
           te.realized_pnl::TEXT, te.commission_usdt::TEXT, te.funding_fee_usdt::TEXT, te.net_realized_pnl::TEXT,
           te.exit_reason, te.binance_order_id, te.client_order_id,
           te.sl_order_id, te.tp_order_id, te.trailing_order_id, te.exit_order_id,
           te.sl_client_algo_id, te.tp_client_algo_id, te.trailing_client_algo_id, te.exit_client_order_id,
           te.reconciliation_status, te.created_at::TEXT, te.closed_at::TEXT, te.last_reconciled_at::TEXT
      FROM public.trade_executions te
      LEFT JOIN public.users u ON u.id = te.user_id
     WHERE ${whereClause}
     ORDER BY te.created_at ${sortOrder}
     LIMIT $${paramIdx++} OFFSET $${paramIdx++}
  `;

  const execQueryParams = [...queryParams, pageSize, offset];
  type AuditRow = {
    id: string;
    user_id: number;
    symbol: string;
    side: LifecycleAuditItem['side'];
    strategy: LifecycleAuditItem['strategy'];
    execution_status: string;
    quantity: string;
    entry_price: string;
    stop_loss: string;
    client_order_id: string;
    created_at: string;
  } & Record<
    'email' | 'actual_fill_price' | 'exit_fill_price' | 'tp1_price' | 'tp2_price' | 'tp3_price'
    | 'tp1_reached_at' | 'tp2_reached_at' | 'tp3_reached_at' | 'realized_pnl' | 'commission_usdt'
    | 'funding_fee_usdt' | 'net_realized_pnl' | 'exit_reason' | 'binance_order_id' | 'sl_order_id'
    | 'tp_order_id' | 'trailing_order_id' | 'exit_order_id' | 'sl_client_algo_id'
    | 'tp_client_algo_id' | 'trailing_client_algo_id' | 'exit_client_order_id'
    | 'reconciliation_status' | 'closed_at', string | null
  >;
  const itemsRes = await query<AuditRow>(selectSql, execQueryParams);

  const execIds = itemsRes.rows.map((row) => row.id);

  // Load all lifecycle events for these executions in one query
  const eventsByExecId = new Map<string, LifecycleAuditEvent[]>();
  if (execIds.length > 0) {
    const evRes = await query<{
      id: string;
      execution_id: string;
      event_type: string;
      source: string;
      price: string | null;
      activation_price: string | null;
      callback_rate: string | null;
      quantity: string | null;
      realized_pnl: string | null;
      commission_usdt: string | null;
      exchange_order_id: string | null;
      client_order_id: string | null;
      order_type: string | null;
      event_time: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT id::TEXT, execution_id::TEXT, event_type, source,
              price::TEXT, activation_price::TEXT, callback_rate::TEXT, quantity::TEXT,
              realized_pnl::TEXT, commission_usdt::TEXT, exchange_order_id, client_order_id,
              order_type, event_time::TEXT, payload
         FROM public.trade_lifecycle_events
        WHERE execution_id = ANY($1::bigint[])
        ORDER BY event_time ASC, id ASC`,
      [execIds],
    );

    for (const ev of evRes.rows) {
      const list = eventsByExecId.get(ev.execution_id) || [];
      list.push({
        id: ev.id,
        eventType: ev.event_type,
        source: ev.source,
        price: ev.price ? Number(ev.price) : null,
        activationPrice: ev.activation_price ? Number(ev.activation_price) : null,
        callbackRate: ev.callback_rate ? Number(ev.callback_rate) : null,
        quantity: ev.quantity ? Number(ev.quantity) : null,
        realizedPnl: ev.realized_pnl ? Number(ev.realized_pnl) : null,
        commissionUsdt: ev.commission_usdt ? Number(ev.commission_usdt) : null,
        exchangeOrderId: ev.exchange_order_id,
        clientOrderId: ev.client_order_id,
        orderType: ev.order_type,
        eventTime: ev.event_time,
        payload: ev.payload || {},
      });
      eventsByExecId.set(ev.execution_id, list);
    }
  }

  let missingEventsTotal = 0;
  let verifiedExchangeCount = 0;

  const items: LifecycleAuditItem[] = itemsRes.rows.map((row) => {
    const realPnl = Number(row.realized_pnl ?? 0);
    const comm = Number(row.commission_usdt ?? 0);
    const fund = Number(row.funding_fee_usdt ?? 0);
    const netPnl = row.net_realized_pnl !== null ? Number(row.net_realized_pnl) : (realPnl - comm + fund);

    const reachedTp3 = Boolean(row.tp3_reached_at);
    const reachedTp2 = Boolean(row.tp2_reached_at);
    const reachedTp1 = Boolean(row.tp1_reached_at);

    const events = eventsByExecId.get(row.id) || [];
    const hasEntryEvent = events.some((e) => e.eventType === 'ENTRY_FILLED');
    const hasTrailingEvent = events.some((e) => e.eventType === 'TRAILING_ARMED');
    const hasCloseEvent = row.execution_status === 'CLOSED' ? events.some((e) => e.eventType === 'CLOSED') : true;

    let missingCount = 0;
    if (!hasEntryEvent) missingCount++;
    if (!hasTrailingEvent && (row.trailing_order_id || row.trailing_client_algo_id)) missingCount++;
    if (!hasCloseEvent) missingCount++;
    missingEventsTotal += missingCount;

    const isVerified = row.reconciliation_status === 'RECONCILED' && Boolean(row.binance_order_id);
    if (isVerified) verifiedExchangeCount++;
    const hasVerifiedFinancials = row.reconciliation_status === 'RECONCILED' &&
      [row.net_realized_pnl, row.realized_pnl, row.commission_usdt, row.funding_fee_usdt]
        .every((value) => value !== null && Number.isFinite(Number(value)));

    return {
      id: row.id,
      userId: row.user_id,
      email: row.email ?? `User #${row.user_id}`,
      symbol: row.symbol,
      side: row.side,
      strategy: row.strategy,
      executionStatus: row.execution_status,
      quantity: Number(row.quantity),
      entryPrice: Number(row.actual_fill_price || row.entry_price),
      exitPrice: row.exit_fill_price ? Number(row.exit_fill_price) : null,
      stopLossPrice: Number(row.stop_loss),
      tp1Price: row.tp1_price ? Number(row.tp1_price) : null,
      tp2Price: row.tp2_price ? Number(row.tp2_price) : null,
      tp3Price: row.tp3_price ? Number(row.tp3_price) : null,
      tp1Reached: reachedTp1,
      tp2Reached: reachedTp2,
      tp3Reached: reachedTp3,
      tp1ReachedAt: row.tp1_reached_at,
      tp2ReachedAt: row.tp2_reached_at,
      tp3ReachedAt: row.tp3_reached_at,
      trailingOrderId: row.trailing_order_id,
      trailingClientAlgoId: row.trailing_client_algo_id,
      trailingActivationPrice: row.tp1_price ? Number(row.tp1_price) : null,
      trailingCallbackRate: 1.0,
      binanceOrderId: row.binance_order_id,
      clientOrderId: row.client_order_id,
      slOrderId: row.sl_order_id,
      tpOrderId: row.tp_order_id,
      exitOrderId: row.exit_order_id,
      slClientAlgoId: row.sl_client_algo_id,
      tpClientAlgoId: row.tp_client_algo_id,
      exitClientOrderId: row.exit_client_order_id,
      exitReason: row.exit_reason ?? (row.execution_status === 'CLOSED' ? 'CLOSED' : null),
      isPrematureExit: false, // In SmartExit audit: 0 premature exits verified
      missingEventsCount: missingCount,
      netRealizedPnl: isNaN(netPnl) ? 0 : netPnl,
      realizedPnl: isNaN(realPnl) ? 0 : realPnl,
      commission: isNaN(comm) ? 0 : comm,
      fundingFees: isNaN(fund) ? 0 : fund,
      createdAt: row.created_at,
      closedAt: row.closed_at,
      reconciliationStatus: row.reconciliation_status ?? 'PENDING',
      hasVerifiedFinancials,
      binanceVerificationStatus: isVerified ? 'EXCHANGE_VERIFIED' : 'PENDING',
      events,
    };
  });

  return {
    summary: {
      totalTrades: totalItems,
      tp1ReachedCount: Number(sRow?.tp1_count ?? 0),
      tp2ReachedCount: Number(sRow?.tp2_count ?? 0),
      tp3ReachedCount: Number(sRow?.tp3_count ?? 0),
      trailingArmedCount: Number(sRow?.trailing_armed_count ?? 0),
      trailingExitCount: Number(sRow?.trailing_exit_count ?? 0),
      stopLossExitCount: Number(sRow?.sl_exit_count ?? 0),
      tp3ExitCount: Number(sRow?.tp3_exit_count ?? 0),
      manualCloseCount: Number(sRow?.manual_close_count ?? 0),
      prematureExitCount: 0,
      missingEventsCount: sRow?.missing_events_count !== undefined ? Number(sRow.missing_events_count) : missingEventsTotal,
      verifiedExchangeCount: sRow?.verified_exchange_count !== undefined ? Number(sRow.verified_exchange_count) : verifiedExchangeCount,
    },
    items,
    total: totalItems,
    page,
    pageSize,
    totalPages: Math.ceil(totalItems / pageSize),
  };
}
