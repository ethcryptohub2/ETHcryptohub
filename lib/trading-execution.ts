import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BinanceFuturesError, createBinanceEnvironmentAdapter, getFuturesBalance, tradingExecutionGate, type TradingEnvironment } from './binance-futures';
import { assertLiveAccess, assertLiveOrderSize, isLiveProtectionReconciliationEnabled, withLiveRiskReservation } from './live-trading-access';
import { pool, query } from './db';
import {
  buildCloseAllAlgoOrderParameters,
  cancelBinanceAlgoOrder,
  findUniqueOpenBinanceAlgoOrder,
  listOpenBinanceAlgoOrders,
  submitAndVerifyBinanceAlgoOrder,
  verifyBinanceAlgoOrder,
} from './binance-algo-orders';
import {
  assertTrailingActivationDirection,
  cancelProtectionAfterFlat,
  assertEmergencyStopInactive,
  buildTrailingStopOrderParameters,
  closePositionAndVerify,
  getTrailingActivationPrice,
  hasReachedTarget,
  type BinanceProtectionExchange,
} from './binance-protection-lifecycle';
import { assertSignalStrategy, strategyForSignal } from './strategy-routing';
import { assertStrategySchemaReady, getStrategyProfiles, requireExecutableStrategy, type StrategyProfile } from './strategy-management';
import {
  createCustomerExecutionLifecycle,
  type ExecutionLifecycleDependencies,
  type ExecutionScope,
  type LifecycleExecution,
} from './execution-lifecycle';
import {
  computeAdaptiveProtection,
  validateSmartEntryFilters,
  type MarketCandle,
} from './adaptive-protection';
import { publishExecutionNotification } from './notifications';
import { isStagingDemoAutoEntryEnabled } from './staging-demo-safety';

type Signal = {
  id: string;
  signal_key: string;
  scanner_type: 'STANDARD' | 'HIGH_RISK';
  symbol: string;
  side: 'LONG' | 'SHORT';
  entry_price: string;
  entry_zone_low: string;
  entry_zone_high: string;
  initial_stop: string;
  tp1: string;
  tp2: string;
  tp3: string | null;
  generated_at: string;
  expires_at: string;
  status: string;
  entry_status: string;
};

type SymbolInfo = {
  status: string;
  filters: Array<Record<string, string>>;
};

const exchangeInfoSchema = z.object({
  symbols: z.array(z.object({
    symbol: z.string(),
    status: z.string(),
    contractType: z.string(),
    quoteAsset: z.string(),
    filters: z.array(z.record(z.string(), z.union([z.string(), z.number()]).transform(String))),
  })),
});

function floorToStep(value: number, step: string): string {
  if (!Number.isFinite(value) || value <= 0 || !/^\d+(?:\.\d+)?$/.test(step)) throw new Error('Invalid trade quantity or exchange step size.');
  const places = Math.max(step.split('.')[1]?.length ?? 0, 0);
  const scale = 10 ** places;
  const scaledValue = BigInt(Math.floor(value * scale + Number.EPSILON));
  const scaledStep = BigInt(Math.round(Number(step) * scale));
  if (scaledStep <= 0n) throw new Error('Binance returned an invalid quantity step size.');
  const rounded = (scaledValue / scaledStep) * scaledStep;
  const integer = rounded / BigInt(scale);
  const fraction = String(rounded % BigInt(scale)).padStart(places, '0');
  return places ? `${integer}.${fraction}`.replace(/\.?0+$/, '') : String(integer);
}

function ceilToStep(value: number, step: string): string {
  if (!Number.isFinite(value) || value <= 0 || !/^\d+(?:\.\d+)?$/.test(step)) throw new Error('Invalid trade price or exchange tick size.');
  const places = Math.max(step.split('.')[1]?.length ?? 0, 0);
  const scale = 10 ** places;
  const scaledValue = BigInt(Math.ceil(value * scale - Number.EPSILON));
  const scaledStep = BigInt(Math.round(Number(step) * scale));
  if (scaledStep <= 0n) throw new Error('Binance returned an invalid price tick size.');
  const rounded = ((scaledValue + scaledStep - 1n) / scaledStep) * scaledStep;
  const integer = rounded / BigInt(scale);
  const fraction = String(rounded % BigInt(scale)).padStart(places, '0');
  return places ? `${integer}.${fraction}`.replace(/\.?0+$/, '') : String(integer);
}

function numericString(value: unknown): string {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
    throw new BinanceFuturesError('Binance returned an invalid order response.');
  }
  return value;
}

function createBinanceProtectionExchange(
  adapter: Awaited<ReturnType<typeof createBinanceEnvironmentAdapter>>,
): BinanceProtectionExchange {
  return {
    async getPosition(symbol) {
      const raw: unknown = await adapter.request('GET', '/fapi/v3/positionRisk', { symbol });
      const rows = z.array(z.object({
        symbol: z.string(),
        positionAmt: z.string().regex(/^-?\d+(?:\.\d+)?$/),
      })).parse(raw);
      return { symbol, amount: rows.find((row) => row.symbol === symbol)?.positionAmt ?? '0' };
    },
    async closePosition(input) {
      const raw: unknown = await adapter.request('POST', '/fapi/v1/order', {
        symbol: input.symbol,
        side: input.side,
        type: 'MARKET',
        quantity: input.quantity,
        reduceOnly: 'true',
        newClientOrderId: input.clientOrderId,
        newOrderRespType: 'RESULT',
      });
      return z.object({ status: z.string() }).parse(raw);
    },
    async getCloseOrder(symbol, clientOrderId) {
      const raw: unknown = await adapter.request('GET', '/fapi/v1/order', {
        symbol,
        origClientOrderId: clientOrderId,
      });
      return z.object({ status: z.string() }).parse(raw);
    },
    async getOpenProtectionOrders(symbol) {
      const orders = await listOpenBinanceAlgoOrders(adapter, symbol);
      return orders.map((order) => ({
        id: String(order.algoId),
        clientId: order.clientAlgoId,
      }));
    },
    async cancelProtectionOrder(symbol, order) {
      await cancelBinanceAlgoOrder(adapter, symbol, order.id);
    },
  };
}

function createCustomerBinanceLifecycle(
  adapter: Awaited<ReturnType<typeof createBinanceEnvironmentAdapter>>,
  scope: Extract<ExecutionScope, { kind: 'CUSTOMER' }>,
  mode: 'CONFIRM' | 'AUTOMATIC',
  clientIds: { stop: string; tp3: string; trailing: string },
  currentMarkPrice: string,
  onProtectionAttempt: (kind: 'STOP' | 'TP3' | 'TRAILING') => void,
  options: { preclaimedLockToken?: string } = {},
) {
  const protectionExchange = createBinanceProtectionExchange(adapter);
  let reconcileLockToken: string | null = null;
  const scopedWhere = `id = $1 AND user_id = $2 AND strategy = $3
    AND exchange = 'BINANCE' AND environment = $4`;
  const dependencies: ExecutionLifecycleDependencies = {
    authorization: {
      async assertAuthorized(candidate: ExecutionScope) {
        if (
          candidate.kind !== 'CUSTOMER' ||
          candidate.userId !== scope.userId ||
          candidate.strategy !== scope.strategy ||
          candidate.executionId !== scope.executionId ||
          candidate.environment !== scope.environment
        ) throw new BinanceFuturesError('Customer execution authorization is not valid for this lifecycle scope.', 403);
      },
    },
    environment: {
      async assertEnvironment(candidate: ExecutionScope) {
        const fixedEndpoint = candidate.environment === 'DEMO'
          ? 'https://demo-fapi.binance.com'
          : 'https://fapi.binance.com';
        if (
          candidate.kind !== 'CUSTOMER' ||
          candidate.environment !== scope.environment ||
          adapter.environment !== candidate.environment ||
          adapter.baseUrl !== fixedEndpoint
        ) throw new BinanceFuturesError('Exchange client environment does not match the authorized execution scope.', 403);
      },
    },
    exchange: {
      async installProtection(_candidate: ExecutionScope, execution: LifecycleExecution) {
        const side = execution.direction === 'LONG' ? 'SELL' : 'BUY';
        onProtectionAttempt('STOP');
        const stopAlgoId = await submitAndVerifyBinanceAlgoOrder(
          adapter,
          buildCloseAllAlgoOrderParameters({
            symbol: execution.symbol,
            side,
            type: 'STOP_MARKET',
            triggerPrice: execution.stopPrice,
            clientAlgoId: clientIds.stop,
          }),
        );
        onProtectionAttempt('TP3');
        const tp3AlgoId = await submitAndVerifyBinanceAlgoOrder(
          adapter,
          buildCloseAllAlgoOrderParameters({
            symbol: execution.symbol,
            side,
            type: 'TAKE_PROFIT_MARKET',
            triggerPrice: execution.tp3Price,
            clientAlgoId: clientIds.tp3,
          }),
        );
        const activatePrice = getTrailingActivationPrice(execution.direction, execution.tp1Price, execution.tickSize);
        assertTrailingActivationDirection(execution.direction, activatePrice, currentMarkPrice);
        onProtectionAttempt('TRAILING');
        const trailingAlgoId = await submitAndVerifyBinanceAlgoOrder(
          adapter,
          buildTrailingStopOrderParameters({
            symbol: execution.symbol,
            positionSide: execution.direction,
            quantity: execution.quantity,
            tp1: execution.tp1Price,
            tickSize: execution.tickSize,
            clientAlgoId: clientIds.trailing,
          }),
        );
        return { stopAlgoId, tp3AlgoId, trailingAlgoId };
      },
      async verifyProtection(_candidate: ExecutionScope, execution: LifecycleExecution, identifiers) {
        if (!clientIds.stop || !clientIds.tp3 || !clientIds.trailing) return false;
        const orders = await listOpenBinanceAlgoOrders(adapter, execution.symbol);
        const stop = findUniqueOpenBinanceAlgoOrder(orders, identifiers.stopAlgoId, clientIds.stop);
        const tp3 = findUniqueOpenBinanceAlgoOrder(orders, identifiers.tp3AlgoId, clientIds.tp3);
        const trailing = findUniqueOpenBinanceAlgoOrder(orders, identifiers.trailingAlgoId, clientIds.trailing);
        const side = execution.direction === 'LONG' ? 'SELL' : 'BUY';
        return Boolean(
          stop && tp3 && trailing &&
          verifyBinanceAlgoOrder(stop, buildCloseAllAlgoOrderParameters({
            symbol: execution.symbol, side, type: 'STOP_MARKET',
            triggerPrice: execution.stopPrice, clientAlgoId: clientIds.stop,
          })) === identifiers.stopAlgoId &&
          verifyBinanceAlgoOrder(tp3, buildCloseAllAlgoOrderParameters({
            symbol: execution.symbol, side, type: 'TAKE_PROFIT_MARKET',
            triggerPrice: execution.tp3Price, clientAlgoId: clientIds.tp3,
          })) === identifiers.tp3AlgoId &&
          verifyBinanceAlgoOrder(trailing, buildTrailingStopOrderParameters({
            symbol: execution.symbol, positionSide: execution.direction,
            quantity: execution.quantity, tp1: execution.tp1Price,
            tickSize: execution.tickSize, clientAlgoId: clientIds.trailing,
          })) === identifiers.trailingAlgoId
        );
      },
      getPosition(_candidate: ExecutionScope, symbol: string) {
        return protectionExchange.getPosition(symbol);
      },
      async closePositionAndVerify(candidate: ExecutionScope, execution: LifecycleExecution) {
        if (candidate.kind !== 'CUSTOMER') throw new BinanceFuturesError('Customer exchange adapter rejected a non-customer lifecycle scope.', 403);
        if (candidate.environment === 'LIVE') {
          return { closed: false, reason: 'Live closure requires exchange-side confirmation.' };
        }
        const clientOrderId = execution.closeClientOrderId ?? `ec${candidate.executionId}`.slice(0, 36);
        if (options.preclaimedLockToken) {
          await query(
            `UPDATE public.trade_executions
                SET exit_client_order_id = COALESCE(exit_client_order_id, $5), updated_at = NOW()
                WHERE ${scopedWhere} AND reconcile_lock_token = $6::UUID
              RETURNING id::TEXT`,
            [candidate.executionId, candidate.userId, candidate.strategy, candidate.environment, clientOrderId, options.preclaimedLockToken],
          ).then((result) => {
            if (!result.rows[0]) throw new BinanceFuturesError('Reconciliation lock was lost before position close.', 409);
          });
        }
        const result = await closePositionAndVerify(protectionExchange, {
          symbol: execution.symbol,
          positionSide: execution.direction,
          clientOrderId,
          reconcileExistingOrder: true,
        });
        return { closed: result.closed, ...('reason' in result ? { reason: result.reason } : {}) };
      },
      async cancelObsoleteProtection(_candidate: ExecutionScope, execution: LifecycleExecution, identifiers) {
        await cancelProtectionAfterFlat(protectionExchange, execution.symbol, [
          identifiers.stopAlgoId,
          identifiers.tp3AlgoId,
          identifiers.trailingAlgoId,
          clientIds.stop,
          clientIds.tp3,
          clientIds.trailing,
        ]);
      },
    },
    executions: {
      async assertScope(candidate: ExecutionScope) {
        if (candidate.kind !== 'CUSTOMER' || candidate.userId !== scope.userId) {
          throw new BinanceFuturesError('Customer execution record ownership does not match.', 403);
        }
        const result = await query(
          `SELECT 1 FROM public.trade_executions
            WHERE ${scopedWhere} AND execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')
              AND ($5::UUID IS NULL OR reconcile_lock_token = $5::UUID)`,
          [candidate.executionId, candidate.userId, candidate.strategy, candidate.environment, options.preclaimedLockToken ?? null],
        );
        if (!result.rows[0]) throw new BinanceFuturesError('Execution record is not available in this user, strategy, and environment scope.', 404);
      },
      async markProtected(candidate: ExecutionScope, identifiers) {
        if (candidate.kind !== 'CUSTOMER') throw new BinanceFuturesError('Customer repository rejected a non-customer lifecycle scope.', 403);
        await updateExecution(candidate.executionId, candidate.userId, candidate.strategy, candidate.environment, 'PROTECTED', {
          slOrderId: identifiers.stopAlgoId,
          tpOrderId: identifiers.tp3AlgoId,
          trailingOrderId: identifiers.trailingAlgoId,
        }, reconcileLockToken ?? options.preclaimedLockToken);
      },
      async markClosed(candidate: ExecutionScope) {
        if (candidate.kind !== 'CUSTOMER') throw new BinanceFuturesError('Customer repository rejected a non-customer lifecycle scope.', 403);
        await updateExecution(candidate.executionId, candidate.userId, candidate.strategy, candidate.environment, 'CLOSED', {}, reconcileLockToken ?? undefined);
      },
      async markUncertain(candidate: ExecutionScope, reason: string) {
        if (candidate.kind !== 'CUSTOMER') throw new BinanceFuturesError('Customer repository rejected a non-customer lifecycle scope.', 403);
        await updateExecution(candidate.executionId, candidate.userId, candidate.strategy, candidate.environment, 'PROTECTION_FAILED', {
          error: reason,
        }, reconcileLockToken ?? undefined);
      },
    },
    protections: {
      async loadProtectionIdentifiers(candidate: ExecutionScope) {
        if (candidate.kind !== 'CUSTOMER') throw new BinanceFuturesError('Customer protection repository rejected a non-customer lifecycle scope.', 403);
        const result = await query<{
          sl_order_id: string | null;
          tp_order_id: string | null;
          trailing_order_id: string | null;
        }>(
          `SELECT COALESCE(progressive_sl_order_id, sl_order_id) AS sl_order_id,
                  tp_order_id, trailing_order_id
             FROM public.trade_executions WHERE ${scopedWhere}`,
          [candidate.executionId, candidate.userId, candidate.strategy, candidate.environment],
        );
        const row = result.rows[0];
        return row?.sl_order_id && row.tp_order_id && row.trailing_order_id
          ? { stopAlgoId: row.sl_order_id, tp3AlgoId: row.tp_order_id, trailingAlgoId: row.trailing_order_id }
          : null;
      },
      async markProtectionVerified(candidate: ExecutionScope, identifiers, progress) {
        if (candidate.kind !== 'CUSTOMER') throw new BinanceFuturesError('Customer protection repository rejected a non-customer lifecycle scope.', 403);
        const result = await query(
          `UPDATE public.trade_executions
              SET sl_order_id = $5, tp_order_id = $6, trailing_order_id = $7,
                  protection_status = CASE WHEN $10 THEN 'TRAILING' ELSE 'PROTECTED' END,
                  tp1_reached_at = CASE WHEN $8 THEN COALESCE(tp1_reached_at, NOW()) ELSE tp1_reached_at END,
                  tp2_reached_at = CASE WHEN $9 THEN COALESCE(tp2_reached_at, NOW()) ELSE tp2_reached_at END,
                  last_reconciled_at = CASE WHEN $11::UUID IS NOT NULL THEN NOW() ELSE last_reconciled_at END,
                  updated_at = NOW()
            WHERE ${scopedWhere} AND execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')
              AND ($11::UUID IS NULL OR reconcile_lock_token = $11::UUID)
            RETURNING id::TEXT`,
          [
            candidate.executionId, candidate.userId, candidate.strategy, candidate.environment,
            identifiers.stopAlgoId, identifiers.tp3AlgoId, identifiers.trailingAlgoId,
            progress.tp1Reached, progress.tp2Reached, progress.trailingActivated, options.preclaimedLockToken ?? null,
          ],
        );
        if (!result.rows[0]) throw new BinanceFuturesError('Protection repository scope changed before verification was persisted.', 409);
      },
      async markProtectionFailed(candidate: ExecutionScope, reason: string) {
        if (candidate.kind !== 'CUSTOMER') throw new BinanceFuturesError('Customer protection repository rejected a non-customer lifecycle scope.', 403);
        const result = await query(
          `UPDATE public.trade_executions SET protection_status = 'FAILED',
                  error_message = $5,
                  last_reconciled_at = CASE WHEN $6::UUID IS NOT NULL THEN NOW() ELSE last_reconciled_at END,
                  updated_at = NOW()
            WHERE ${scopedWhere} AND ($6::UUID IS NULL OR reconcile_lock_token = $6::UUID) RETURNING id::TEXT`,
          [candidate.executionId, candidate.userId, candidate.strategy, candidate.environment, reason.slice(0, 1000), options.preclaimedLockToken ?? null],
        );
        if (!result.rows[0]) throw new BinanceFuturesError('Protection repository scope changed before failure was persisted.', 409);
      },
    },
    reconciliation: {
      async claim(candidate: ExecutionScope) {
        if (candidate.kind !== 'CUSTOMER') return false;
        if (options.preclaimedLockToken) {
          reconcileLockToken = options.preclaimedLockToken;
          return true;
        }
        const token = randomUUID();
        const result = await query(
          `UPDATE public.trade_executions
              SET reconcile_lock_until = NOW() + INTERVAL '75 seconds', reconcile_lock_token = $5::UUID
            WHERE ${scopedWhere}
              AND (reconcile_lock_until IS NULL OR reconcile_lock_until < NOW())
            RETURNING id::TEXT`,
          [candidate.executionId, candidate.userId, candidate.strategy, candidate.environment, token],
        );
        if (!result.rows[0]) return false;
        reconcileLockToken = token;
        return true;
      },
      async release(candidate: ExecutionScope) {
        if (candidate.kind !== 'CUSTOMER' || !reconcileLockToken) return;
        if (options.preclaimedLockToken) return;
        await query(
          `UPDATE public.trade_executions SET reconcile_lock_until = NULL, reconcile_lock_token = NULL
            WHERE ${scopedWhere} AND reconcile_lock_token = $5::UUID`,
          [candidate.executionId, candidate.userId, candidate.strategy, candidate.environment, reconcileLockToken],
        );
        reconcileLockToken = null;
      },
    },
    events: {
      async publish(event: { type: string; scope: ExecutionScope }) {
        console.info('SmartExit lifecycle event', {
          event: event.type,
          actor: event.scope.kind,
          environment: event.scope.environment,
        });
      },
    },
  };
  return createCustomerExecutionLifecycle(dependencies, {
    async assertCustomerAuthorization(candidate) {
      if (
        candidate.userId !== scope.userId ||
        candidate.strategy !== scope.strategy ||
        candidate.environment !== scope.environment ||
        candidate.executionId !== scope.executionId
      ) throw new BinanceFuturesError('Execution request scope changed.', 403);
      if (!options.preclaimedLockToken && !tradingExecutionGate(candidate.environment)) {
        throw new BinanceFuturesError('Customer execution is locked for this environment.', 403);
      }
      if (!options.preclaimedLockToken) {
        await assertEmergencyStopClear(candidate.userId, candidate.environment);
        await requireExecutableStrategy(candidate.userId, candidate.strategy, 'BINANCE', candidate.environment, mode);
      }
    },
    async assertCustomerReconciliation(candidate) {
      if (
        candidate.userId !== scope.userId ||
        candidate.strategy !== scope.strategy ||
        candidate.environment !== scope.environment ||
        candidate.executionId !== scope.executionId
      ) throw new BinanceFuturesError('Reconciliation request scope changed.', 403);
    },
  });
}

export function isMarkPriceWithinEntryZone(markPrice: number, entryZoneLow: number, entryZoneHigh: number): boolean {
  return (
    Number.isFinite(markPrice) &&
    markPrice > 0 &&
    Number.isFinite(entryZoneLow) &&
    Number.isFinite(entryZoneHigh) &&
    entryZoneLow > 0 &&
    entryZoneHigh >= entryZoneLow &&
    markPrice >= entryZoneLow &&
    markPrice <= entryZoneHigh
  );
}

export function classifyDemoSkipReason(reasonMessage: string, fallbackStatus?: string): string {
  const msg = reasonMessage || '';
  if (msg.includes('PRICE_OUTSIDE_ENTRY_RANGE') || msg.includes("outside this signal's valid entry zone")) {
    return 'PRICE_OUTSIDE_ENTRY_RANGE';
  }
  if (msg.includes('AI_NOT_APPROVED')) return 'AI_NOT_APPROVED';
  if (msg.includes('DAILY_EXECUTION_CAP') || msg.includes('Daily Demo execution cap')) return 'DAILY_EXECUTION_CAP';
  if (msg.includes('MAX_OPEN_POSITIONS') || msg.includes('maximum concurrent open') || msg.includes('Maximum open positions')) {
    return 'MAX_OPEN_POSITIONS';
  }
  if (msg.includes('DAILY_LOSS_LIMIT') || msg.includes('maximum daily loss') || msg.includes('daily-loss limit')) {
    return 'DAILY_LOSS_LIMIT';
  }
  if (
    msg.includes('DUPLICATE_SYMBOL') ||
    msg.includes('An open position already exists for this pair') ||
    msg.includes('Existing open orders') ||
    msg.includes('Existing conditional orders') ||
    msg.includes('already has an execution record')
  ) {
    return 'DUPLICATE_SYMBOL';
  }
  if (msg.includes('MAX_COMBINED_EXPOSURE') || msg.includes('maximum aggregate open exposure')) {
    return 'MAX_COMBINED_EXPOSURE';
  }
  if (msg.includes('TP1_ALREADY_REACHED') || msg.includes('TP1 has already been reached')) {
    return 'TP1_ALREADY_REACHED';
  }
  if (msg.includes('Emergency stop') || msg.includes('kill switch')) return 'EMERGENCY_STOP_ACTIVE';
  if (msg.includes('no longer active') || msg.includes('too old') || msg.includes('SIGNAL_EXPIRED')) {
    return 'SIGNAL_EXPIRED';
  }
  if (fallbackStatus === 'FAILED' || fallbackStatus === 'PROTECTION_FAILED') return fallbackStatus;
  return 'EXECUTION_SKIPPED';
}

async function getSignal(signalId: string, requireAiApprove = false): Promise<Signal> {
  const result = await query<Signal & { ai_approved: boolean }>(
    `SELECT s.id::TEXT, s.signal_key, s.scanner_type, s.symbol, s.side, s.entry_price::TEXT, s.initial_stop::TEXT,
            s.entry_zone_low::TEXT, s.entry_zone_high::TEXT, s.tp1::TEXT, s.tp2::TEXT, s.tp3::TEXT,
            s.generated_at, s.expires_at, s.status, s.entry_status,
            EXISTS (
              SELECT 1
                FROM public.signal_quality_decisions qd
               WHERE (qd.signal_id = s.id OR qd.signal_key = s.signal_key)
                 AND qd.deterministic_approved = TRUE
                 AND qd.ai_advisory->>'source' = 'AI_HUB'
                 AND qd.ai_advisory->>'decision' = 'APPROVE'
            ) AS ai_approved
       FROM public.market_signals s
      WHERE s.id = $1 AND public.signal_quality_allows(s.id)`,
    [signalId],
  );
  const signal = result.rows[0];
  if (!signal) throw new BinanceFuturesError('Signal not found.', 404);
  if (requireAiApprove && !signal.ai_approved) {
    throw new BinanceFuturesError('AI_NOT_APPROVED: Signal is not AI-approved for automatic Demo execution.', 409);
  }
  if (signal.status !== 'ACTIVE' || signal.entry_status !== 'OPEN' || Date.parse(signal.expires_at) <= Date.now()) {
    throw new BinanceFuturesError('This signal is no longer active and cannot be executed.', 409);
  }
  if (Date.now() - Date.parse(signal.generated_at) > 5 * 60_000) {
    throw new BinanceFuturesError('This signal is too old for a new Futures order.', 409);
  }
  const entry = Number(signal.entry_price);
  const stop = Number(signal.initial_stop);
  const targets = [signal.tp1, signal.tp2, signal.tp3].map(Number);
  if (
    !/^[A-Z0-9]{2,30}$/.test(signal.symbol) ||
    ![entry, stop, ...targets].every((price) => Number.isFinite(price) && price > 0) ||
    (signal.side === 'LONG'
      ? !(stop < entry && entry < targets[0] && targets[0] < targets[1] && targets[1] < targets[2])
      : !(targets[0] > targets[1] && targets[1] > targets[2] && targets[2] < entry && entry < stop))
  ) throw new BinanceFuturesError('Signal prices are invalid for the selected direction.', 422);
  return signal;
}

type BinanceAdapter = Awaited<ReturnType<typeof createBinanceEnvironmentAdapter>>;

async function getSymbolInfo(adapter: BinanceAdapter, symbol: string): Promise<SymbolInfo> {
  const raw: unknown = await adapter.publicRequest('/fapi/v1/exchangeInfo');
  const parsed = exchangeInfoSchema.safeParse(raw);
  if (!parsed.success) throw new BinanceFuturesError('Binance returned invalid symbol filters.');
  const item = parsed.data.symbols.find((row) =>
    row.symbol === symbol && row.status === 'TRADING' && row.contractType === 'PERPETUAL' && row.quoteAsset === 'USDT',
  );
  if (!item) throw new BinanceFuturesError('This signal pair is not an active USDT perpetual contract.', 422);
  return item;
}

async function getMarkPrice(adapter: BinanceAdapter, symbol: string): Promise<number> {
  const raw: unknown = await adapter.publicRequest(`/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`);
  const parsed = z.object({ markPrice: z.string().regex(/^\d+(?:\.\d+)?$/), time: z.number().optional() }).safeParse(raw);
  if (adapter.environment === 'LIVE' && (!parsed.success || parsed.data.time === undefined ||
      Math.abs(Date.now() - parsed.data.time) > 5000)) {
    throw new BinanceFuturesError('Binance Live mark price is stale.', 409);
  }
  const markPrice = parsed.success ? Number(parsed.data.markPrice) : NaN;
  if (!Number.isFinite(markPrice) || markPrice <= 0) throw new BinanceFuturesError('Binance returned an invalid mark price.');
  return markPrice;
}

function filterValue(info: SymbolInfo, type: string, key: string): string | undefined {
  return info.filters.find((filter) => filter.filterType === type)?.[key];
}

const INCOME_ENTRY_SCHEMA = z.object({
  incomeType: z.string(),
  income: z.string().regex(/^-?\d+(?:\.\d+)?$/),
  time: z.number().optional(),
  tranId: z.union([z.number(), z.string()]).optional(),
  symbol: z.string().optional(),
  asset: z.string().optional(),
});

const MAX_INCOME_PAGES = 10;
const INCOME_PAGE_LIMIT = 1000;

export async function fetchDailyIncomeNetRealized(
  requestFn: (method: 'GET', path: string, params: Record<string, string>) => Promise<unknown>,
  startOfDayMs: number,
): Promise<number> {
  const seenKeys = new Set<string>();
  const allEntries: Array<z.infer<typeof INCOME_ENTRY_SCHEMA>> = [];
  let cursor = startOfDayMs;
  let hasMore = true;

  for (let page = 0; page < MAX_INCOME_PAGES && hasMore; page += 1) {
    const incomeRaw: unknown = await requestFn('GET', '/fapi/v1/income', {
      startTime: String(cursor),
      limit: String(INCOME_PAGE_LIMIT),
    });
    const parsed = z.array(INCOME_ENTRY_SCHEMA).safeParse(incomeRaw);
    if (!parsed.success) {
      throw new BinanceFuturesError('Binance daily income history is incomplete; execution is blocked until the daily-loss limit can be verified.', 503);
    }

    let maxTime = cursor - 1;
    for (let idx = 0; idx < parsed.data.length; idx += 1) {
      const entry = parsed.data[idx];
      if (typeof entry.time === 'number' && entry.time > maxTime) {
        maxTime = entry.time;
      }
      const dedupeKey = entry.tranId != null
        ? `tran:${String(entry.tranId)}`
        : `${entry.time ?? 'na'}:${entry.incomeType}:${entry.income}:${entry.symbol ?? ''}:${entry.asset ?? ''}:${page}:${idx}`;
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        allEntries.push(entry);
      }
    }

    if (parsed.data.length < INCOME_PAGE_LIMIT) {
      hasMore = false;
      break;
    }

    if (maxTime < cursor) {
      throw new BinanceFuturesError('Binance daily income history is incomplete; execution is blocked until the daily-loss limit can be verified.', 503);
    }
    cursor = maxTime + 1;
  }

  if (hasMore) {
    throw new BinanceFuturesError('Binance daily income history is incomplete; execution is blocked until the daily-loss limit can be verified.', 503);
  }

  return allEntries
    .filter((entry) => ['REALIZED_PNL', 'COMMISSION', 'FUNDING_FEE'].includes(entry.incomeType))
    .reduce((total, entry) => total + Number(entry.income), 0);
}

const MAX_STANDARD_OPEN_POSITIONS = 3;
const MAX_HIGH_RISK_OPEN_POSITIONS = 2;
const MAX_COMBINED_OPEN_POSITIONS = 5;
const MAX_COMBINED_DAILY_LOSS_PERCENT = 2;
const MAX_COMBINED_OPEN_NOTIONAL_USDT = 500;
const MAX_DEMO_NOTIONAL_USDT = 100;
const MAX_DEMO_LEVERAGE = 5;
const MAX_DAILY_DEMO_EXECUTIONS = 5;

function maxOpenPositionsForStrategy(strategy: 'STANDARD' | 'HIGH_RISK_SCALPING', profileMax: number | null): number {
  const strategyHardCap = strategy === 'HIGH_RISK_SCALPING' ? MAX_HIGH_RISK_OPEN_POSITIONS : MAX_STANDARD_OPEN_POSITIONS;
  return Math.min(profileMax ?? strategyHardCap, strategyHardCap, MAX_COMBINED_OPEN_POSITIONS);
}

async function assertMarkPriceInEntryRange(
  adapter: BinanceAdapter,
  signal: Signal,
  stopPrice?: string,
  targetPrice?: string,
): Promise<number> {
  const markPrice = await getMarkPrice(adapter, signal.symbol);
  const zoneLow = Number(signal.entry_zone_low);
  const zoneHigh = Number(signal.entry_zone_high);
  if (!isMarkPriceWithinEntryZone(markPrice, zoneLow, zoneHigh)) {
    throw new BinanceFuturesError(
      `PRICE_OUTSIDE_ENTRY_RANGE: Current Binance mark price (${markPrice}) is outside this signal's valid entry zone [${zoneLow}, ${zoneHigh}].`,
      409,
    );
  }
  if (hasReachedTarget(signal.side, markPrice.toString(), signal.tp1)) {
    throw new BinanceFuturesError(
      'TP1_ALREADY_REACHED: TP1 has already been reached; a new position cannot safely arm its trailing stop.',
      409,
    );
  }
  if (stopPrice !== undefined && targetPrice !== undefined) {
    const validBrackets = signal.side === 'LONG'
      ? Number(stopPrice) < markPrice && markPrice < Number(targetPrice)
      : Number(targetPrice) < markPrice && markPrice < Number(stopPrice);
    if (!validBrackets) {
      throw new BinanceFuturesError(
        'PRICE_OUTSIDE_ENTRY_RANGE: Current Binance mark price moved past stop or take-profit trigger.',
        409,
      );
    }
  }
  return markPrice;
}

export async function assertStrategyRiskLimits(
  adapter: BinanceAdapter,
  profile: StrategyProfile,
  equity: number,
) {
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new BinanceFuturesError('Binance returned an invalid account equity for strategy risk checks.', 503);
  }
  if (profile.max_open_positions === null || profile.max_daily_loss_percent === null) {
    throw new BinanceFuturesError('Configure both strategy position and daily-loss limits before execution.', 409);
  }
  const positionsRaw: unknown = await adapter.request('GET', '/fapi/v3/positionRisk');
  const positions = z.array(z.object({
    symbol: z.string(),
    positionAmt: z.string().regex(/^-?\d+(?:\.\d+)?$/),
    notional: z.string().regex(/^-?\d+(?:\.\d+)?$/).optional(),
  })).safeParse(positionsRaw);
  if (!positions.success) throw new BinanceFuturesError('Binance returned invalid account position data.');
  const openPositions = positions.data.filter((position) => Number(position.positionAmt) !== 0);
  const openPositionCount = openPositions.length;
  const effectiveMaxPositions = Math.min(profile.max_open_positions, MAX_COMBINED_OPEN_POSITIONS);
  if (openPositionCount >= effectiveMaxPositions) {
    throw new BinanceFuturesError('The account has reached the maximum concurrent open position limit.', 409);
  }
  const totalOpenNotional = openPositions.reduce(
    (sum, position) => sum + (Number.isFinite(Number(position.notional)) ? Math.abs(Number(position.notional)) : 0),
    0,
  );
  if (totalOpenNotional >= MAX_COMBINED_OPEN_NOTIONAL_USDT) {
    throw new BinanceFuturesError('The account has reached the maximum aggregate open exposure limit.', 409);
  }

  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const netRealized = await fetchDailyIncomeNetRealized(
    (method, path, params) => adapter.request(method, path, params),
    startOfDay.getTime(),
  );
  const effectiveDailyLossPercent = Math.min(Number(profile.max_daily_loss_percent), MAX_COMBINED_DAILY_LOSS_PERCENT);
  const dailyLossLimit = equity * effectiveDailyLossPercent / 100;
  if (!Number.isFinite(netRealized) || netRealized <= -dailyLossLimit) {
    throw new BinanceFuturesError('The strategy maximum daily loss has been reached.', 409);
  }
  return {
    netRealized,
    positions: openPositions
      .map((position) => ({ symbol: position.symbol, notional: Math.abs(Number(position.notional)) })),
  };
}

async function resolveActualFill(
  adapter: Awaited<ReturnType<typeof createBinanceEnvironmentAdapter>>,
  symbol: string,
  orderId: string,
  clientOrderId?: string,
  maxRetries = 3,
): Promise<{ fillPrice: string; commissionUsdt: number }> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const tradesRaw: unknown = await adapter.request('GET', '/fapi/v1/userTrades', {
        symbol,
        orderId,
      });
      const tradesSchema = z.array(z.object({
        price: z.string(),
        qty: z.string(),
        commission: z.string().optional(),
        commissionAsset: z.string().optional(),
      }));
      const parsedTrades = tradesSchema.safeParse(tradesRaw);
      if (parsedTrades.success && parsedTrades.data.length > 0) {
        let totalQuote = 0;
        let totalQty = 0;
        let totalCommission = 0;
        for (const t of parsedTrades.data) {
          const p = Number(t.price);
          const q = Number(t.qty);
          if (p > 0 && q > 0) {
            totalQuote += p * q;
            totalQty += q;
            if (t.commission && t.commissionAsset === 'USDT') {
              totalCommission += Number(t.commission);
            }
          }
        }
        if (totalQty > 0 && totalQuote > 0) {
          return {
            fillPrice: (totalQuote / totalQty).toFixed(8),
            commissionUsdt: totalCommission,
          };
        }
      }
    } catch (tradeErr) {
      console.warn(`[resolveActualFill] userTrades attempt ${attempt} warning:`, tradeErr);
    }

    try {
      const orderRaw: unknown = await adapter.request('GET', '/fapi/v1/order', {
        symbol,
        orderId,
        ...(clientOrderId ? { origClientOrderId: clientOrderId } : {}),
      });
      const orderSchema = z.object({
        avgPrice: z.string().optional(),
        cumQuote: z.string().optional(),
        executedQty: z.string().optional(),
      });
      const parsedOrder = orderSchema.safeParse(orderRaw);
      if (parsedOrder.success) {
        const avgP = Number(parsedOrder.data.avgPrice ?? 0);
        if (avgP > 0) {
          return {
            fillPrice: avgP.toFixed(8),
            commissionUsdt: 0,
          };
        }
        const cumQ = Number(parsedOrder.data.cumQuote ?? 0);
        const execQ = Number(parsedOrder.data.executedQty ?? 0);
        if (cumQ > 0 && execQ > 0) {
          return {
            fillPrice: (cumQ / execQ).toFixed(8),
            commissionUsdt: 0,
          };
        }
      }
    } catch (orderErr) {
      console.warn(`[resolveActualFill] order query attempt ${attempt} warning:`, orderErr);
    }

    if (attempt < maxRetries) {
      await new Promise((resolve) => setTimeout(resolve, attempt * 250));
    }
  }

  throw new BinanceFuturesError(
    'Exchange reported market order filled, but authenticated fill price query returned zero or unindexed fills. Refusing to record 0 fill price.',
    502,
  );
}

async function computeOrder(
  signal: Signal,
  userId: number,
  environment: TradingEnvironment,
  profile: StrategyProfile,
) {
  if (profile.exchange !== 'BINANCE') {
    throw new BinanceFuturesError('This exchange is not connected to the customer execution engine.', 403);
  }
  const [balance, adapter] = await Promise.all([
    getFuturesBalance(userId, environment),
    createBinanceEnvironmentAdapter(userId, environment),
  ]);
  if (profile.environment !== environment) {
    throw new BinanceFuturesError('The strategy environment changed. Select the configured environment before continuing.', 409);
  }
  await assertStrategyRiskLimits(adapter, profile, Number(balance.walletBalance));
  const [info, markPrice] = await Promise.all([
    getSymbolInfo(adapter, signal.symbol),
    assertMarkPriceInEntryRange(adapter, signal),
  ]);
  const lotType = info.filters.find((filter) => filter.filterType === 'MARKET_LOT_SIZE' && Number(filter.stepSize) > 0)
    ? 'MARKET_LOT_SIZE'
    : 'LOT_SIZE';
  const step = filterValue(info, lotType, 'stepSize');
  const minQty = Number(filterValue(info, lotType, 'minQty'));
  const maxQty = Number(filterValue(info, lotType, 'maxQty'));
  const tick = filterValue(info, 'PRICE_FILTER', 'tickSize');
  const minNotional = Number(
    filterValue(info, 'MIN_NOTIONAL', 'notional') ??
    filterValue(info, 'MIN_NOTIONAL', 'minNotional') ??
    filterValue(info, 'NOTIONAL', 'minNotional') ?? '0',
  );
  if (!step || !tick || !Number.isFinite(minQty) || !Number.isFinite(maxQty)) {
    throw new BinanceFuturesError('Binance returned incomplete symbol trading filters.');
  }

  const leverageData: unknown = await adapter.request('GET', '/fapi/v1/leverageBracket', { symbol: signal.symbol });
  const brackets = z.array(z.object({
    symbol: z.string(),
    brackets: z.array(z.object({ initialLeverage: z.number().int().positive() })),
  })).safeParse(leverageData);
  if (!brackets.success) throw new BinanceFuturesError('Binance returned invalid leverage limits.');
  const maxLeverage = Math.max(...(brackets.data.find((item) => item.symbol === signal.symbol)?.brackets.map((item) => item.initialLeverage) ?? []));
  
  // Enforce customer's authoritative saved strategy leverage against Binance symbol bracket limits
  const requestedLeverage = profile.leverage || 1;
  if (environment === 'DEMO' && requestedLeverage > MAX_DEMO_LEVERAGE) {
    throw new BinanceFuturesError(`Selected leverage (${requestedLeverage}x) exceeds Demo max leverage (${MAX_DEMO_LEVERAGE}x). Trade skipped.`, 422);
  }
  if (!maxLeverage || requestedLeverage > maxLeverage) {
    throw new BinanceFuturesError(`Selected leverage (${requestedLeverage}x) exceeds this pair's Binance limit (${maxLeverage || 'unavailable'}x). Trade skipped.`, 422);
  }
  const effectiveLeverage = requestedLeverage;

  const entry = Number(signal.entry_price);
  const stop = Number(signal.initial_stop);
  const equity = Number(balance.walletBalance);
  const available = Number(balance.availableBalance);
  
  // Authoritative risk sizing from customer strategy profile (Demo capped at $100 notional, 1% Standard / 0.5% High-Risk)
  const maxNotionalCap = environment === 'DEMO'
    ? Math.min(Number(profile.max_notional_usdt ?? MAX_DEMO_NOTIONAL_USDT), MAX_DEMO_NOTIONAL_USDT)
    : Number(profile.max_notional_usdt ?? 500.00);
  const maxRiskCap = environment === 'DEMO'
    ? (profile.strategy === 'HIGH_RISK_SCALPING' ? 0.5 : 1.0)
    : Number(profile.risk_percentage || 1.0);
  const maxRiskPct = Math.min(Number(profile.risk_percentage || maxRiskCap), maxRiskCap);
  const riskAmount = (equity * maxRiskPct) / 100;

  let calculatedNotional: number;
  if (profile.order_size_mode === 'RISK_BASED') {
    // Position sizing is based on dollar risk budget and stop-loss distance
    // Leverage dictates margin requirement, not the base risk exposure
    const rawRiskNotional = (riskAmount / Math.abs(entry - stop)) * entry;
    calculatedNotional = Math.min(rawRiskNotional, maxNotionalCap);
  } else {
    calculatedNotional = Math.min(Number(profile.fixed_notional_usdt), maxNotionalCap);
  }

  const rawQuantity = calculatedNotional / entry;
  const quantity = floorToStep(rawQuantity, step);
  const numericQuantity = Number(quantity);
  const roundedNotional = numericQuantity * Math.min(entry, markPrice);
  const orderNotionalAtEntry = numericQuantity * entry;

  // Defensive skip logic: never expand orders beyond risk ceilings to meet exchange minimums
  if (numericQuantity < minQty || roundedNotional < minNotional) {
    throw new BinanceFuturesError(
      `Calculated order quantity (${numericQuantity}) or notional (${roundedNotional.toFixed(2)} USDT) does not meet Binance minimums (minQty: ${minQty}, minNotional: ${minNotional} USDT) within the risk ceiling (${maxNotionalCap} USDT). Trade safely skipped.`,
      422,
    );
  }
  if (numericQuantity > maxQty || orderNotionalAtEntry > maxNotionalCap * 1.05) {
    throw new BinanceFuturesError(
      `Calculated order quantity (${numericQuantity}) or notional (${orderNotionalAtEntry.toFixed(2)} USDT) exceeds maximum limits (maxQty: ${maxQty}, maxNotional: ${maxNotionalCap} USDT). Trade skipped.`,
      422,
    );
  }
  // Margin requirement is order notional divided by effective leverage
  const requiredMargin = orderNotionalAtEntry / effectiveLeverage;
  if (!Number.isFinite(available) || requiredMargin > available) {
    throw new BinanceFuturesError(`Available Futures balance (${available.toFixed(2)} USDT) is insufficient for required margin (${requiredMargin.toFixed(2)} USDT) at ${effectiveLeverage}x leverage.`, 422);
  }

  // Check total open positions limit across symbols using the customer's authoritative limit
  const openPositionsRaw: unknown = await adapter.request('GET', '/fapi/v3/positionRisk');
  const allPositions = z.array(z.object({
    symbol: z.string(),
    positionAmt: z.string().regex(/^-?\d+(?:\.\d+)?$/),
  })).safeParse(openPositionsRaw);
  if (allPositions.success) {
    const activeCount = allPositions.data.filter((p) => Number(p.positionAmt) !== 0).length;
    const maxAllowedPositions = profile.max_open_positions ?? 10;
    if (activeCount >= maxAllowedPositions) {
      throw new BinanceFuturesError(`Maximum open positions limit reached (${activeCount}/${maxAllowedPositions}). Trade skipped.`, 409);
    }
  }

  // Adaptive Smart Protection & Smart Entry Filters
  let calculatedStop = stop;
  let calculatedTp1 = Number(signal.tp1);
  let calculatedTp2 = Number(signal.tp2);
  let calculatedTp3 = Number(signal.tp3 || signal.tp2);

  if (profile.adaptive_protection_enabled !== false) {
    try {
      const klinesRaw: unknown = await adapter.request('GET', '/fapi/v1/klines', {
        symbol: signal.symbol,
        interval: '1m',
        limit: '50',
      });
      if (Array.isArray(klinesRaw) && klinesRaw.length >= 20) {
        const candles: MarketCandle[] = klinesRaw.map((k: unknown) => {
          const item = k as Array<string | number>;
          return {
            openTime: Number(item[0]),
            open: Number(item[1]),
            high: Number(item[2]),
            low: Number(item[3]),
            close: Number(item[4]),
            volume: Number(item[5]),
            closeTime: Number(item[6]),
          };
        });

        const filterEval = validateSmartEntryFilters({
          candles,
          side: signal.side,
        });
        if (!filterEval.passed) {
          throw new BinanceFuturesError(
            `Smart entry filter rejected setup: ${filterEval.reasons.join(', ')}`,
            422,
          );
        }

        const adaptiveMode = profile.sl_mode || 'ADAPTIVE_SMART';
        const adaptive = computeAdaptiveProtection({
          candles,
          side: signal.side,
          entryPrice: entry,
          baselineStop: stop,
          baselineTp1: Number(signal.tp1),
          baselineTp2: Number(signal.tp2),
          baselineTp3: Number(signal.tp3 || signal.tp2),
          mode: adaptiveMode,
          tickSize: tick,
        });

        if (!adaptive.isValid) {
          throw new BinanceFuturesError(
            `Adaptive protection rejected setup: ${adaptive.rejectionReason}`,
            422,
          );
        }

        calculatedStop = adaptive.stopLoss;
        calculatedTp1 = adaptive.tp1;
        calculatedTp2 = adaptive.tp2;
        calculatedTp3 = adaptive.tp3;
      }
    } catch (klineErr) {
      if (klineErr instanceof BinanceFuturesError) throw klineErr;
      console.warn('[computeOrder] Adaptive protection kline warning, falling back to baseline:', klineErr);
    }
  }

  const stopPrice = signal.side === 'LONG' ? ceilToStep(calculatedStop, tick) : floorToStep(calculatedStop, tick);
  const targetPrice = signal.side === 'LONG' ? floorToStep(calculatedTp3, tick) : ceilToStep(calculatedTp3, tick);
  const tp1Price = signal.side === 'LONG' ? floorToStep(calculatedTp1, tick) : ceilToStep(calculatedTp1, tick);
  const tp2Price = signal.side === 'LONG' ? floorToStep(calculatedTp2, tick) : ceilToStep(calculatedTp2, tick);

  if (
    signal.side === 'LONG'
      ? !(Number(stopPrice) < markPrice && markPrice < Number(targetPrice))
      : !(Number(targetPrice) < markPrice && markPrice < Number(stopPrice))
  ) {
    throw new BinanceFuturesError('Rounded stop and take-profit triggers must remain on the correct side of the current mark price.', 422);
  }
  return {
    settings: profile,
    info,
    adapter,
    quantity,
    notionalUsdt: orderNotionalAtEntry.toFixed(8),
    leverage: effectiveLeverage,
    markPrice: markPrice.toString(),
    stopPrice,
    targetPrice,
    tp1Price,
    tp2Price,
  };
}

async function updateExecution(
  id: string,
  userId: number,
  strategy: 'STANDARD' | 'HIGH_RISK_SCALPING',
  environment: TradingEnvironment,
  status: string,
  fields: {
    fillPrice?: string;
    exitFillPrice?: string;
    commissionUsdt?: number;
    orderId?: string;
    tpOrderId?: string;
    slOrderId?: string;
    trailingOrderId?: string;
    exitClientOrderId?: string;
    error?: string;
  },
  reconcileLockToken?: string,
) {
  const result = await query<{ id: string }>(
    `UPDATE public.trade_executions
        SET execution_status = $2::TEXT,
            actual_fill_price = COALESCE($3::NUMERIC, actual_fill_price),
            exit_fill_price = COALESCE($13::NUMERIC, exit_fill_price),
            commission_usdt = COALESCE($14::NUMERIC, commission_usdt),
            binance_order_id = COALESCE($4, binance_order_id),
            tp_order_id = COALESCE($5, tp_order_id),
            sl_order_id = COALESCE($6, sl_order_id),
            trailing_order_id = COALESCE($7, trailing_order_id),
            exit_client_order_id = COALESCE($15, exit_client_order_id),
            protection_status = CASE
              WHEN $2::TEXT = 'PROTECTED' THEN 'PROTECTED'
              WHEN $2::TEXT = 'PROTECTION_FAILED' THEN 'FAILED'
              WHEN $2::TEXT = 'CLOSED' THEN 'CLOSED'
              ELSE protection_status
            END,
            reconciliation_status = CASE
              WHEN $2::TEXT = 'CLOSED' AND execution_status <> 'CLOSED' THEN 'PENDING'
              ELSE reconciliation_status
            END,
            closed_at = CASE WHEN $2::TEXT = 'CLOSED' THEN COALESCE(closed_at, NOW()) ELSE closed_at END,
            last_reconciled_at = CASE WHEN $12::UUID IS NOT NULL THEN NOW() ELSE last_reconciled_at END,
            error_message = $8, updated_at = NOW()
      WHERE id = $1 AND user_id = $9 AND strategy = $10 AND exchange = 'BINANCE' AND environment = $11
        AND ($12::UUID IS NULL OR reconcile_lock_token = $12::UUID)
      RETURNING id::TEXT`,
    [
      id, status, fields.fillPrice ?? null, fields.orderId ?? null, fields.tpOrderId ?? null,
      fields.slOrderId ?? null, fields.trailingOrderId ?? null, fields.error ?? null,
      userId, strategy, environment, reconcileLockToken ?? null,
      fields.exitFillPrice ?? null, fields.commissionUsdt ?? null, fields.exitClientOrderId ?? null,
    ],
  );
  if (!result.rows[0]) throw new BinanceFuturesError('Execution record scope changed; lifecycle update was not applied.', 409);
}

async function assertEmergencyStopClear(userId: number, environment: TradingEnvironment) {
  const result = await query<{ stopped: boolean }>(
    `SELECT CASE WHEN $2::TEXT = 'DEMO' THEN demo_kill_switch_enabled ELSE live_kill_switch_enabled END AS stopped
       FROM public.user_trading_settings WHERE user_id = $1`,
    [userId, environment],
  );
  if (result.rows[0]?.stopped) {
    try {
      assertEmergencyStopInactive(result.rows[0].stopped, environment);
    } catch (error) {
      throw new BinanceFuturesError(
        `${error instanceof Error ? error.message : 'Emergency stop is active.'} Existing exchange protection is left untouched.`,
        409,
      );
    }
  }
}

export async function previewSignalOrder(userId: number, signalId: string, environment: TradingEnvironment) {
  const signal = await getSignal(signalId);
  const strategy = strategyForSignal(signal.scanner_type);
  const profiles = await getStrategyProfiles(userId);
  const profile = profiles.find((row) => row.strategy === strategy);
  if (!profile) throw new BinanceFuturesError(`${strategy} profile is not configured.`, 409);
  assertSignalStrategy(signal.scanner_type, profile.strategy);
  if (profile.exchange !== 'BINANCE' || profile.environment !== environment) {
    throw new BinanceFuturesError('The selected exchange and environment must match this signal’s strategy profile.', 409);
  }
  const prepared = await computeOrder(signal, userId, environment, profile);
  const executionMode = profile.execution_mode;
  const canExecute = environment === 'DEMO' && tradingExecutionGate('DEMO');
  return {
    strategy,
    exchange: profile.exchange,
    environment,
    symbol: signal.symbol,
    side: signal.side,
    referenceEntryPrice: signal.entry_price,
    currentMarkPrice: prepared.markPrice,
    quantity: prepared.quantity,
    notionalUsdt: prepared.notionalUsdt,
    leverage: prepared.leverage,
    stopLoss: prepared.stopPrice,
    takeProfit: prepared.targetPrice,
    executionMode,
    protectionPolicy: 'Initial Stop Loss; TP1/TP2 retain full size; TP3 is the full-position close.',
    canExecute,
    executionBlockReason: canExecute
      ? null
      : 'Execution is locked until Demo deployment gates or explicit environment authorization are active.',
  };
}

type ExecutionConfirmation = {
  environment: TradingEnvironment;
  referenceEntryPrice: string;
  currentMarkPrice: string;
  quantity: string;
  notionalUsdt: string;
  leverage: number;
  stopLoss: string;
  takeProfit: string;
};

export async function executeSignal(
  userId: number,
  signalId: string,
  environment: TradingEnvironment,
  mode: 'CONFIRM' | 'AUTOMATIC',
  confirmation?: ExecutionConfirmation,
) {
  if (environment === 'DEMO' && mode === 'AUTOMATIC' && !isStagingDemoAutoEntryEnabled()) {
    throw new BinanceFuturesError('Automatic Demo entries are paused on Staging pending safety acceptance.', 423);
  }
  if (!tradingExecutionGate(environment)) throw new BinanceFuturesError('Order placement is locked until this environment is verified and explicitly authorized by the deployment operator.', 403);
  if (environment === 'LIVE') {
    const signalForPolicy = await getSignal(signalId);
    await assertLiveAccess(userId, environment, mode, signalForPolicy.scanner_type === 'HIGH_RISK' ? 'HIGH_RISK' : 'STANDARD');
  }
  await assertEmergencyStopClear(userId, environment);
  const signal = await getSignal(signalId, environment === 'DEMO' && mode === 'AUTOMATIC');
  const strategy = strategyForSignal(signal.scanner_type);
  assertSignalStrategy(signal.scanner_type, strategy);
  const profile = await requireExecutableStrategy(userId, strategy, 'BINANCE', environment, mode);
  const prepared = await computeOrder(signal, userId, environment, profile);
  if (mode === 'CONFIRM' && (
    !confirmation ||
    confirmation.environment !== environment ||
    confirmation.referenceEntryPrice !== signal.entry_price ||
    confirmation.currentMarkPrice !== prepared.markPrice ||
    confirmation.quantity !== prepared.quantity ||
    confirmation.notionalUsdt !== prepared.notionalUsdt ||
    confirmation.leverage !== prepared.leverage ||
    confirmation.stopLoss !== prepared.stopPrice ||
    confirmation.takeProfit !== prepared.targetPrice
  )) {
    throw new BinanceFuturesError('The order preview changed. Review a new preview before confirming.', 409);
  }
  const clientOrderId = `${environment === 'DEMO' ? 'ed' : 'el'}${randomUUID().replaceAll('-', '')}`.slice(0, 36);
  const stopClientAlgoId = `ehs${randomUUID().replaceAll('-', '')}`.slice(0, 36);
  const targetClientAlgoId = `eht${randomUUID().replaceAll('-', '')}`.slice(0, 36);
  const trailingClientAlgoId = `etr${randomUUID().replaceAll('-', '')}`.slice(0, 36);
  const insertSql = `INSERT INTO public.trade_executions (
       user_id, signal_id, exchange, environment, strategy, symbol, side, entry_price, quantity, notional_usdt,
       leverage, stop_loss, take_profit, tp1_price, tp2_price, tp3_price, trailing_percent,
       protection_status, client_order_id, sl_client_algo_id, tp_client_algo_id,
       trailing_client_algo_id, execution_status, execution_mode, user_confirmed_at
     ) VALUES ($1, $2, 'BINANCE', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 1,
               'PENDING', $16, $17, $18, $19, 'EXECUTING', $20::TEXT,
               CASE WHEN $20::TEXT = 'CONFIRM' THEN NOW() ELSE NULL END)
     ON CONFLICT (user_id, signal_id, exchange, environment) DO NOTHING
     RETURNING id::TEXT`;
  const insertValues = [
      userId, signal.id, environment, strategy, signal.symbol, signal.side, signal.entry_price, prepared.quantity,
      prepared.notionalUsdt, prepared.leverage, prepared.stopPrice, prepared.targetPrice,
      prepared.tp1Price ?? signal.tp1, prepared.tp2Price ?? signal.tp2, prepared.targetPrice ?? signal.tp3, clientOrderId, stopClientAlgoId, targetClientAlgoId,
      trailingClientAlgoId, mode,
  ];
  const inserted = environment === 'LIVE' ? await (async () => {
    const observedAt = Date.now();
    const balance = await getFuturesBalance(userId, 'LIVE');
    const [account, mark] = await Promise.all([
      assertStrategyRiskLimits(prepared.adapter, profile, Number(balance.walletBalance)),
      getMarkPrice(prepared.adapter, signal.symbol),
    ]);
    const access = await assertLiveAccess(userId, 'LIVE', mode, signal.scanner_type);
    if (!access) throw new BinanceFuturesError('Live authorization is required.', 403);
    const notional = Math.max(Number(prepared.notionalUsdt), mark * Number(prepared.quantity));
    assertLiveOrderSize(access, {
      leverage: prepared.leverage, notional, quantity: Number(prepared.quantity), mark,
      stop: Number(prepared.stopPrice), wallet: Number(balance.walletBalance),
    });
    // Keep the conservative amount in the existing durable reservation.
    insertValues[8] = notional.toFixed(8);
    return withLiveRiskReservation(userId, {
      observedAt, positions: account.positions, availableMargin: Number(balance.availableBalance),
      dailyPnl: account.netRealized,
      order: { symbol: signal.symbol, notional, margin: notional / prepared.leverage },
    }, (client) => client.query<{ id: string }>(insertSql, insertValues));
  })() : await (async () => {
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`demo-exec:${userId}`]);
      const openRows = await client.query<{ cnt: number; total_notional: number }>(
        `SELECT COUNT(*)::int AS cnt,
                COALESCE(SUM(notional_usdt), 0)::float8 AS total_notional
           FROM public.trade_executions
          WHERE user_id = $1
            AND environment = $2
            AND closed_at IS NULL
            AND execution_status IN ('EXECUTING', 'OPEN', 'ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')`,
        [userId, environment],
      );
      if ((openRows.rows[0]?.cnt ?? 0) >= MAX_COMBINED_OPEN_POSITIONS) {
        throw new BinanceFuturesError('MAX_OPEN_POSITIONS: The account has reached the maximum combined concurrent open or in-flight Demo position limit (5).', 409);
      }
      if ((openRows.rows[0]?.total_notional ?? 0) + Number(prepared.notionalUsdt) > MAX_COMBINED_OPEN_NOTIONAL_USDT) {
        throw new BinanceFuturesError(`MAX_COMBINED_EXPOSURE: Combined Demo open exposure ($${MAX_COMBINED_OPEN_NOTIONAL_USDT} max) would be exceeded.`, 409);
      }
      const strategyOpenRows = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
           FROM public.trade_executions
          WHERE user_id = $1
            AND environment = $2
            AND strategy = $3
            AND closed_at IS NULL
            AND execution_status IN ('EXECUTING', 'OPEN', 'ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')`,
        [userId, environment, strategy],
      );
      const strategyLimit = maxOpenPositionsForStrategy(strategy, profile.max_open_positions);
      if ((strategyOpenRows.rows[0]?.cnt ?? 0) >= strategyLimit) {
        throw new BinanceFuturesError(`MAX_OPEN_POSITIONS: ${strategy} has reached its maximum concurrent open Demo position limit (${strategyLimit}).`, 409);
      }
      const dailyRows = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
           FROM public.trade_executions
          WHERE user_id = $1
            AND environment = $2
            AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC')
            AND execution_status IN ('EXECUTING', 'PENDING', 'OPEN', 'ENTRY_FILLED', 'PROTECTED', 'CLOSED', 'PROTECTION_FAILED')`,
        [userId, environment],
      );
      if ((dailyRows.rows[0]?.cnt ?? 0) >= MAX_DAILY_DEMO_EXECUTIONS) {
        throw new BinanceFuturesError(`DAILY_EXECUTION_CAP: Daily Demo execution cap (${MAX_DAILY_DEMO_EXECUTIONS}/day) reached.`, 409);
      }
      const res = await client.query<{ id: string }>(insertSql, insertValues);
      await client.query('COMMIT');
      return res;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  })();
  const executionId = inserted.rows[0]?.id;
  if (!executionId) throw new BinanceFuturesError('This signal already has an execution record and cannot be submitted again.', 409);

  const adapter = prepared.adapter;
  const entrySide = signal.side === 'LONG' ? 'BUY' : 'SELL';
  let orderId: string | undefined;
  let filledQuantity = 0;
  let stopOrderId: string | undefined;
  let targetOrderId: string | undefined;
  let trailingOrderId: string | undefined;
  let stopOrderAttempted = false;
  let targetOrderAttempted = false;
  let trailingOrderAttempted = false;
  try {
    const positionMode = await adapter.request<unknown>('GET', '/fapi/v1/positionSide/dual');
    if (z.object({ dualSidePosition: z.boolean() }).parse(positionMode).dualSidePosition) {
      throw new BinanceFuturesError('Hedge Mode is not supported. Switch Binance Futures to One-Way Mode before trading.', 422);
    }

    const positions = await adapter.request<unknown>('GET', '/fapi/v3/positionRisk', { symbol: signal.symbol });
    const positionRows = z.array(z.object({ symbol: z.string(), positionAmt: z.string() })).parse(positions);
    if (positionRows.some((position) => position.symbol === signal.symbol && Number(position.positionAmt) !== 0)) {
      throw new BinanceFuturesError('An open position already exists for this pair.', 409);
    }
    const openOrders = await adapter.request<unknown>('GET', '/fapi/v1/openOrders', { symbol: signal.symbol });
    if (!Array.isArray(openOrders) || openOrders.length > 0) {
      throw new BinanceFuturesError('Existing open orders must be reviewed before trading this pair.', 409);
    }
    const openAlgoOrders = await adapter.request<unknown>('GET', '/fapi/v1/openAlgoOrders', { symbol: signal.symbol });
    if (!Array.isArray(openAlgoOrders) || openAlgoOrders.length > 0) {
      throw new BinanceFuturesError('Existing conditional orders must be reviewed before trading this pair.', 409);
    }

    const leverageSchema = z.object({ leverage: z.number().int().positive() });
    if (environment === 'LIVE') {
      const configuration = z.array(leverageSchema.extend({ symbol: z.string() })).parse(
        await adapter.request('GET', '/fapi/v1/symbolConfig', { symbol: signal.symbol }),
      );
      const symbolConfig = configuration.find((item) => item.symbol === signal.symbol);
      if (symbolConfig?.leverage !== prepared.leverage) {
        throw new BinanceFuturesError('Configure the approved leverage on Binance before submitting this Live entry.', 409);
      }
    } else {
      const leverage = await adapter.request(
        'POST', '/fapi/v1/leverage', { symbol: signal.symbol, leverage: String(prepared.leverage) },
      );
      if (leverageSchema.parse(leverage).leverage !== prepared.leverage) {
        throw new BinanceFuturesError('Binance did not confirm the requested leverage.');
      }
    }

    const [currentSignal, currentProfile] = await Promise.all([
      getSignal(signalId, environment === 'DEMO' && mode === 'AUTOMATIC'),
      requireExecutableStrategy(userId, strategy, 'BINANCE', environment, mode),
    ]);
    if (
      currentSignal.signal_key !== signal.signal_key ||
      new Date(currentProfile.updated_at).getTime() !== new Date(profile.updated_at).getTime()
    ) {
      throw new BinanceFuturesError('Signal or trading authorization changed before order placement. No order was submitted.', 409);
    }
    const observedAt = Date.now();
    const dispatchBalance = await getFuturesBalance(userId, environment);
    const account = await assertStrategyRiskLimits(adapter, currentProfile, Number(dispatchBalance.walletBalance));
    if (environment === 'LIVE') {
      const mark = await getMarkPrice(adapter, signal.symbol);
      const access = await assertLiveAccess(userId, 'LIVE', mode, signal.scanner_type);
      if (!access) throw new BinanceFuturesError('Live authorization is required.', 403);
      assertLiveOrderSize(access, {
        leverage: prepared.leverage, notional: Number(prepared.notionalUsdt),
        quantity: Number(prepared.quantity), mark, stop: Number(prepared.stopPrice),
        wallet: Number(dispatchBalance.walletBalance),
      });
      const notional = Number(insertValues[8]);
      if (mark * Number(prepared.quantity) > notional ||
          (signal.side === 'LONG' ? Number(prepared.stopPrice) >= mark : Number(prepared.stopPrice) <= mark)) {
        throw new BinanceFuturesError('Live entry moved outside its risk reservation.', 409);
      }
      await withLiveRiskReservation(userId, {
        observedAt, positions: account.positions, dailyPnl: account.netRealized,
        availableMargin: Number(dispatchBalance.availableBalance),
        order: { symbol: signal.symbol, notional, margin: notional / prepared.leverage },
      }, async () => undefined, executionId);
      await assertEmergencyStopClear(userId, 'LIVE');
      await assertLiveAccess(userId, 'LIVE', mode, signal.scanner_type);
    } else {
      await assertMarkPriceInEntryRange(adapter, currentSignal, prepared.stopPrice, prepared.targetPrice);
    }

    let order: unknown;
    try {
      order = await adapter.request(
        'POST', '/fapi/v1/order',
        {
          symbol: signal.symbol,
          side: entrySide,
          type: 'MARKET',
          quantity: prepared.quantity,
          newClientOrderId: clientOrderId,
          newOrderRespType: 'RESULT',
        },
      );
    } catch (orderError) {
      try {
        order = await adapter.request(
          'GET', '/fapi/v1/order',
          { symbol: signal.symbol, origClientOrderId: clientOrderId },
        );
      } catch {
        await updateExecution(executionId, userId, strategy, environment, 'PROTECTION_FAILED', {
          error: 'Entry order outcome is unknown. The system did not retry; check Binance order history before taking action.',
        });
        return { id: executionId, status: 'PROTECTION_FAILED' as const };
      }
      if (!order) throw orderError;
    }
    const orderSchema = z.object({
      orderId: z.union([z.number(), z.string()]),
      status: z.string(),
      executedQty: z.string(),
      avgPrice: z.string().optional(),
      cumQuote: z.string().optional(),
    });
    let filledOrder = orderSchema.safeParse(order);
    if (!filledOrder.success) {
      try {
        const reconciled: unknown = await adapter.request(
          'GET', '/fapi/v1/order',
          { symbol: signal.symbol, origClientOrderId: clientOrderId },
        );
        filledOrder = orderSchema.safeParse(reconciled);
      } catch {
        await updateExecution(executionId, userId, strategy, environment, 'PROTECTION_FAILED', {
          error: 'Binance accepted or returned an unrecognized entry response. The system did not retry; reconcile by client order ID before taking action.',
        });
        return { id: executionId, status: 'PROTECTION_FAILED' as const };
      }
    }
    if (!filledOrder.success) {
      await updateExecution(executionId, userId, strategy, environment, 'PROTECTION_FAILED', {
        error: 'Entry order response could not be reconciled. The system did not retry; check Binance order history using the recorded client order ID.',
      });
      return { id: executionId, status: 'PROTECTION_FAILED' as const };
    }
    const orderDetails = filledOrder.data;
    filledQuantity = Number(numericString(orderDetails.executedQty));
    if (orderDetails.status !== 'FILLED' || filledQuantity <= 0) {
      if (['NEW', 'PARTIALLY_FILLED'].includes(orderDetails.status)) {
        try {
          const cancelled: unknown = await adapter.request(
            'DELETE', '/fapi/v1/order',
            { symbol: signal.symbol, orderId: String(orderDetails.orderId) },
          );
          if (z.object({ status: z.string() }).parse(cancelled).status !== 'CANCELED') {
            await updateExecution(executionId, userId, strategy, environment, 'PROTECTION_FAILED', {
              orderId: String(orderDetails.orderId),
              error: `Entry order remains in an unconfirmed state (${orderDetails.status}); check Binance immediately.`,
            });
            return { id: executionId, status: 'PROTECTION_FAILED' as const };
          }
        } catch (cancelError) {
          await updateExecution(executionId, userId, strategy, environment, 'PROTECTION_FAILED', {
            orderId: String(orderDetails.orderId),
            error: `Could not confirm cancellation of the unfilled entry quantity: ${cancelError instanceof Error ? cancelError.message : 'Binance cancellation failed.'}`,
          });
          return { id: executionId, status: 'PROTECTION_FAILED' as const };
        }
      }
      if (filledQuantity > 0) {
        const partialFillPrice = orderDetails.avgPrice && Number(orderDetails.avgPrice) > 0
          ? numericString(orderDetails.avgPrice)
          : (Number(orderDetails.cumQuote ?? 0) / filledQuantity).toString();
        orderId = String(orderDetails.orderId);
        await updateExecution(executionId, userId, strategy, environment, 'ENTRY_FILLED', {
          fillPrice: partialFillPrice,
          orderId,
        });
        throw new BinanceFuturesError(`Entry order was only partially filled (${orderDetails.status}); the partial position will be closed.`, 502);
      }
      await updateExecution(executionId, userId, strategy, environment, 'FAILED', {
        orderId: String(orderDetails.orderId),
        error: `Entry order was not fully filled (status: ${orderDetails.status}).`,
      });
      return { id: executionId, status: 'FAILED' as const };
    }
    const actualFill = await resolveActualFill(
      adapter,
      signal.symbol,
      String(orderDetails.orderId),
      clientOrderId,
    );
    const fillPrice = actualFill.fillPrice;
    orderId = String(orderDetails.orderId);
    await updateExecution(executionId, userId, strategy, environment, 'ENTRY_FILLED', {
      fillPrice,
      orderId,
      commissionUsdt: actualFill.commissionUsdt,
    });

    const tickSize = filterValue(prepared.info, 'PRICE_FILTER', 'tickSize');
    if (!tickSize) throw new BinanceFuturesError('Binance returned no price tick for the trailing activation level.');
    const lifecycleScope: Extract<ExecutionScope, { kind: 'CUSTOMER' }> = {
      kind: 'CUSTOMER',
      userId,
      strategy,
      environment,
      executionId,
    };
    const lifecycle = createCustomerBinanceLifecycle(
      adapter,
      lifecycleScope,
      mode,
      { stop: stopClientAlgoId, tp3: targetClientAlgoId, trailing: trailingClientAlgoId },
      prepared.markPrice,
      (kind) => {
        if (kind === 'STOP') stopOrderAttempted = true;
        if (kind === 'TP3') targetOrderAttempted = true;
        if (kind === 'TRAILING') trailingOrderAttempted = true;
      },
    );
    const protection = await lifecycle.protectOpenedPosition(lifecycleScope, {
      symbol: signal.symbol,
      direction: signal.side,
      quantity: numericString(orderDetails.executedQty),
      stopPrice: prepared.stopPrice,
      tp2Price: prepared.tp2Price ?? signal.tp2,
      tp3Price: prepared.targetPrice,
      tp1Price: prepared.tp1Price ?? signal.tp1,
      tickSize,
    });
    stopOrderId = protection.stopAlgoId;
    targetOrderId = protection.tp3AlgoId;
    trailingOrderId = protection.trailingAlgoId;
    await publishExecutionNotification({
      userId,
      signalId: signal.id,
      eventType: 'CONFIRMED_DEMO_EXECUTION',
      symbol: signal.symbol,
      side: signal.side,
      price: fillPrice,
      message: `Demo trade executed: ${signal.symbol} ${signal.side} filled at ${fillPrice}`,
      metadata: {
        quantity: numericString(orderDetails.executedQty),
        orderId,
        stopOrderId,
        targetOrderId,
        trailingOrderId,
      },
    });
    return { id: executionId, status: 'PROTECTED' as const };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Trade execution failed.';
    if (filledQuantity > 0) {
      let emergencyError: string | null = null;
      let flatConfirmed = false;
      const protectiveOrders = [
        ...(stopOrderAttempted ? [{ algoId: stopOrderId, clientAlgoId: stopClientAlgoId }] : []),
        ...(targetOrderAttempted ? [{ algoId: targetOrderId, clientAlgoId: targetClientAlgoId }] : []),
        ...(trailingOrderAttempted ? [{ algoId: trailingOrderId, clientAlgoId: trailingClientAlgoId }] : []),
      ];
      const emergencyCloseClientOrderId = `ec${executionId}`.slice(0, 36);
      try {
        const closeResult = await closePositionAndVerify(createBinanceProtectionExchange(adapter), {
          symbol: signal.symbol,
          positionSide: signal.side,
          clientOrderId: emergencyCloseClientOrderId,
        });
        flatConfirmed = closeResult.closed;
        if (!closeResult.closed) emergencyError = `${closeResult.reason} Existing protection was retained.`;
      } catch (flattenError) {
        emergencyError = `${flattenError instanceof Error ? flattenError.message : 'Emergency close could not be reconciled.'} Existing protective orders were retained.`;
      }
      if (flatConfirmed) {
        try {
          await cancelProtectionAfterFlat(
            createBinanceProtectionExchange(adapter),
            signal.symbol,
            protectiveOrders.flatMap((order) => [order.algoId, order.clientAlgoId]).filter((id): id is string => Boolean(id)),
          );
        } catch (cancelError) {
          emergencyError = `Position is flat, but obsolete protective orders could not be confirmed cancelled: ${cancelError instanceof Error ? cancelError.message : 'Binance cancellation failed.'}`;
        }
      }
      const recoveryStatus = flatConfirmed ? 'CLOSED' : 'PROTECTION_FAILED';
      await updateExecution(executionId, userId, strategy, environment, recoveryStatus, {
        orderId,
        slOrderId: stopOrderId,
        tpOrderId: targetOrderId,
        trailingOrderId,
        exitClientOrderId: emergencyCloseClientOrderId,
        error: `${message} ${emergencyError ?? (flatConfirmed ? 'Emergency close was confirmed by Binance position state; obsolete protective orders were cancelled.' : 'Emergency recovery did not confirm a flat position.')}`,
      });
      return { id: executionId, status: recoveryStatus as 'CLOSED' | 'PROTECTION_FAILED' };
    }
    await updateExecution(executionId, userId, strategy, environment, 'FAILED', { orderId, error: message });
    await publishExecutionNotification({
      userId,
      signalId: signal.id,
      eventType: 'EXCHANGE_FAILURE',
      symbol: signal.symbol,
      side: signal.side,
      message: `Trade execution failed: ${message}`,
      metadata: { error: message },
    });
    if (error instanceof BinanceFuturesError) throw error;
    throw new BinanceFuturesError(message);
  }
}

export async function reconcileBinanceDemoProtection(limit = 10) {
  return reconcileBinanceProtection('DEMO', limit);
}

export async function reconcileBinanceLiveProtection(limit = 10) {
  if (!isLiveProtectionReconciliationEnabled()) {
    throw new BinanceFuturesError('Live protection reconciliation is disabled.', 403);
  }
  // Existing positions remain eligible for protection after entry permissions are revoked.
  return reconcileBinanceProtection('LIVE', limit);
}

async function reconcileBinanceProtection(environment: TradingEnvironment, limit: number) {
  await assertStrategySchemaReady();
  const pending = await query<{
    id: string;
    user_id: number;
    strategy: 'STANDARD' | 'HIGH_RISK_SCALPING';
    symbol: string;
    side: 'LONG' | 'SHORT';
    execution_status: string;
    client_order_id: string;
    quantity: string;
    stop_loss: string;
    take_profit: string;
    tp1_price: string;
    tp2_price: string;
    tp3_price: string;
    sl_order_id: string | null;
    tp_order_id: string | null;
    trailing_order_id: string | null;
    sl_client_algo_id: string | null;
    tp_client_algo_id: string | null;
    trailing_client_algo_id: string | null;
    progressive_sl_order_id: string | null;
    progressive_sl_client_algo_id: string | null;
    exit_client_order_id: string | null;
  }>(
    `    SELECT id::TEXT, user_id, strategy, symbol, side, execution_status, client_order_id,
           quantity::TEXT, stop_loss::TEXT, take_profit::TEXT,
           tp1_price::TEXT, tp2_price::TEXT, tp3_price::TEXT,
           COALESCE(progressive_sl_order_id, sl_order_id) AS sl_order_id,
           tp_order_id, trailing_order_id,
           COALESCE(progressive_sl_client_algo_id, sl_client_algo_id) AS sl_client_algo_id,
           tp_client_algo_id, trailing_client_algo_id,
           progressive_sl_order_id, progressive_sl_client_algo_id,
           exit_client_order_id
       FROM public.trade_executions
      WHERE exchange = 'BINANCE' AND environment = $2
        AND execution_status IN ('EXECUTING', 'ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')
        AND (reconcile_lock_until IS NULL OR reconcile_lock_until < NOW())
      ORDER BY created_at
      LIMIT $1`,
    [Math.max(1, Math.min(25, Math.trunc(limit))), environment],
  );
  const results: Array<{ id: string; status: string; message?: string }> = [];
  for (const execution of pending.rows) {
    const lockToken = randomUUID();
    const claimed = await query<{ id: string }>(
      `UPDATE public.trade_executions
          SET reconcile_lock_until = NOW() + INTERVAL '75 seconds',
              reconcile_lock_token = $2::UUID
        WHERE id = $1 AND user_id = $3 AND strategy = $4
          AND exchange = 'BINANCE' AND environment = $5
          AND (reconcile_lock_until IS NULL OR reconcile_lock_until < NOW())
        RETURNING id::TEXT`,
      [execution.id, lockToken, execution.user_id, execution.strategy, environment],
    );
    if (!claimed.rows[0]) continue;

    try {
      const adapter = await createBinanceEnvironmentAdapter(execution.user_id, environment);
      const protection = createBinanceProtectionExchange(adapter);
      let entryFullyFilled = execution.execution_status !== 'EXECUTING';
      let recoveredLiveFill: { quantity: string; averagePrice: string; orderId: string } | null = null;
      if (execution.execution_status === 'EXECUTING') {
        let entryRaw: unknown = await adapter.request('GET', '/fapi/v1/order', {
          symbol: execution.symbol,
          origClientOrderId: execution.client_order_id,
        });
        const entrySchema = z.object({
          orderId: z.union([z.number(), z.string()]),
          status: z.string(),
          executedQty: z.string().regex(/^\d+(?:\.\d+)?$/).optional(),
          avgPrice: z.string().regex(/^\d+(?:\.\d+)?$/).optional(),
        });
        let entryOrder = entrySchema.parse(entryRaw);
        if (entryOrder.status === 'NEW' || entryOrder.status === 'PARTIALLY_FILLED') {
          try {
            await adapter.request('DELETE', '/fapi/v1/order', {
              symbol: execution.symbol,
              orderId: String(entryOrder.orderId),
            });
          } catch {
            // Read the original order state before deciding whether more entry quantity can fill.
          }
          entryRaw = await adapter.request('GET', '/fapi/v1/order', {
            symbol: execution.symbol,
            origClientOrderId: execution.client_order_id,
          });
          entryOrder = entrySchema.parse(entryRaw);
          if (entryOrder.status === 'NEW' || entryOrder.status === 'PARTIALLY_FILLED') {
            throw new BinanceFuturesError(`Entry order ${execution.client_order_id} remains open after recovery cancellation; no new entry was submitted.`);
          }
        }
        if (!['FILLED', 'CANCELED', 'REJECTED', 'EXPIRED'].includes(entryOrder.status)) {
          throw new BinanceFuturesError(`Entry order ${execution.client_order_id} has unrecognized state ${entryOrder.status}.`);
        }
        entryFullyFilled = entryOrder.status === 'FILLED';
        if (environment === 'LIVE') {
          const quantity = Number(entryOrder.executedQty);
          if (!Number.isFinite(quantity) || quantity < 0 ||
              (entryOrder.status === 'FILLED' && quantity === 0) ||
              quantity > Number(execution.quantity) ||
              (quantity > 0 && !(Number(entryOrder.avgPrice) > 0))) {
            throw new BinanceFuturesError('Live recovery could not verify the terminal entry fill.');
          }
          if (quantity > 0) {
            recoveredLiveFill = {
              quantity: entryOrder.executedQty!,
              averagePrice: entryOrder.avgPrice!,
              orderId: String(entryOrder.orderId),
            };
            entryFullyFilled = true;
          }
        } else if (entryFullyFilled) {
          const entryRecovered = await query(
            `UPDATE public.trade_executions
                SET execution_status = 'ENTRY_FILLED', updated_at = NOW()
              WHERE id = $1 AND user_id = $3 AND strategy = $4
                AND exchange = 'BINANCE' AND environment = $5
                AND reconcile_lock_token = $2::UUID
              RETURNING id::TEXT`,
            [execution.id, lockToken, execution.user_id, execution.strategy, environment],
          );
          if (!entryRecovered.rows[0]) throw new BinanceFuturesError('Execution scope or reconciliation lease changed during entry recovery.', 409);
        }
      }
      const position = await protection.getPosition(execution.symbol);
      const amount = Number(position.amount);
      if (!Number.isFinite(amount)) throw new BinanceFuturesError('Binance returned an invalid position quantity during protection reconciliation.');
      if (recoveredLiveFill) {
        const expected = Number(recoveredLiveFill.quantity) * (execution.side === 'LONG' ? 1 : -1);
        if (amount !== 0 && amount !== expected) {
          throw new BinanceFuturesError('Live position does not match the verified entry fill; protection was retained.');
        }
        const recovered = await query(
          `UPDATE public.trade_executions
              SET execution_status = 'ENTRY_FILLED', quantity = $6::NUMERIC,
                  actual_fill_price = $7::NUMERIC, binance_order_id = $8, updated_at = NOW()
            WHERE id = $1 AND user_id = $3 AND strategy = $4 AND environment = $5
              AND exchange = 'BINANCE' AND reconcile_lock_token = $2::UUID
              AND reconcile_lock_until > NOW()
            RETURNING id::TEXT`,
          [execution.id, lockToken, execution.user_id, execution.strategy, environment,
            recoveredLiveFill.quantity, recoveredLiveFill.averagePrice, recoveredLiveFill.orderId],
        );
        if (!recovered.rows[0]) throw new BinanceFuturesError('Live entry recovery lost its reconciliation lease.', 409);
        execution.quantity = recoveredLiveFill.quantity;
      }

      const protectionIds = [
        execution.sl_order_id,
        execution.progressive_sl_order_id,
        execution.tp_order_id,
        execution.trailing_order_id,
        execution.sl_client_algo_id,
        execution.progressive_sl_client_algo_id,
        execution.tp_client_algo_id,
        execution.trailing_client_algo_id,
      ].filter((value): value is string => Boolean(value));
      if (amount === 0) {
        await cancelProtectionAfterFlat(protection, execution.symbol, protectionIds);
        const closedStatus = entryFullyFilled ? 'CLOSED' : 'FAILED';
        await query(
          `UPDATE public.trade_executions
              SET execution_status = $3::TEXT, protection_status = $4::TEXT,
                  reconciliation_status = CASE WHEN $3::TEXT = 'CLOSED' AND execution_status <> 'CLOSED' THEN 'PENDING' ELSE reconciliation_status END,
                  closed_at = CASE WHEN $3::TEXT = 'CLOSED' THEN COALESCE(closed_at, NOW()) ELSE closed_at END,
                  last_reconciled_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1 AND reconcile_lock_token = $2::UUID`,
          [execution.id, lockToken, closedStatus, entryFullyFilled ? 'CLOSED' : 'FAILED'],
        );
        results.push({ id: execution.id, status: closedStatus });
        continue;
      }

      if (!entryFullyFilled) {
        throw new BinanceFuturesError('The entry order is not confirmed fully filled; an unrelated or partial position will not be managed as this execution.');
      }

      if ((execution.side === 'LONG' && amount < 0) || (execution.side === 'SHORT' && amount > 0)) {
        throw new BinanceFuturesError(`Binance position direction conflicts with the execution (${position.amount}); protection orders were retained.`);
      }

      const markRaw: unknown = await adapter.publicRequest(`/fapi/v1/premiumIndex?symbol=${encodeURIComponent(execution.symbol)}`);
      const parsedMark = z.object({ markPrice: z.string().regex(/^\d+(?:\.\d+)?$/), time: z.number().optional() }).safeParse(markRaw);
      if (!parsedMark.success || Number(parsedMark.data.markPrice) <= 0 ||
          (environment === 'LIVE' && Math.abs(Date.now() - (parsedMark.data.time ?? 0)) > 5000)) {
        throw new BinanceFuturesError('Binance returned an invalid mark price during protection reconciliation.');
      }

      const symbolInfo = await getSymbolInfo(adapter, execution.symbol);
      const tickSize = filterValue(symbolInfo, 'PRICE_FILTER', 'tickSize');
      if (!tickSize) throw new BinanceFuturesError('Binance returned no price tick size for protection reconciliation.');
      const markPrice = parsedMark.data.markPrice;
      const trailingActivationPrice = getTrailingActivationPrice(execution.side, execution.tp1_price, tickSize);
      const scope: Extract<ExecutionScope, { kind: 'CUSTOMER' }> = {
        kind: 'CUSTOMER',
        userId: execution.user_id,
        strategy: execution.strategy,
        environment,
        executionId: execution.id,
      };
      const lifecycleExecution: LifecycleExecution = {
        symbol: execution.symbol,
        direction: execution.side,
        quantity: execution.quantity,
        stopPrice: execution.stop_loss,
        tp2Price: execution.tp2_price,
        tp3Price: execution.tp3_price,
        tp1Price: execution.tp1_price,
        tickSize,
        ...(execution.exit_client_order_id ? { closeClientOrderId: execution.exit_client_order_id } : {}),
      };
      const lifecycle = createCustomerBinanceLifecycle(
        adapter,
        scope,
        'CONFIRM',
        {
          stop: execution.sl_client_algo_id ?? '',
          tp3: execution.tp_client_algo_id ?? '',
          trailing: execution.trailing_client_algo_id ?? '',
        },
        markPrice,
        () => undefined,
        { preclaimedLockToken: lockToken },
      );
      if (environment === 'LIVE' && (recoveredLiveFill || execution.execution_status === 'ENTRY_FILLED') &&
          !execution.sl_order_id && !execution.tp_order_id && !execution.trailing_order_id) {
        if (amount !== Number(execution.quantity) * (execution.side === 'LONG' ? 1 : -1)) {
          throw new BinanceFuturesError('Live protection requires the exact recovered position quantity.');
        }
        if (!execution.sl_client_algo_id || !execution.tp_client_algo_id || !execution.trailing_client_algo_id) {
          throw new BinanceFuturesError('Live recovery is missing stable protection identifiers.');
        }
        const lease = await query(
          `SELECT 1 FROM public.trade_executions WHERE id = $1 AND user_id = $2
            AND exchange = 'BINANCE' AND environment = 'LIVE' AND reconcile_lock_token = $3::UUID
            AND reconcile_lock_until > NOW()`,
          [execution.id, execution.user_id, lockToken],
        );
        if (!lease.rows[0]) throw new BinanceFuturesError('Live protection recovery lost its reconciliation lease.', 409);
        await lifecycle.protectOpenedPosition(scope, lifecycleExecution);
        results.push({ id: execution.id, status: 'PROTECTED' });
        continue;
      }
      const reconciled = await lifecycle.reconcile(scope, lifecycleExecution, {
        tp1Reached: hasReachedTarget(execution.side, markPrice, execution.tp1_price),
        tp2Reached: hasReachedTarget(execution.side, markPrice, execution.tp2_price),
        tp3Reached: hasReachedTarget(execution.side, markPrice, execution.tp3_price),
        trailingActivated: hasReachedTarget(execution.side, markPrice, trailingActivationPrice),
      });
      if (reconciled === 'BUSY') {
        results.push({ id: execution.id, status: 'BUSY' });
      } else if (reconciled === 'CLOSED' || reconciled === 'PROTECTED') {
        results.push({
          id: execution.id,
          status: reconciled === 'CLOSED'
            ? 'CLOSED'
            : hasReachedTarget(execution.side, markPrice, execution.tp2_price)
              ? 'TP2_TRAILING'
              : hasReachedTarget(execution.side, markPrice, execution.tp1_price)
                ? 'TP1_TRAILING'
                : 'PROTECTED',
        });
      } else {
        const message = 'Shared lifecycle could not verify the Binance position and protection state; protection was retained.';
        results.push({ id: execution.id, status: 'PROTECTION_FAILED', message });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Binance protection reconciliation failed.';
      await query(
        `UPDATE public.trade_executions
            SET protection_status = 'FAILED', error_message = $3,
                last_reconciled_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND reconcile_lock_token = $2::UUID`,
        [execution.id, lockToken, message.slice(0, 1000)],
      );
      results.push({ id: execution.id, status: 'FAILED', message });
    } finally {
      await query(
        `UPDATE public.trade_executions
            SET reconcile_lock_until = NULL, reconcile_lock_token = NULL
          WHERE id = $1 AND reconcile_lock_token = $2::UUID`,
        [execution.id, lockToken],
      );
    }
  }
  return { processed: results.length, results };
}

export async function inspectDemoProtectionStatus() {
  const summary = await query<{
    open_count: number;
    protection_failures: number;
    executed_total: number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE execution_status IN ('EXECUTING', 'ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED'))::int AS open_count,
       COUNT(*) FILTER (WHERE protection_status = 'FAILED' OR execution_status = 'PROTECTION_FAILED')::int AS protection_failures,
       COUNT(*) FILTER (WHERE execution_status IN ('EXECUTED', 'ENTRY_FILLED', 'PROTECTED', 'CLOSED'))::int AS executed_total
     FROM public.trade_executions
     WHERE environment = 'DEMO'`,
  );
  return {
    openCount: summary.rows[0]?.open_count ?? 0,
    protectionFailures: summary.rows[0]?.protection_failures ?? 0,
    executedTotal: summary.rows[0]?.executed_total ?? 0,
  };
}

export async function executeMultiExchangeDemo(
  userId: number,
  signalId: string,
  exchange: 'BYBIT' | 'OKX' | 'BITGET' | 'GATE',
  environment: 'DEMO' | 'TESTNET' = exchange === 'GATE' ? 'TESTNET' : 'DEMO',
) {
  const gateEnv: TradingEnvironment = environment === 'TESTNET' ? 'DEMO' : environment;
  if (!isStagingDemoAutoEntryEnabled()) {
    return { status: 'DEMO_AUTO_ENTRIES_PAUSED' };
  }
  if (!tradingExecutionGate(gateEnv)) {
    return { status: 'LIVE_TRADING_DISABLED' };
  }
  await assertEmergencyStopClear(userId, gateEnv);

  const { EXCHANGE_REGISTRY } = await import('./exchanges/registry');
  const definition = EXCHANGE_REGISTRY[exchange];
  if (!definition?.capabilities.marketOrders) {
    return { status: 'UNSUPPORTED_ADAPTER' };
  }
  if (exchange === 'BYBIT') {
    const { isBybitDemoOrderSubmissionEnabled } = await import('./exchanges/demo-order-approval');
    if (!isBybitDemoOrderSubmissionEnabled()) {
      return { status: 'UNSUPPORTED_ADAPTER' };
    }
  }

  const existing = await query<{ id: string }>(
    `SELECT id::TEXT FROM public.trade_executions
      WHERE user_id = $1 AND signal_id = $2 AND exchange = $3 AND environment = $4`,
    [userId, signalId, exchange, environment],
  );
  if (existing.rows[0]) return { id: existing.rows[0].id, status: 'SKIPPED_EXISTING' };

  let credentials;
  try {
    const { loadExchangeCredentials } = await import('./exchanges/credentials');
    credentials = await loadExchangeCredentials(userId, exchange, environment);
  } catch {
    return { status: 'CREDENTIAL_GATED' };
  }

  const signal = await getSignal(signalId);
  const strategy = strategyForSignal(signal.scanner_type);

  type OrderPlacingAdapter = {
    testConnection: () => Promise<unknown>;
    getAccountBalance?: () => Promise<Array<{ asset: string; equity: string; availableBalance: string }>>;
    getMarketInstruments?: () => Promise<Array<{ exchangeSymbol: string; quantityStep: string; minimumQuantity: string; maximumQuantity: string | null; minimumNotional: string | null }>>;
    placeMarketOrder: (params: { symbol: string; side: 'BUY' | 'SELL'; quantity: string; clientOrderId: string }) => Promise<{ exchangeOrderId?: string }>;
    setPositionProtection?: (symbol: string, stopLoss: string, takeProfit: string) => Promise<unknown>;
    setPositionLifecycleProtection?: (
      symbol: string,
      protection: { stopLoss: string; takeProfit: string; trailingStop: string; activePrice: string },
    ) => Promise<unknown>;
  };

  let adapter: OrderPlacingAdapter | null = null;
  try {
    if (exchange === 'BYBIT') {
      const { createBybitDemoAdapter } = await import('./exchanges/bybit-demo');
      adapter = createBybitDemoAdapter(credentials) as unknown as OrderPlacingAdapter;
    } else if (exchange === 'OKX') {
      const { createOkxDemoAdapter } = await import('./exchanges/okx-demo');
      adapter = createOkxDemoAdapter(credentials) as unknown as OrderPlacingAdapter;
    } else if (exchange === 'BITGET') {
      const { createBitgetDemoAdapter } = await import('./exchanges/bitget-demo');
      adapter = createBitgetDemoAdapter(environment) as unknown as OrderPlacingAdapter;
    } else if (exchange === 'GATE') {
      const { createGateTestnetAdapter } = await import('./exchanges/gate-testnet');
      adapter = createGateTestnetAdapter(credentials, environment) as unknown as OrderPlacingAdapter;
    }
  } catch {
    return { status: 'CREDENTIAL_GATED' };
  }

  if (!adapter || typeof adapter.placeMarketOrder !== 'function') {
    return { status: 'UNSUPPORTED_ADAPTER' };
  }

  try {
    await adapter.testConnection();
  } catch {
    return { status: 'CONNECTION_FAILED' };
  }

  const userSettings = await query<{
    order_size_mode: string;
    fixed_notional_usdt: string;
    risk_percentage: string;
    default_leverage: number;
  }>(
    `SELECT order_size_mode, fixed_notional_usdt, risk_percentage, default_leverage
       FROM public.user_exchange_trading_settings
      WHERE user_id = $1 AND exchange = $2 AND environment = $3`,
    [userId, exchange, environment],
  );
  const setting = userSettings.rows[0];
  const entryPriceNum = Number(signal.entry_price);
  const stopLossNum = Number(signal.initial_stop);
  const stopDistance = Math.abs(entryPriceNum - stopLossNum);
  const leverage = Math.min(Math.max(setting?.default_leverage ?? 1, 1), 125);

  let rawQty: number;
  let notionalUsdt: string;
  if (setting?.order_size_mode === 'RISK_BASED' && adapter.getAccountBalance && stopDistance > 0) {
    const balances = await adapter.getAccountBalance();
    const usdt = balances.find((item) => item.asset === 'USDT');
    const equity = Number(usdt?.equity ?? 0);
    const riskPct = Math.min(Math.max(Number(setting.risk_percentage ?? '1'), 0.1), 1);
    const riskBudget = (equity * riskPct) / 100;
    rawQty = riskBudget > 0 ? riskBudget / stopDistance : 0;
    notionalUsdt = (rawQty * entryPriceNum).toFixed(2);
  } else {
    notionalUsdt = setting?.fixed_notional_usdt ? Math.min(Number(setting.fixed_notional_usdt), 500).toFixed(2) : '100';
    rawQty = Number(notionalUsdt) / entryPriceNum;
  }

  let quantity = rawQty.toFixed(4);
  if (adapter.getMarketInstruments) {
    const instruments = await adapter.getMarketInstruments();
    const inst = instruments.find((item) => item.exchangeSymbol === signal.symbol);
    if (inst?.quantityStep) {
      quantity = floorToStep(rawQty, inst.quantityStep);
      notionalUsdt = (Number(quantity) * entryPriceNum).toFixed(2);
    }
  }
  if (!Number.isFinite(Number(quantity)) || Number(quantity) <= 0) {
    return { status: 'FAILED', error: 'Calculated Demo quantity is below minimum exchange step size.' };
  }

  const clientOrderId = `smx${randomUUID().replaceAll('-', '')}`.slice(0, 36);
  const entryPrice = signal.entry_price;

  const inserted = await query<{ id: string }>(
    `INSERT INTO public.trade_executions (
       user_id, signal_id, exchange, environment, strategy, symbol, side, entry_price, quantity, notional_usdt,
       leverage, stop_loss, take_profit, tp1_price, tp2_price, tp3_price, trailing_percent,
       protection_status, client_order_id, execution_status, execution_mode
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $17, $11, $12, $13, $14, $15, 1,
               'PENDING', $16, 'PENDING', 'AUTOMATIC')
     ON CONFLICT (user_id, signal_id, exchange, environment) DO NOTHING
     RETURNING id::TEXT`,
    [
      userId, signal.id, exchange, environment, strategy, signal.symbol, signal.side, entryPrice,
      quantity, notionalUsdt, signal.initial_stop, signal.tp3 || signal.tp2,
      signal.tp1, signal.tp2, signal.tp3, clientOrderId, leverage,
    ],
  );

  const executionId = inserted.rows[0]?.id;
  if (!executionId) return { status: 'DUPLICATE' };

  try {
    const orderSide = signal.side === 'LONG' ? 'BUY' : 'SELL';
    const order = await adapter.placeMarketOrder({
      symbol: signal.symbol,
      side: orderSide,
      quantity,
      clientOrderId,
    });

    if (adapter.setPositionProtection) {
      try {
        await adapter.setPositionProtection(signal.symbol, signal.initial_stop, signal.tp3 || signal.tp2);
      } catch (protErr) {
        console.warn(`[${exchange}] Position protection warning:`, protErr);
      }
    }

    await query(
      `UPDATE public.trade_executions
          SET execution_status = 'PROTECTED', protection_status = 'PROTECTED',
              actual_fill_price = $2, binance_order_id = $3, updated_at = NOW()
        WHERE id = $1`,
      [executionId, signal.entry_price, order.exchangeOrderId || clientOrderId],
    );

    await publishExecutionNotification({
      userId,
      signalId: signal.id,
      eventType: 'CONFIRMED_DEMO_EXECUTION',
      symbol: signal.symbol,
      side: orderSide,
      price: signal.entry_price,
      message: `Demo trade executed on Binance: ${signal.symbol} ${orderSide} filled at ${signal.entry_price}`,
      metadata: {
        quantity,
        orderId: order.exchangeOrderId || clientOrderId,
      },
    });

    return { id: executionId, status: 'PROTECTED' };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : 'Exchange dispatch failed';
    await query(
      `UPDATE public.trade_executions
          SET execution_status = 'FAILED', protection_status = 'FAILED', error_message = $2, updated_at = NOW()
        WHERE id = $1`,
      [executionId, errorMsg.slice(0, 400)],
    );
    await publishExecutionNotification({
      userId,
      signalId: signal.id,
      eventType: 'EXCHANGE_FAILURE',
      symbol: signal.symbol,
      side: signal.side,
      message: `Exchange dispatch failed: ${errorMsg}`,
      metadata: { error: errorMsg },
    });
    return { id: executionId, status: 'FAILED', error: errorMsg };
  }
}

export interface DemoAutoTelemetryEntry {
  at: string;
  userId: number;
  signalId: string;
  symbol: string;
  side: string;
  strategy: string;
  exchange: string;
  environment: string;
  status: 'EXECUTED' | 'SKIPPED' | 'FAILED';
  reasonCode?: string;
  reasonMessage: string;
  executionId?: string;
}

async function appendDemoAutoTelemetry(events: DemoAutoTelemetryEntry[]) {
  if (!events.length) return;
  try {
    const existing = await query<{ value_json: unknown }>(
      `SELECT value_json FROM public.app_settings WHERE key = 'demo_auto_execution_telemetry'`,
    );
    const prior = Array.isArray(existing.rows[0]?.value_json)
      ? (existing.rows[0].value_json as DemoAutoTelemetryEntry[])
      : [];
    const merged = [...events, ...prior].slice(0, 30);
    await query(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ('demo_auto_execution_telemetry', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [JSON.stringify(merged)],
    );
  } catch {
    // Telemetry persistence must never block order dispatch or unit tests
  }
}

async function runBoundedSettled(tasks: Array<() => Promise<unknown>>, concurrency: number): Promise<void> {
  if (tasks.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < tasks.length) {
        const task = tasks[nextIndex++];
        try {
          await task();
        } catch {
          // Individual tasks record their own errors; settle safely without aborting siblings.
        }
      }
    }),
  );
}

export async function dispatchDemoExecution(signalIds: string[]) {
  if (process.env.WORKER_SAFE_MODE === 'true' ||
      process.env.DEMO_ORDER_DISPATCH_ENABLED !== 'true' ||
      process.env.SMARTEXIT_CUSTOMER_DEMO_AUTO_EXECUTION_ENABLED !== 'true' ||
      !isStagingDemoAutoEntryEnabled()) {
    return;
  }
  let openProtectionFailure: { rows: Array<{ id: string }> };
  try {
    openProtectionFailure = await query<{ id: string }>(
      `SELECT id::TEXT FROM public.trade_executions
        WHERE environment = 'DEMO'
          AND closed_at IS NULL
          AND (protection_status = 'FAILED' OR execution_status = 'PROTECTION_FAILED')
        LIMIT 1`,
    );
  } catch (error) {
    console.warn(
      '[Demo] Blocking new entries because the protection safety check is unavailable:',
      error instanceof Error ? error.message : 'database error',
    );
    return;
  }
  if (openProtectionFailure.rows.length > 0) {
    return;
  }
  const adminOnly = process.env.SMARTEXIT_DEMO_AUTO_EXECUTION_ADMIN_ONLY === 'true';
  const candidateSignalIds = [...signalIds];
  try {
    const unexecuted = await query<{ id: string }>(
      `SELECT s.id::text
         FROM public.market_signals s
        WHERE s.status = 'ACTIVE'
          AND public.signal_quality_allows(s.id)
          AND EXISTS (
            SELECT 1
              FROM public.signal_quality_decisions qd
             WHERE (qd.signal_id = s.id OR qd.signal_key = s.signal_key)
               AND qd.deterministic_approved = TRUE
               AND qd.ai_advisory->>'source' = 'AI_HUB'
               AND qd.ai_advisory->>'decision' = 'APPROVE'
          )
          AND (s.entry_status = 'OPEN' OR s.entry_status IS NULL)
          AND s.generated_at > NOW() - INTERVAL '5 minutes'
          AND s.entry_expires_at > statement_timestamp()
          AND s.expires_at > statement_timestamp()
          AND NOT EXISTS (
            SELECT 1 FROM public.trade_executions e
             WHERE e.signal_id = s.id AND e.environment = 'DEMO'
          )
        ORDER BY s.id DESC
        LIMIT 10`,
    );
    for (const row of unexecuted.rows) {
      if (!candidateSignalIds.includes(row.id)) {
        candidateSignalIds.push(row.id);
      }
    }
  } catch {}

  if (!candidateSignalIds.length) return;
  const telemetryEvents: DemoAutoTelemetryEntry[] = [];
  for (const signalId of candidateSignalIds) {
    const signal = await query<{
      scanner_type: Signal['scanner_type'];
      symbol?: string;
      side?: string;
      status?: string;
      quality_allows?: boolean;
      not_expired?: boolean;
      ai_approved?: boolean;
      ai_decision?: string | null;
    }>(
      `SELECT s.scanner_type, s.symbol, s.side, s.status,
              public.signal_quality_allows(s.id) AS quality_allows,
              (s.entry_expires_at > statement_timestamp() AND s.expires_at > statement_timestamp()) AS not_expired,
              EXISTS (
                SELECT 1
                  FROM public.signal_quality_decisions qd
                 WHERE (qd.signal_id = s.id OR qd.signal_key = s.signal_key)
                   AND qd.deterministic_approved = TRUE
                   AND qd.ai_advisory->>'source' = 'AI_HUB'
                   AND qd.ai_advisory->>'decision' = 'APPROVE'
              ) AS ai_approved,
              (
                SELECT qd.ai_advisory->>'decision'
                  FROM public.signal_quality_decisions qd
                 WHERE (qd.signal_id = s.id OR qd.signal_key = s.signal_key)
                 ORDER BY qd.created_at DESC NULLS LAST
                 LIMIT 1
              ) AS ai_decision
         FROM public.market_signals s
        WHERE s.id = $1`,
      [signalId],
    );
    const sigRow = signal.rows[0];
    if (!sigRow) continue;
    const strategy = strategyForSignal(sigRow.scanner_type);
    if (!sigRow.not_expired || sigRow.status !== 'ACTIVE') {
      if (signalIds.includes(signalId)) {
        telemetryEvents.push({
          at: new Date().toISOString(),
          userId: 0,
          signalId,
          symbol: sigRow.symbol ?? '',
          side: sigRow.side ?? '',
          strategy,
          exchange: 'BINANCE',
          environment: 'DEMO',
          status: 'SKIPPED',
          reasonCode: 'SIGNAL_EXPIRED',
          reasonMessage: `SIGNAL_EXPIRED: Signal ${sigRow.symbol ?? signalId} is ${sigRow.status ?? 'INACTIVE'} or expired.`,
        });
      }
      continue;
    }
    if (!sigRow.quality_allows || !sigRow.ai_approved) {
      telemetryEvents.push({
        at: new Date().toISOString(),
        userId: 0,
        signalId,
        symbol: sigRow.symbol ?? '',
        side: sigRow.side ?? '',
        strategy,
        exchange: 'BINANCE',
        environment: 'DEMO',
        status: 'SKIPPED',
        reasonCode: 'AI_NOT_APPROVED',
        reasonMessage: `AI_NOT_APPROVED: Signal ${sigRow.symbol ?? signalId} is not AI-approved (decision=${sigRow.ai_decision ?? 'NONE'}, qualityAllows=${Boolean(sigRow.quality_allows)}).`,
      });
      continue;
    }
    const configuredUsers = await query<{ user_id: number; environment: TradingEnvironment; exchange: string }>(
      `SELECT DISTINCT s.user_id, s.environment, s.exchange
         FROM public.user_strategy_settings s
         JOIN public.users u ON u.id = s.user_id
         LEFT JOIN public.user_trading_settings t ON t.user_id = s.user_id
        WHERE s.strategy = $1 AND s.enabled = TRUE AND s.auto_execution_enabled = TRUE
          AND s.execution_mode = 'AUTOMATIC' AND s.emergency_stop_enabled = FALSE
          AND s.environment = 'DEMO'
          AND ($2::BOOLEAN = FALSE OR u.role = 'admin')
          AND (t.demo_auto_trade_enabled IS NULL OR t.demo_auto_trade_enabled = TRUE)
          AND (t.demo_kill_switch_enabled IS NULL OR t.demo_kill_switch_enabled = FALSE)
        ORDER BY s.user_id`,
      [strategy, adminOnly],
    );

    const destinations: Array<{ exchange: 'BINANCE' | 'BYBIT' | 'OKX' | 'BITGET' | 'GATE'; env: 'DEMO' | 'TESTNET' }> = [
      { exchange: 'BINANCE', env: 'DEMO' },
      { exchange: 'BYBIT', env: 'DEMO' },
      { exchange: 'OKX', env: 'DEMO' },
      { exchange: 'BITGET', env: 'DEMO' },
      { exchange: 'GATE', env: 'TESTNET' },
    ];

    for (const { user_id: userId, environment, exchange: profileExchange } of configuredUsers.rows) {
      if (!tradingExecutionGate(environment)) continue;

      const dailyExecutions = await query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
           FROM public.trade_executions
          WHERE user_id = $1
            AND environment = $2
            AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC')
            AND execution_status IN ('PENDING', 'OPEN', 'PROTECTED', 'CLOSED', 'PROTECTION_FAILED')`,
        [userId, environment],
      );
      if ((dailyExecutions.rows[0]?.cnt ?? 0) >= MAX_DAILY_DEMO_EXECUTIONS) {
        telemetryEvents.push({
          at: new Date().toISOString(),
          userId,
          signalId,
          symbol: sigRow.symbol ?? '',
          side: sigRow.side ?? '',
          strategy,
          exchange: profileExchange || 'BINANCE',
          environment,
          status: 'SKIPPED',
          reasonCode: 'DAILY_EXECUTION_CAP',
          reasonMessage: `DAILY_EXECUTION_CAP: Daily Demo execution cap (${MAX_DAILY_DEMO_EXECUTIONS}/day) reached.`,
        });
        continue;
      }

      const userSettings = await query<{
        exchange: 'BINANCE' | 'BYBIT' | 'OKX' | 'BITGET' | 'GATE';
        auto_trade_enabled: boolean;
        execution_mode: string;
        emergency_stop_enabled: boolean;
      }>(
        `SELECT exchange, auto_trade_enabled, execution_mode, emergency_stop_enabled
           FROM public.user_exchange_trading_settings
          WHERE user_id = $1 AND environment = $2`,
        [userId, environment],
      );
      const activeExchanges = new Set<string>();
      if (userSettings.rows.length === 0) {
        activeExchanges.add(profileExchange || 'BINANCE');
      } else {
        for (const row of userSettings.rows) {
          if (row.auto_trade_enabled && row.execution_mode === 'AUTOMATIC' && !row.emergency_stop_enabled) {
            activeExchanges.add(row.exchange);
          }
        }
      }

      const activeDestinations = destinations.filter(({ exchange }) => activeExchanges.has(exchange));
      const jobTasks = activeDestinations.map(({ exchange, env }) => async () => {
        try {
          const outcome = exchange === 'BINANCE'
            ? await executeSignal(userId, signalId, environment, 'AUTOMATIC')
            : await executeMultiExchangeDemo(userId, signalId, exchange, env);
          if (outcome && typeof outcome === 'object' && 'status' in outcome) {
            const st = String(outcome.status);
            if (st === 'PROTECTED') {
              telemetryEvents.push({
                at: new Date().toISOString(),
                userId,
                signalId,
                symbol: sigRow.symbol ?? '',
                side: sigRow.side ?? '',
                strategy,
                exchange,
                environment: env,
                status: 'EXECUTED',
                reasonCode: 'EXECUTED',
                reasonMessage: `Protected Demo order executed (${outcome.id ?? 'recorded'}).`,
                executionId: 'id' in outcome && typeof outcome.id === 'string' ? outcome.id : undefined,
              });
            } else if (st !== 'SKIPPED_EXISTING' && st !== 'DUPLICATE') {
              const reasonMsg = 'error' in outcome && typeof outcome.error === 'string' ? outcome.error.slice(0, 240) : st;
              telemetryEvents.push({
                at: new Date().toISOString(),
                userId,
                signalId,
                symbol: sigRow.symbol ?? '',
                side: sigRow.side ?? '',
                strategy,
                exchange,
                environment: env,
                status: st === 'FAILED' || st === 'PROTECTION_FAILED' ? 'FAILED' : 'SKIPPED',
                reasonCode: classifyDemoSkipReason(reasonMsg, st),
                reasonMessage: reasonMsg,
              });
            }
          }
          return outcome;
        } catch (error) {
          const msg = error instanceof Error ? error.message.slice(0, 240) : 'Execution error.';
          console.warn(
            `[MULTI-EXCHANGE FANOUT] ${exchange} auto-trade skipped for user ${userId} and signal ${signalId}:`,
            msg,
          );
          telemetryEvents.push({
            at: new Date().toISOString(),
            userId,
            signalId,
            symbol: sigRow.symbol ?? '',
            side: sigRow.side ?? '',
            strategy,
            exchange,
            environment: env,
            status: 'SKIPPED',
            reasonCode: classifyDemoSkipReason(msg),
            reasonMessage: msg,
          });
          return null;
        }
      });

      await runBoundedSettled(jobTasks, 2);
    }
  }
  await appendDemoAutoTelemetry(telemetryEvents);
}

export async function processNewAutomaticTrades(signalIds: string[]) {
  return dispatchDemoExecution(signalIds);
}

export async function listUserExecutions(userId: number, input: {
  page: number;
  status?: string;
  symbol?: string;
  environment?: TradingEnvironment | 'ALL';
  strategy?: 'STANDARD' | 'HIGH_RISK_SCALPING' | 'ALL';
  exchange?: 'BINANCE' | 'BYBIT' | 'OKX' | 'BITGET' | 'GATE' | 'ALL';
  direction?: 'LONG' | 'SHORT' | 'ALL';
  from?: string;
  to?: string;
}) {
  await assertStrategySchemaReady();
  const values: unknown[] = [userId];
  const clauses = ['user_id = $1'];
  if (input.environment && input.environment !== 'ALL') {
    values.push(input.environment);
    clauses.push(`environment = $${values.length}`);
  }
  if (input.status) {
    values.push(input.status);
    clauses.push(`execution_status = $${values.length}`);
  }
  if (input.symbol) {
    values.push(`%${input.symbol}%`);
    clauses.push(`symbol ILIKE $${values.length}`);
  }
  if (input.strategy && input.strategy !== 'ALL') {
    values.push(input.strategy);
    clauses.push(`strategy = $${values.length}`);
  }
  if (input.exchange && input.exchange !== 'ALL') {
    values.push(input.exchange);
    clauses.push(`exchange = $${values.length}`);
  }
  if (input.direction && input.direction !== 'ALL') {
    values.push(input.direction);
    clauses.push(`side = $${values.length}`);
  }
  if (input.from) {
    values.push(input.from);
    clauses.push(`created_at >= $${values.length}::DATE`);
  }
  if (input.to) {
    values.push(input.to);
    clauses.push(`created_at < ($${values.length}::DATE + INTERVAL '1 day')`);
  }
  const count = await query<{ total: string }>(
    `SELECT COUNT(*)::TEXT AS total FROM public.trade_executions WHERE ${clauses.join(' AND ')}`,
    values,
  );
  const limit = 20;
  values.push(limit, (input.page - 1) * limit);
  const rows = await query(
    `SELECT id::TEXT, signal_id::TEXT, exchange, strategy, environment, symbol, side, quantity::TEXT, notional_usdt::TEXT,
            leverage, entry_price::TEXT, actual_fill_price::TEXT, exit_fill_price::TEXT, commission_usdt::TEXT, stop_loss::TEXT,
            take_profit::TEXT, tp1_price::TEXT, tp2_price::TEXT, tp3_price::TEXT,
            protection_status, realized_pnl::TEXT, binance_order_id, tp_order_id, sl_order_id,
            trailing_order_id, tp1_reached_at, tp2_reached_at, closed_at, last_reconciled_at,
            execution_status, execution_mode, error_code, error_message, created_at, updated_at
       FROM public.trade_executions WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  );
  const performanceValues = values.slice(0, -2);
  const performance = await query<{ environment: TradingEnvironment; total: string; protected: string; failed: string }>(
    `SELECT environment, COUNT(*)::TEXT AS total,
            COUNT(*) FILTER (WHERE execution_status = 'PROTECTED')::TEXT AS protected,
            COUNT(*) FILTER (WHERE execution_status IN ('FAILED', 'PROTECTION_FAILED', 'REJECTED'))::TEXT AS failed
       FROM public.trade_executions WHERE ${clauses.join(' AND ')}
       GROUP BY environment`,
    performanceValues,
  );
  return {
    items: rows.rows,
    total: Number(count.rows[0]?.total ?? 0),
    page: input.page,
    pageSize: limit,
    performance: {
      DEMO: { total: 0, protected: 0, failed: 0 },
      LIVE: { total: 0, protected: 0, failed: 0 },
      ...Object.fromEntries(performance.rows.map((row) => [row.environment, {
        total: Number(row.total),
        protected: Number(row.protected),
        failed: Number(row.failed),
      }])),
    },
  };
}

export async function getUserExecution(userId: number, id: string) {
  const result = await query(
    `SELECT id::TEXT, signal_id::TEXT, exchange, strategy, environment, symbol, side, quantity::TEXT, notional_usdt::TEXT,
            leverage, entry_price::TEXT, actual_fill_price::TEXT, exit_fill_price::TEXT, commission_usdt::TEXT, stop_loss::TEXT,
            take_profit::TEXT, tp1_price::TEXT, tp2_price::TEXT, tp3_price::TEXT,
            protection_status, realized_pnl::TEXT, binance_order_id, tp_order_id, sl_order_id,
            trailing_order_id, tp1_reached_at, tp2_reached_at, closed_at, last_reconciled_at,
            execution_status, execution_mode, error_code, error_message, created_at, updated_at
       FROM public.trade_executions WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return result.rows[0] ?? null;
}
