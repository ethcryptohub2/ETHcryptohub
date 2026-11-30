import { pool, query } from './db';
import type { PoolClient } from 'pg';
import type { TradingEnvironment } from './binance-futures';

export type LiveExecutionMode = 'CONFIRM' | 'AUTOMATIC';
export type LiveStrategy = 'STANDARD' | 'HIGH_RISK';

export function isLiveProtectionReconciliationEnabled(env = process.env) {
  return env.BINANCE_FUTURES_LIVE_TRADING_APPROVED === 'true' &&
    env.BINANCE_FUTURES_LIVE_TRADING_ENABLED === 'true' &&
    env.SMARTEXIT_LIVE_PROTECTION_RECONCILIATION_ENABLED === 'true';
}

export class LiveAccessError extends Error {
  constructor(readonly code: string, message: string, readonly status = 403) {
    super(message);
    this.name = 'LiveAccessError';
  }
}

export interface LiveTradingAccess {
  userId: number;
  eligible: boolean;
  manualEnabled: boolean;
  automaticEnabled: boolean;
  standardEnabled: boolean;
  highRiskEnabled: boolean;
  paused: boolean;
  consentedAt: string | null;
  expiresAt: string | null;
  maxRiskPercent: number;
  maxLeverage: number;
  maxPositionNotional: number;
  maxConcurrentPositions: number;
  dailyLossLimit: number;
  dailyTradeLimit: number;
  maxTotalExposure: number;
  minimumAvailableMargin: number;
  protectionFailureLocked: boolean;
}

export async function getLiveTradingAccess(userId: number): Promise<LiveTradingAccess | null> {
  const result = await query<{
    user_id: number; eligible: boolean; manual_enabled: boolean; automatic_enabled: boolean;
    standard_enabled: boolean; high_risk_enabled: boolean; paused: boolean;
    consented_at: string | null; expires_at: string | null; max_risk_percent: string;
    max_leverage: number; max_position_notional: string; max_concurrent_positions: number;
    daily_loss_limit: string; daily_trade_limit: number;
    max_total_exposure: string; minimum_available_margin: string; protection_failure_locked: boolean;
  }>(
    `SELECT user_id, eligible, manual_enabled, automatic_enabled, standard_enabled,
            high_risk_enabled, paused, consented_at, expires_at,
            max_risk_percent::TEXT, max_leverage, max_position_notional::TEXT,
            max_concurrent_positions, daily_loss_limit::TEXT, daily_trade_limit,
            max_total_exposure::TEXT, minimum_available_margin::TEXT, protection_failure_locked
       FROM public.user_live_trading_permissions WHERE user_id = $1`,
    [userId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    eligible: row.eligible,
    manualEnabled: row.manual_enabled,
    automaticEnabled: row.automatic_enabled,
    standardEnabled: row.standard_enabled,
    highRiskEnabled: row.high_risk_enabled,
    paused: row.paused,
    consentedAt: row.consented_at,
    expiresAt: row.expires_at,
    maxRiskPercent: Number(row.max_risk_percent),
    maxLeverage: row.max_leverage,
    maxPositionNotional: Number(row.max_position_notional),
    maxConcurrentPositions: row.max_concurrent_positions,
    dailyLossLimit: Number(row.daily_loss_limit),
    dailyTradeLimit: row.daily_trade_limit,
    maxTotalExposure: Number(row.max_total_exposure),
    minimumAvailableMargin: Number(row.minimum_available_margin),
    protectionFailureLocked: row.protection_failure_locked,
  };
}

export async function assertLiveAccess(
  userId: number,
  environment: TradingEnvironment,
  mode: LiveExecutionMode,
  strategy: LiveStrategy | null,
) {
  if (environment !== 'LIVE') return null;
  if (process.env.BINANCE_FUTURES_LIVE_TRADING_APPROVED !== 'true') {
    throw new LiveAccessError('GLOBAL_LIVE_GATE_CLOSED', 'Live execution has not received final operator approval.');
  }
  if (process.env.BINANCE_FUTURES_LIVE_TRADING_ENABLED !== 'true') {
    throw new LiveAccessError('LIVE_ADAPTER_DISABLED', 'The Binance Live execution adapter is disabled.');
  }
  if (process.env.SMARTEXIT_LIVE_KILL_SWITCH !== 'false') {
    throw new LiveAccessError('GLOBAL_KILL_SWITCH', 'New Live entries are paused by the global safety switch.', 423);
  }
  const access = await getLiveTradingAccess(userId);
  if (!access?.eligible) throw new LiveAccessError('LIVE_NOT_AUTHORIZED', 'This account is not authorized for Live Trading.');
  if (access.paused) throw new LiveAccessError('LIVE_PAUSED', 'New Live entries are paused for this account.', 423);
  if (access.expiresAt && !(Date.parse(access.expiresAt) > Date.now())) {
    throw new LiveAccessError('LIVE_ACCESS_EXPIRED', 'Live Trading access has expired.');
  }
  if (!access.consentedAt) throw new LiveAccessError('LIVE_CONSENT_REQUIRED', 'Explicit real-money trading consent is required.', 409);
  if (mode === 'CONFIRM' && !access.manualEnabled) {
    throw new LiveAccessError('LIVE_MANUAL_DISABLED', 'Live Manual Trading is not enabled for this account.');
  }
  if (mode === 'AUTOMATIC' && !access.automaticEnabled) {
    throw new LiveAccessError('LIVE_AUTOMATIC_DISABLED', 'Live Automatic Trading is not enabled for this account.');
  }
  if (strategy === 'STANDARD' && !access.standardEnabled) {
    throw new LiveAccessError('LIVE_STRATEGY_DISABLED', 'The Standard strategy is not enabled for Live Trading.');
  }
  if (strategy === 'HIGH_RISK' && !access.highRiskEnabled) {
    throw new LiveAccessError('LIVE_STRATEGY_DISABLED', 'The High-Risk strategy is not enabled for Live Trading.');
  }
  return access;
}

type Exposure = { symbol: string; notional: number };
type Reservation = Exposure & { margin: number };
type Admission = {
  positions: Exposure[]; availableMargin: number; dailyPnl: number; dailyTrades: number;
  reservations: Reservation[]; order: Reservation; observedAt: number;
};

export function assertLiveAccountRisk(access: Pick<LiveTradingAccess,
  'maxTotalExposure' | 'minimumAvailableMargin' | 'dailyLossLimit' | 'dailyTradeLimit'
  | 'maxConcurrentPositions' | 'protectionFailureLocked'>, evidence: Admission, now = Date.now()) {
  const { positions, reservations, order } = evidence;
  const numeric = [access.maxTotalExposure, access.minimumAvailableMargin, access.dailyLossLimit,
    access.dailyTradeLimit, access.maxConcurrentPositions, evidence.availableMargin, evidence.dailyPnl,
    evidence.dailyTrades, evidence.observedAt, order.margin, order.notional,
    ...positions.map((position) => position.notional),
    ...reservations.flatMap((reservation) => [reservation.notional, reservation.margin])];
  if (numeric.some((value) => !Number.isFinite(value)) ||
      !Number.isFinite(now) ||
      !Number.isFinite(evidence.observedAt) ||
      evidence.observedAt < 0 ||
      !Number.isSafeInteger(evidence.dailyTrades) ||
      !Number.isSafeInteger(access.dailyTradeLimit) ||
      !Number.isSafeInteger(access.maxConcurrentPositions) ||
      access.dailyTradeLimit <= 0 ||
      access.maxConcurrentPositions <= 0 ||
      access.maxTotalExposure <= 0 ||
      access.dailyLossLimit <= 0 ||
      access.minimumAvailableMargin < 0 ||
      now < evidence.observedAt ||
      now - evidence.observedAt > 5000 || order.notional <= 0 || order.margin <= 0 ||
      evidence.dailyTrades < 0 || positions.some((position) => position.notional < 0) ||
      reservations.some((reservation) => reservation.notional < 0 || reservation.margin < 0)) {
    throw new LiveAccessError('LIVE_RISK_EVIDENCE', 'Live risk evidence is stale or invalid.', 409);
  }
  if (positions.some((position) => position.symbol === order.symbol) ||
      reservations.some((reservation) => reservation.symbol === order.symbol)) {
    throw new LiveAccessError('LIVE_DUPLICATE_POSITION', 'An open position or reservation already exists for this symbol.', 409);
  }
  const exposure = new Map<string, number>();
  for (const position of [...positions, ...reservations]) {
    exposure.set(position.symbol, Math.max(position.notional, exposure.get(position.symbol) ?? 0));
  }
  const total = Array.from(exposure.values()).reduce((sum, value) => sum + value, order.notional);
  const margin = reservations.reduce((sum, reservation) => sum + reservation.margin, order.margin);
  if (access.protectionFailureLocked || exposure.size >= access.maxConcurrentPositions ||
      total > access.maxTotalExposure || evidence.dailyPnl <= -access.dailyLossLimit ||
      evidence.dailyTrades >= access.dailyTradeLimit ||
      evidence.availableMargin - margin < access.minimumAvailableMargin) {
    throw new LiveAccessError('LIVE_ACCOUNT_RISK_LIMIT', 'The Live account risk limit blocks this entry.', 409);
  }
}

export async function withLiveRiskReservation<T>(
  userId: number,
  evidence: Omit<Admission, 'dailyTrades' | 'reservations'>,
  admit: (client: PoolClient) => Promise<T>,
  currentExecutionId: string | null = null,
) {
  const client = await pool().connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await client.query("SET LOCAL lock_timeout = '3s'");
    // Admin updates take this same row lock. Serialize concurrent strategy admissions for this account.
    const grant = await client.query(
      `SELECT max_total_exposure, minimum_available_margin, daily_loss_limit, daily_trade_limit,
              max_concurrent_positions, protection_failure_locked
        FROM public.user_live_trading_permissions
       WHERE user_id = $1 AND eligible AND NOT paused AND consented_at IS NOT NULL
         AND (expires_at IS NULL OR expires_at > clock_timestamp()) FOR UPDATE`, [userId],
    );
    const row = grant.rows[0];
    if (!row) throw new LiveAccessError('LIVE_NOT_AUTHORIZED', 'Live access changed before reservation.');
    const active = await client.query(
      `SELECT symbol, notional_usdt, leverage, execution_status, protection_status
         FROM public.trade_executions
        WHERE user_id = $1 AND exchange = 'BINANCE' AND environment = 'LIVE'
          AND ($2::bigint IS NULL OR id <> $2)
          AND execution_status IN ('EXECUTING', 'ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')`, [userId, currentExecutionId],
    );
    const daily = await client.query(
      `SELECT COUNT(*)::int AS total FROM public.trade_executions
        WHERE user_id = $1 AND exchange = 'BINANCE' AND environment = 'LIVE'
          AND ($2::bigint IS NULL OR id <> $2)
          AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`, [userId, currentExecutionId],
    );
    const reservations = active.rows.map((entry) => ({
      symbol: String(entry.symbol), notional: Number(entry.notional_usdt),
      margin: entry.execution_status === 'PROTECTED' ? 0 : Number(entry.notional_usdt) / Number(entry.leverage),
    }));
    assertLiveAccountRisk({
      maxTotalExposure: Number(row.max_total_exposure), minimumAvailableMargin: Number(row.minimum_available_margin),
      dailyLossLimit: Number(row.daily_loss_limit), dailyTradeLimit: Number(row.daily_trade_limit),
      maxConcurrentPositions: Number(row.max_concurrent_positions),
      protectionFailureLocked: row.protection_failure_locked || active.rows.some((entry) =>
        entry.execution_status === 'PROTECTION_FAILED' || entry.protection_status === 'FAILED'),
    }, { ...evidence, reservations, dailyTrades: Number(daily.rows[0]?.total) });
    const result = await admit(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function requireLiveEligibility(userId: number) {
  const access = await getLiveTradingAccess(userId);
  if (!access?.eligible || (access.expiresAt !== null && !(Date.parse(access.expiresAt) > Date.now()))) {
    throw new LiveAccessError('LIVE_NOT_AUTHORIZED', 'This account is not authorized for Live Trading.');
  }
  return access;
}

export function assertLiveOrderSize(
  access: Pick<LiveTradingAccess, 'maxLeverage' | 'maxPositionNotional' | 'maxRiskPercent'>,
  order: { leverage: number; notional: number; quantity: number; mark: number; stop: number; wallet: number },
) {
  const values = [access.maxLeverage, access.maxPositionNotional, access.maxRiskPercent,
    order.leverage, order.notional, order.quantity, order.mark, order.stop, order.wallet];
  if (values.some((value) => !Number.isFinite(value) || value <= 0) ||
      !Number.isSafeInteger(order.leverage) ||
      order.mark === order.stop ||
      !Number.isFinite(order.mark * order.quantity) ||
      !Number.isFinite(Math.abs(order.mark - order.stop) * order.quantity) ||
      !Number.isFinite(order.wallet * access.maxRiskPercent / 100) ||
      order.leverage > access.maxLeverage ||
      Math.max(order.notional, order.mark * order.quantity) > access.maxPositionNotional ||
      Math.abs(order.mark - order.stop) * order.quantity > order.wallet * access.maxRiskPercent / 100) {
    throw new LiveAccessError('LIVE_ORDER_RISK_LIMIT', 'Live order exceeds an approved size, leverage or stop-risk limit.', 422);
  }
}

export async function recordLiveConsent(userId: number) {
  const result = await query(
    `UPDATE public.user_live_trading_permissions
        SET consented_at = COALESCE(consented_at, NOW())
      WHERE user_id = $1 AND eligible AND (expires_at IS NULL OR expires_at > NOW())
      RETURNING consented_at`, [userId],
  );
  if (!result.rows[0]) {
    throw new LiveAccessError('LIVE_NOT_AUTHORIZED', 'This account is not authorized for Live Trading.');
  }
}
