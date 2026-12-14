import 'server-only';

import { z } from 'zod';
import { queryBinanceAlgoOrder } from './binance-algo-orders';
import * as db from './db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;
import { createBinanceEnvironmentAdapter } from './binance-futures';

export interface SyncResult {
  ok: boolean;
  syncedAt: string;
  reconciledCount: number;
  openPositionsCount: number;
  unmatchedCount: number;
  isStale: boolean;
  staleReason?: string;
  error?: string;
}

export interface ReconciledPosition {
  symbol: string;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unrealizedProfit: number;
  leverage: number;
  notionalUsdt: number;
  liquidationPrice?: number;
}

export interface UnmatchedExchangeTrade {
  id: string;
  userId: number;
  symbol: string;
  orderId: string;
  side: 'BUY' | 'SELL';
  price: number;
  qty: number;
  realizedPnl: number;
  commission: number;
  commissionAsset: string;
  time: string;
}

const exchangeIdSchema = z.union([
  z.number().refine(
    value => Number.isSafeInteger(value) && value > 0,
    'Unsafe numeric exchange identifier'
  ),
  z.string().regex(/^[1-9]\d*$/),
]);

const userTradeSchema = z.object({
  id: exchangeIdSchema,
  orderId: exchangeIdSchema,
  symbol: z.string(),
  side: z.enum(['BUY', 'SELL']),
  price: z.string(),
  qty: z.string(),
  realizedPnl: z.string(),
  marginAsset: z.string().optional(),
  quoteQty: z.string().optional(),
  commission: z.string().optional(),
  commissionAsset: z.string().optional(),
  time: z.number(),
  buyer: z.boolean().optional(),
  maker: z.boolean().optional(),
});

const incomeRowSchema = z.object({
  symbol: z.string(),
  incomeType: z.string(),
  income: z.string(),
  asset: z.string(),
  info: z.string().optional(),
  time: z.number(),
  tranId: exchangeIdSchema,
  tradeId: z.union([z.number(), z.string()]).nullish(),
});

const positionRiskSchema = z.object({
  symbol: z.string(),
  positionAmt: z.string(),
  entryPrice: z.string(),
  markPrice: z.string(),
  unRealizedProfit: z.string(),
  leverage: z.string().optional(),
  liquidationPrice: z.string().optional(),
  marginType: z.string().optional(),
});

const orderSchema = z.object({
  orderId: exchangeIdSchema,
  symbol: z.string(),
  status: z.string(),
  clientOrderId: z.string().optional(),
  price: z.string().optional(),
  avgPrice: z.string().optional(),
  origQty: z.string().optional(),
  executedQty: z.string().optional(),
  type: z.string().optional(),
  side: z.enum(['BUY', 'SELL']),
  stopPrice: z.string().optional(),
  time: z.number().optional(),
  updateTime: z.number().optional(),
});

/**
 * Persists or updates the sync checkpoint in public.app_settings.
 */
export async function saveSyncCheckpoint(state: {
  syncedAt: string;
  status: 'OK' | 'STALE' | 'ERROR';
  reconciledCount: number;
  openPositionsCount: number;
  error?: string;
}) {
  try {
    await query(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ('binance_demo_trade_performance_sync', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE
         SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [JSON.stringify(state)],
    );
  } catch (err) {
    console.error('Failed to save trade performance sync checkpoint:', err);
  }
}

/**
 * Loads the last sync checkpoint.
 */
export async function getSyncCheckpoint(): Promise<{
  syncedAt: string | null;
  status: 'OK' | 'STALE' | 'ERROR';
  reconciledCount: number;
  openPositionsCount: number;
  error?: string;
  updatedAt: string | null;
}> {
  let dbReconciled = 0;
  let dbOpenPositions = 0;
  try {
    const dbCounts = await query<{ reconciled: string; open_pos: string }>(
      `SELECT
         COUNT(*) FILTER (WHERE reconciliation_status = 'RECONCILED')::text as reconciled,
         COUNT(*) FILTER (WHERE execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED'))::text as open_pos
       FROM public.trade_executions
      WHERE exchange = 'BINANCE' AND environment = 'DEMO'`,
    );
    dbReconciled = Number(dbCounts.rows[0]?.reconciled || 0);
    dbOpenPositions = Number(dbCounts.rows[0]?.open_pos || 0);
  } catch {}

  try {
    const res = await query<{
      value_json: {
        syncedAt?: string;
        status?: 'OK' | 'STALE' | 'ERROR';
        reconciledCount?: number;
        openPositionsCount?: number;
        error?: string;
      };
      updated_at: string;
    }>(
      `SELECT value_json, updated_at FROM public.app_settings WHERE key = 'binance_demo_trade_performance_sync'`,
    );
    if (res.rows[0]) {
      const v = res.rows[0].value_json;
      return {
        syncedAt: v?.syncedAt ?? null,
        status: v?.status ?? 'OK',
        reconciledCount: (v?.reconciledCount && v.reconciledCount > 0) ? v.reconciledCount : dbReconciled,
        openPositionsCount: (v?.openPositionsCount !== undefined && v.openPositionsCount > 0) ? v.openPositionsCount : dbOpenPositions,
        error: v?.error,
        updatedAt: res.rows[0].updated_at,
      };
    }
  } catch {}
  return {
    syncedAt: null,
    status: 'OK',
    reconciledCount: dbReconciled,
    openPositionsCount: dbOpenPositions,
    updatedAt: null,
  };
}

/**
 * Reconciles Binance USDⓈ-M Futures Demo records for all users with confirmed credentials.
 * Reads user trade fills, order history, position information, realized P&L, commissions, and funding fees.
 */
function validateFinancialFill(
  payload: Record<string, unknown>,
): void {
  const price = Number(payload.price);
  const qty = Number(payload.qty);
  const commission = Number(payload.commission);
  const time = Number(payload.time);

  if (
    !Number.isFinite(price) || price <= 0 ||
    !Number.isFinite(qty) || qty <= 0 ||
    !Number.isFinite(commission) ||
    payload.commission === null ||
    payload.commission === undefined ||
    String(payload.commission).trim() === '' ||
    !Number.isFinite(Number(payload.realizedPnl)) ||
    payload.realizedPnl === null ||
    payload.realizedPnl === undefined ||
    String(payload.realizedPnl).trim() === '' ||
    payload.commissionAsset !== 'USDT' ||
    !Number.isSafeInteger(time) || time <= 0 || time > 8640000000000000
  ) {
    throw new Error('Incomplete or unsupported financial fill evidence');
  }
}

async function claimReconciliationRecord(
  executionId: string,
  recordId: string,
  queryRecord: typeof query,
): Promise<void> {
  const result = await queryRecord<{ id: string }>(
    `UPDATE public.binance_demo_reconciliation_records
        SET matched_execution_id = $1::BIGINT
      WHERE id = $2
        AND (
          matched_execution_id IS NULL
          OR matched_execution_id = $1::BIGINT
        )
      RETURNING id::TEXT`,
    [executionId, recordId],
  );

  if (result.rows.length !== 1) {
    throw new Error('Reconciliation record ownership conflict');
  }
}

async function fetchBoundedHistory(
  request: (params: Record<string, string>) => Promise<unknown>,
  symbol: string,
  startTime: number,
  endTime: number,
  limit: number,
): Promise<unknown[]> {
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime > endTime
  ) {
    throw new Error('Invalid historical synchronization range');
  }

  const result: unknown[] = [];
  const windowMs = 24 * 60 * 60 * 1000;
  let requests = 0;

  async function fetchWindow(start: number, end: number): Promise<void> {
    if (++requests > 200) {
      throw new Error('Historical synchronization request budget exceeded');
    }

    const raw = await request({
      symbol,
      startTime: String(start),
      endTime: String(end),
      limit: String(limit),
    });

    if (!Array.isArray(raw)) {
      throw new Error('Invalid historical exchange response');
    }

    if (raw.length >= limit) {
      if (start >= end) {
        throw new Error('Historical records exceed timestamp capacity');
      }

      const midpoint = start + Math.floor((end - start) / 2);
      await fetchWindow(start, midpoint);
      await fetchWindow(midpoint + 1, end);
      return;
    }

    result.push(...raw);
  }

  for (let start = startTime; start <= endTime;) {
    const end = Math.min(start + windowMs - 1, endTime);
    await fetchWindow(start, end);
    start = end + 1;
  }

  return result;
}

function isReportingMigrationLocked(): boolean {
  return true;
}

export async function reconcileBinanceDemoReporting(options: {
  force?: boolean;
  maxExecutionLimit?: number;
} = {}): Promise<SyncResult> {



  if (
    isReportingMigrationLocked()
  ) {
    const checkpoint = await getSyncCheckpoint();

    return {
      ok: false,
      syncedAt: checkpoint.syncedAt ?? '',
      reconciledCount: checkpoint.reconciledCount,
      openPositionsCount: checkpoint.openPositionsCount,
      unmatchedCount: 0,
      isStale: true,
      staleReason: 'Financial reconciliation is paused for maintenance.',
    };
  }

  // All reconciliation callers require explicit financial write approval.
  if (process.env.SMARTEXIT_DEMO_REPORTING_WRITES_APPROVED !== 'true') {
    const checkpoint = await getSyncCheckpoint();

    return {
      ok: false,
      syncedAt: checkpoint.syncedAt ?? '',
      reconciledCount: checkpoint.reconciledCount,
      openPositionsCount: checkpoint.openPositionsCount,
      unmatchedCount: 0,
      isStale: true,
      staleReason: 'Financial reconciliation requires explicit write approval.',
    };
  }

  const _force = options.force;
  void _force;
  const startedAt = new Date().toISOString();

  // Find all users who have Demo credentials configured
  const usersWithCreds = await query<{ user_id: number }>(
    `SELECT DISTINCT user_id FROM (
       SELECT user_id FROM public.binance_api_credentials WHERE environment = 'DEMO' AND environment_confirmed = true
       UNION
       SELECT user_id FROM public.exchange_api_credentials WHERE exchange = 'BINANCE' AND environment = 'DEMO' AND environment_confirmed = true
     ) creds ORDER BY user_id`,
  );

  if (usersWithCreds.rows.length === 0) {
    const checkpoint = await getSyncCheckpoint();
    return {
      ok: true,
      syncedAt: checkpoint.syncedAt ?? startedAt,
      reconciledCount: checkpoint.reconciledCount,
      openPositionsCount: checkpoint.openPositionsCount,
      unmatchedCount: 0,
      isStale: true,
      staleReason: 'No users with confirmed Binance Demo credentials found.',
    };
  }

  let totalReconciled = 0;
  let totalOpenPositions = 0;
  let totalUnmatched = 0;
  let anyUserSucceeded = false;
  let syncError: string | undefined;

  for (const { user_id } of usersWithCreds.rows) {
    try {
      const adapter = await createBinanceEnvironmentAdapter(user_id, 'DEMO');

      // 1. Fetch live open positions from Binance Demo
      let rawPositions: unknown;
      try {
        rawPositions = await adapter.request('GET', '/fapi/v2/positionRisk');
      } catch {
        rawPositions = await adapter.request('GET', '/fapi/v3/positionRisk');
      }

      const parsedPositions = z.array(positionRiskSchema).safeParse(rawPositions);
      if (!parsedPositions.success) {
        throw new Error('Invalid Binance Demo position response');
      }
      const activePositions: ReconciledPosition[] = [];
      if (parsedPositions.success) {
        for (const p of parsedPositions.data) {
          const amt = Number(p.positionAmt);
          if (amt !== 0 && Number.isFinite(amt)) {
            const entry = Number(p.entryPrice);
            const mark = Number(p.markPrice);
            const unPnl = Number(p.unRealizedProfit);
            const lev = Number(p.leverage) || 1;
            const notional = Math.abs(amt * mark);
            activePositions.push({
              symbol: p.symbol,
              positionAmt: amt,
              entryPrice: entry,
              markPrice: mark,
              unrealizedProfit: unPnl,
              leverage: lev,
              notionalUsdt: notional,
              liquidationPrice: p.liquidationPrice ? Number(p.liquidationPrice) : undefined,
            });
          }
        }
      }
      totalOpenPositions += activePositions.length;

      // 2. Fetch distinct symbols from SmartExit executions for this user
      const symbolsRes = await query<{ symbol: string; min_time: string; max_time: string }>(
        `SELECT symbol, MIN(created_at)::text as min_time, MAX(COALESCE(closed_at, NOW()))::text as max_time
           FROM public.trade_executions
          WHERE user_id = $1 AND exchange = 'BINANCE' AND environment = 'DEMO'
            AND execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'CLOSED')
          GROUP BY symbol`,
        [user_id],
      );

      // Also include active position symbols
      const symbolsToPoll = new Set<string>();
      const synchronizedSymbols = new Set<string>();
      for (const row of symbolsRes.rows) symbolsToPoll.add(row.symbol);
      for (const pos of activePositions) symbolsToPoll.add(pos.symbol);

      // 3. For each symbol, incrementally fetch userTrades, allOrders, and income
      for (const symbol of symbolsToPoll) {
        try {
          const historyRange = symbolsRes.rows.find(
            (row) => row.symbol === symbol
          );

          const historyEnd = Math.min(
            Date.now(),
            historyRange ? Date.parse(historyRange.max_time) : Date.now()
          );

          const historyStart = historyRange
            ? Date.parse(historyRange.min_time) - 120000
            : historyEnd - 86400000;

          // Fetch trade fills (max 1000)
          const tradesRaw: unknown = await fetchBoundedHistory(
              (params) => adapter.request('GET', '/fapi/v1/userTrades', params),
              symbol,
              historyStart,
              historyEnd,
              1000,
            );
          const parsedTrades = z.array(userTradeSchema).safeParse(tradesRaw);
          if (!parsedTrades.success) {
            throw new Error('Invalid historical response: parsedTrades');
          }

          if (parsedTrades.success && parsedTrades.data.length > 0) {
            for (const trade of parsedTrades.data) {
              if (trade.symbol !== symbol) {
                throw new Error('Trade history symbol mismatch');
              }

              validateFinancialFill(trade);
              const tradeIdStr = String(trade.id);
              const orderIdStr = String(trade.orderId);
              const priceNum = Number(trade.price);
              const qtyNum = Number(trade.qty);
              const pnlNum = Number(trade.realizedPnl);
              const commNum = Number(trade.commission ?? 0);
              const tradeTime = new Date(trade.time).toISOString();

              // Insert fill into reconciliation cache table
              await query(
                `INSERT INTO public.binance_demo_reconciliation_records (
                   user_id, symbol, record_type, exchange_id, order_id, trade_time, amount, asset, raw_payload
                 ) VALUES ($1, $2, 'TRADE_FILL', $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (user_id, symbol, record_type, exchange_id) DO UPDATE
                   SET amount = EXCLUDED.amount, raw_payload = EXCLUDED.raw_payload`,
                [
                  user_id, symbol, tradeIdStr, orderIdStr, tradeTime, pnlNum,
                  trade.commissionAsset ?? 'USDT', JSON.stringify({
                    ...trade,
                    price: priceNum,
                    qty: qtyNum,
                    realizedPnl: pnlNum,
                    commission: trade.commission === undefined ? null : commNum,
                  }),
                ],
              );
            }
          }

          // Fetch income records for this symbol: REALIZED_PNL, COMMISSION, FUNDING_FEE
          const incomeRaw: unknown = await fetchBoundedHistory(
              (params) => adapter.request('GET', '/fapi/v1/income', params),
              symbol,
              historyStart,
              historyEnd,
              1000,
            );
          const parsedIncome = z.array(incomeRowSchema).safeParse(incomeRaw);
          if (!parsedIncome.success) {
            throw new Error('Invalid historical response: parsedIncome');
          }

          if (parsedIncome.success && parsedIncome.data.length > 0) {
            for (const inc of parsedIncome.data) {
              if (
                inc.symbol !== symbol ||
                inc.income.trim() === '' ||
                !Number.isFinite(Number(inc.income)) ||
                !Number.isSafeInteger(inc.time) ||
                inc.time <= 0
              ) {
                throw new Error('Invalid exchange income evidence');
              }
              const tranIdStr = String(inc.tranId);
              const incType = inc.incomeType; // e.g. REALIZED_PNL, COMMISSION, FUNDING_FEE
              const incAmount = Number(inc.income);
              const incTime = new Date(inc.time).toISOString();

              await query(
                `INSERT INTO public.binance_demo_reconciliation_records (
                   user_id, symbol, record_type, exchange_id, order_id, trade_time, amount, asset, raw_payload
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                 ON CONFLICT (user_id, symbol, record_type, exchange_id) DO UPDATE
                   SET amount = EXCLUDED.amount, raw_payload = EXCLUDED.raw_payload`,
                [
                  user_id, symbol, `INCOME_${incType}`, tranIdStr,
                  inc.tradeId ? String(inc.tradeId) : null, incTime,
                  incAmount, inc.asset, JSON.stringify(inc),
                ],
              );
            }
          }

          // Fetch orders history to discover closing orders
          try {
            const ordersRaw: unknown = await fetchBoundedHistory(
              (params) => adapter.request('GET', '/fapi/v1/allOrders', params),
              symbol,
              historyStart,
              historyEnd,
              500,
            );
            const parsedOrders = z.array(orderSchema).safeParse(ordersRaw);
          if (!parsedOrders.success) {
            throw new Error('Invalid historical response: parsedOrders');
          }
            if (parsedOrders.success) {
              for (const ord of parsedOrders.data) {
                if (ord.symbol !== symbol) {
                  throw new Error('Order history symbol mismatch');
                }
                if (ord.status === 'FILLED' || ord.status === 'CANCELED' || ord.status === 'EXPIRED') {
                  const ordIdStr = String(ord.orderId);
                  const evidenceTime = ord.time ?? ord.updateTime;

                  if (
                    evidenceTime === undefined ||
                    !Number.isSafeInteger(evidenceTime) ||
                    evidenceTime <= 0
                  ) {
                    throw new Error('Missing exchange order timestamp');
                  }

                  const ordTime = new Date(evidenceTime).toISOString();
                  await query(
                    `INSERT INTO public.binance_demo_reconciliation_records (
                       user_id, symbol, record_type, exchange_id, order_id, client_order_id, trade_time, raw_payload
                     ) VALUES ($1, $2, 'ORDER', $3, $4, $5, $6, $7)
                     ON CONFLICT (user_id, symbol, record_type, exchange_id) DO UPDATE
                       SET client_order_id = EXCLUDED.client_order_id, raw_payload = EXCLUDED.raw_payload`,
                    [user_id, symbol, ordIdStr, ordIdStr, ord.clientOrderId ?? null, ordTime, JSON.stringify(ord)],
                  );
                }
              }
            }
          } catch {
            throw new Error('Order history synchronization failed.');
          }

          synchronizedSymbols.add(symbol);
        } catch (symErr) {
          syncError = 'One or more Binance Demo symbols failed to synchronize.';
          console.warn(`Symbol ${symbol} sync warning:`, symErr instanceof Error ? symErr.message : String(symErr));
        }
      }

      // 4. Now perform exact trade-to-execution matching and financial calculation
      const execsToMatch = await query<{
        id: string;
        symbol: string;
        side: 'LONG' | 'SHORT';
        quantity: string;
        entry_price: string;
        actual_fill_price: string | null;
        binance_order_id: string | null;
        client_order_id: string;
        sl_order_id: string | null;
        tp_order_id: string | null;
        trailing_order_id: string | null;
        exit_order_id: string | null;
        sl_client_algo_id: string | null;
        tp_client_algo_id: string | null;
        trailing_client_algo_id: string | null;
        progressive_sl_order_id: string | null;
        progressive_sl_client_algo_id: string | null;
        exit_client_order_id: string | null;
        tp1_price: string | null;
        tp2_price: string | null;
        tp3_price: string | null;
        created_at: string;
        closed_at: string | null;
        stop_loss: string | null;
        execution_status: string;
        commission_usdt: string | null;
        notional_usdt: string | null;
        leverage: string | null;
        tp1_reached_at: string | null;
        tp2_reached_at: string | null;
        tp3_reached_at: string | null;
      }>(
        `SELECT id::TEXT, symbol, side, quantity::TEXT, entry_price::TEXT, actual_fill_price::TEXT,
                binance_order_id, client_order_id, sl_order_id, tp_order_id, trailing_order_id,
                exit_order_id, sl_client_algo_id, tp_client_algo_id, trailing_client_algo_id,
                progressive_sl_order_id, progressive_sl_client_algo_id,
                exit_client_order_id, tp1_price::TEXT, tp2_price::TEXT, tp3_price::TEXT,
                created_at::TEXT, closed_at::TEXT, stop_loss::TEXT, execution_status, commission_usdt::TEXT,
                notional_usdt::TEXT, leverage::TEXT, tp1_reached_at::TEXT, tp2_reached_at::TEXT, tp3_reached_at::TEXT
           FROM public.trade_executions
          WHERE user_id = $1 AND exchange = 'BINANCE' AND environment = 'DEMO'
            AND execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'CLOSED')
            AND (
              $2::boolean = TRUE
              OR COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED'
              OR (execution_status = 'CLOSED' AND (net_realized_pnl IS NULL OR exit_fill_price IS NULL))
            )
          ORDER BY (COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED') DESC, id DESC
          LIMIT $3`,
        [user_id, Boolean(options.force), Math.max(1, Math.min(options.maxExecutionLimit ?? 150, 1500))],
      );

      for (const exec of execsToMatch.rows) {
        if (!synchronizedSymbols.has(exec.symbol)) {
          syncError = 'Incomplete exchange history for one or more executions.';
          continue;
        }

        const symbol = exec.symbol;
        const exitSide = exec.side === 'LONG' ? 'SELL' : 'BUY';
        let verifiedExitOrders: Map<string, string>;

        try {
          verifiedExitOrders = new Map<string, string>();

          if (exec.exit_order_id) {
            verifiedExitOrders.set(String(exec.exit_order_id), 'MANUAL_CLOSE');
          } else if (exec.execution_status === 'CLOSED') {
            const candidateExitClientIds = [
              exec.exit_client_order_id,
              `ec${exec.id}`.slice(0, 36),
            ].filter((v): v is string => Boolean(v));
            if (candidateExitClientIds.length > 0) {
              const cachedCloseOrd = await query<{ order_id: string | null }>(
                `SELECT order_id
                   FROM public.binance_demo_reconciliation_records
                  WHERE user_id = $1 AND symbol = $2 AND record_type = 'ORDER'
                    AND client_order_id = ANY($3::TEXT[])
                    AND order_id ~ '^[1-9][0-9]*$'
                  ORDER BY trade_time DESC LIMIT 1`,
                [user_id, symbol, candidateExitClientIds],
              );
              const cachedCloseOrderId = cachedCloseOrd.rows[0]?.order_id;
              if (cachedCloseOrderId) {
                verifiedExitOrders.set(cachedCloseOrderId, 'MANUAL_CLOSE');
              }
            }
          }

          if (exec.execution_status === 'CLOSED') {
            const protections = [
              { id: exec.sl_order_id, clientId: exec.sl_client_algo_id, reason: 'STOP_LOSS' },
              { id: exec.progressive_sl_order_id, clientId: exec.progressive_sl_client_algo_id, reason: 'STOP_LOSS' },
              { id: exec.tp_order_id, clientId: exec.tp_client_algo_id, reason: 'TAKE_PROFIT_3' },
              { id: exec.trailing_order_id, clientId: exec.trailing_client_algo_id, reason: 'TRAILING_STOP' },
            ];

            for (const protection of protections) {
              if (!protection.id && !protection.clientId) continue;
              let hasCachedOrderMatch = false;
              if (protection.clientId) {
                const cachedOrd = await query<{ order_id: string | null }>(
                  `SELECT order_id
                     FROM public.binance_demo_reconciliation_records
                    WHERE user_id = $1 AND symbol = $2 AND record_type = 'ORDER'
                      AND client_order_id = $3
                      AND order_id ~ '^[1-9][0-9]*$'
                    ORDER BY trade_time DESC LIMIT 1`,
                  [user_id, symbol, protection.clientId],
                );
                const cachedOrderId = cachedOrd.rows[0]?.order_id;
                if (cachedOrderId) {
                  verifiedExitOrders.set(cachedOrderId, protection.reason);
                  hasCachedOrderMatch = true;
                }
              }

              try {
                const identifier = protection.id
                  ? { algoId: String(protection.id) }
                  : { clientAlgoId: String(protection.clientId) };

                const raw = await queryBinanceAlgoOrder(adapter, symbol, identifier);

                const parsed = z.object({
                  algoId: z.union([z.string(), z.number()]),
                  clientAlgoId: z.string(),
                  symbol: z.string(),
                  side: z.enum(['BUY', 'SELL']),
                  actualOrderId: z.union([z.string(), z.number()]).nullish(),
                }).safeParse(raw);

                if (!parsed.success) {
                  throw new Error('Invalid Algo response');
                }

                const order = parsed.data;

                if (order.symbol !== symbol || order.side !== exitSide) {
                  throw new Error('Algo symbol or side mismatch');
                }

                if (protection.id && String(order.algoId) !== String(protection.id)) {
                  throw new Error('Algo ID mismatch');
                }

                if (protection.clientId && order.clientAlgoId !== protection.clientId) {
                  throw new Error('Client Algo ID mismatch');
                }

                for (const id of [order.algoId, order.actualOrderId]) {
                  if (
                    typeof id === 'number' &&
                    !Number.isSafeInteger(id)
                  ) {
                    throw new Error('Unsafe exchange order identifier');
                  }
                }

                const actualId = String(order.actualOrderId ?? '');

                if (/^[1-9]\d*$/.test(actualId)) {
                  const existingReason = verifiedExitOrders.get(actualId);

                  if (
                    existingReason &&
                    existingReason !== 'MANUAL_CLOSE' &&
                    existingReason !== protection.reason
                  ) {
                    throw new Error('Conflicting Algo order identity');
                  }

                  verifiedExitOrders.set(actualId, protection.reason);
                }
                if (protection.clientId) {
                  const existingReason = verifiedExitOrders.get(protection.clientId);
                  if (existingReason && existingReason !== protection.reason) {
                    throw new Error('Conflicting protection client identity');
                  }
                  verifiedExitOrders.set(protection.clientId, protection.reason);
                }
              } catch {
                if (!hasCachedOrderMatch) {
                  throw new Error('One or more Algo orders could not be verified.');
                }
              }
            }
          }


        } catch {
          syncError = 'Exchange exit evidence verification failed.';
          continue;
        }

        const client = await pool().connect();
        let committed = false;
        let discardClient = false;

        try {
          await client.query('BEGIN');
          await client.query("SET LOCAL lock_timeout = '5s'");
          await client.query("SET LOCAL statement_timeout = '15s'");

          const query: typeof import('./db').query =
            (sql, values = []) => client.query(sql, [...values]);

          const locked = await query<typeof exec>(
            `SELECT id::TEXT, symbol, side, quantity::TEXT, entry_price::TEXT, actual_fill_price::TEXT,
                binance_order_id, client_order_id, sl_order_id, tp_order_id, trailing_order_id,
                exit_order_id, sl_client_algo_id, tp_client_algo_id, trailing_client_algo_id,
                progressive_sl_order_id, progressive_sl_client_algo_id,
                exit_client_order_id, tp1_price::TEXT, tp2_price::TEXT, tp3_price::TEXT,
                created_at::TEXT, closed_at::TEXT, stop_loss::TEXT, execution_status, commission_usdt::TEXT,
                notional_usdt::TEXT, leverage::TEXT, tp1_reached_at::TEXT, tp2_reached_at::TEXT, tp3_reached_at::TEXT
               FROM public.trade_executions
              WHERE id = $1
                AND user_id = $2
                AND environment = 'DEMO'
                AND exchange = 'BINANCE'
                AND execution_status = $3
              FOR UPDATE`,
            [exec.id, user_id, exec.execution_status],
          );

          if (
            locked.rows.length !== 1 ||
            JSON.stringify(locked.rows[0]) !== JSON.stringify(exec)
          ) {
            throw new Error('Execution changed during reconciliation');
          }

        const execId = exec.id;
        const symbol = exec.symbol;
        const entrySide = exec.side === 'LONG' ? 'BUY' : 'SELL';
        const exitSide = exec.side === 'LONG' ? 'SELL' : 'BUY';

        let resolvedEntryOrderId = exec.binance_order_id;
        if (!resolvedEntryOrderId && exec.client_order_id) {
          const entryOrd = await query<{ order_id: string | null }>(
            `SELECT order_id
               FROM public.binance_demo_reconciliation_records
              WHERE user_id = $1 AND symbol = $2 AND record_type = 'ORDER'
                AND client_order_id = $3
              ORDER BY trade_time ASC LIMIT 1`,
            [user_id, symbol, exec.client_order_id],
          );
          resolvedEntryOrderId = entryOrd.rows[0]?.order_id ?? null;
        }

        // A. Match entry trade fills:
        const entryFills = await query<{ id: string; exchange_id: string; amount: string; raw_payload: Record<string, unknown> }>(
          `SELECT id::TEXT, exchange_id::TEXT, amount::TEXT, raw_payload
             FROM public.binance_demo_reconciliation_records
            WHERE user_id = $1 AND symbol = $2 AND record_type = 'TRADE_FILL'
              AND (order_id = $3 OR client_order_id = $4)
              AND raw_payload->>'side' = $5
              AND (matched_execution_id IS NULL OR matched_execution_id::TEXT = $6::TEXT)
            ORDER BY trade_time ASC`,
          [user_id, symbol, resolvedEntryOrderId, exec.client_order_id, entrySide, execId],
        );

        let entryCommission = 0;
        let verifiedEntryQty = 0;
        let verifiedEntryTime = Number.POSITIVE_INFINITY;
        let verifiedExitQty = 0;
        let verifiedExitTime = 0;
        let resolvedEntryPrice = Number(exec.actual_fill_price) || Number(exec.entry_price);
        if (entryFills.rows.length > 0) {
          let sumQuote = 0;
          let sumQty = 0;
          for (const fill of entryFills.rows) {
            const p = fill.raw_payload;
              validateFinancialFill(p);
            const price = Number(p.price);
            const qty = Number(p.qty);
            if (price > 0 && qty > 0) {
              sumQuote += price * qty;
              sumQty += qty;
              verifiedEntryQty += qty;
              verifiedEntryTime = Math.min(verifiedEntryTime, Number(p.time));
            }
            if (p.commission) {
              entryCommission += Number(p.commission);
            }
            // Mark record as matched
            await claimReconciliationRecord(execId, fill.id, query);
          }
          if (sumQty > 0 && sumQuote > 0) {
            resolvedEntryPrice = sumQuote / sumQty;
          }
        }

        // B. For closed trades: match exit fills and income
        let grossRealizedPnl = 0;
        let exitCommission = 0;
        let resolvedExitPrice: number | null = null;
        let determinedExitReason: string | null = null;

        if (exec.execution_status === 'CLOSED') {
          // Look for opposite side trade fills between entry time and close time + 5 minutes
          const exitFills = await query<{ id: string; exchange_id: string; order_id: string; client_order_id?: string; raw_payload: Record<string, unknown> }>(
            `SELECT id::TEXT, exchange_id::TEXT, order_id, client_order_id, raw_payload
               FROM public.binance_demo_reconciliation_records
              WHERE user_id = $1 AND symbol = $2 AND record_type = 'TRADE_FILL'
                AND raw_payload->>'side' = $3
                AND (matched_execution_id IS NULL OR matched_execution_id::TEXT = $4::TEXT)
                AND (
                  order_id = ANY($5::TEXT[])
                  OR client_order_id = ANY($6::TEXT[])
                )
              ORDER BY trade_time ASC`,
            [user_id, symbol, exitSide, execId,
              Array.from(verifiedExitOrders.keys()),
              [
                exec.sl_client_algo_id,
                exec.progressive_sl_client_algo_id,
                exec.tp_client_algo_id,
                exec.trailing_client_algo_id,
                exec.exit_client_order_id,
              ].filter((value): value is string => Boolean(value)),
            ],
          );

          if (exitFills.rows.length > 0) {
            let sumExitQuote = 0;
            let sumExitQty = 0;
            for (const fill of exitFills.rows) {
              const p = fill.raw_payload;
              validateFinancialFill(p);
              const price = Number(p.price);
              const qty = Number(p.qty);
              if (price > 0 && qty > 0) {
                sumExitQuote += price * qty;
                sumExitQty += qty;
                verifiedExitQty += qty;
                verifiedExitTime = Math.max(verifiedExitTime, Number(p.time));
              }
              if (p.commission) {
                exitCommission += Number(p.commission);
              }
              if (p.realizedPnl) {
                grossRealizedPnl += Number(p.realizedPnl);
              }
              // Mark record as matched
              await claimReconciliationRecord(execId, fill.id, query);

              // Check if orderId or clientOrderId matches any protection order
              const fOrderId = String(fill.order_id);
              const verifiedReason =
                verifiedExitOrders.get(fOrderId) ??
                (fill.client_order_id ? verifiedExitOrders.get(fill.client_order_id) : undefined);
              if (!verifiedReason) {
                throw new Error('Exit fill lacks verified order identity');
              }

              if (
                determinedExitReason !== null &&
                determinedExitReason !== verifiedReason
              ) {
                throw new Error('Conflicting exit reason evidence');
              }

              determinedExitReason = verifiedReason;
            }
            if (sumExitQty > 0 && sumExitQuote > 0) {
              resolvedExitPrice = sumExitQuote / sumExitQty;
            }
          }

          // Income must not substitute for exact exchange fills.
        }

        const matchedFillIds = await query<{ exchange_id: string }>(
          `SELECT exchange_id::TEXT
             FROM public.binance_demo_reconciliation_records
            WHERE user_id = $1 AND symbol = $2
              AND record_type = 'TRADE_FILL'
              AND matched_execution_id::TEXT = $3::TEXT
            ORDER BY trade_time ASC`,
          [user_id, symbol, execId],
        );
        const exactTradeIds = matchedFillIds.rows
          .map((fill) => fill.exchange_id)
          .filter((value, index, values) => /^[1-9]\d*$/.test(value) && values.indexOf(value) === index);

        if (exactTradeIds.length > 0) {
          const exactIncome = await query<{
            id: string;
            record_type: 'INCOME_COMMISSION' | 'INCOME_REALIZED_PNL';
            amount: string | null;
            asset: string | null;
          }>(
            `SELECT id::TEXT, record_type, amount::TEXT, asset
               FROM public.binance_demo_reconciliation_records
              WHERE user_id = $1 AND symbol = $2
                AND record_type IN ('INCOME_COMMISSION', 'INCOME_REALIZED_PNL')
                AND order_id = ANY($3::TEXT[])
                AND (matched_execution_id IS NULL OR matched_execution_id::TEXT = $4::TEXT)
              ORDER BY trade_time ASC`,
            [user_id, symbol, exactTradeIds, execId],
          );

          let exactRealizedPnl = 0;
          let exactRealizedPnlRows = 0;
          for (const income of exactIncome.rows) {
            if (income.asset !== 'USDT' || income.amount === null || !Number.isFinite(Number(income.amount))) {
              throw new Error('Invalid exact income evidence');
            }
            if (income.record_type === 'INCOME_REALIZED_PNL') {
              exactRealizedPnl += Number(income.amount);
              exactRealizedPnlRows++;
            }
            await claimReconciliationRecord(execId, income.id, query);
          }
          if (exactRealizedPnlRows > 0) {
            grossRealizedPnl = exactRealizedPnl;
          }
        }

        // Do not overwrite financials without attributable fills.
        if (
          entryFills.rows.length === 0 ||
          (exec.execution_status === 'CLOSED' && resolvedExitPrice === null)
        ) {
          syncError = 'One or more executions lack attributable exchange fills.';
          continue;
        }

        if (verifiedEntryQty <= 0 || !Number.isFinite(verifiedEntryTime)) {
          throw new Error('Verified entry quantity is missing');
        }

        if (exec.execution_status === 'CLOSED') {
          const tolerance = Math.max(
            verifiedEntryQty * 1e-9,
            1e-12,
          );

          if (
            Math.abs(verifiedEntryQty - verifiedExitQty) > tolerance ||
            verifiedExitTime <= 0 || verifiedExitTime < verifiedEntryTime
          ) {
            throw new Error('Closed execution has incomplete exit fills');
          }
        }

        // C. Match funding fees during the trade's active lifetime
        const fundingRows = await query<{
          id: string;
          amount: string | null;
          asset: string | null;
          matched_execution_id: string | null;
          competing_execution: boolean;
        }>(
          `SELECT r.id::TEXT, r.amount::TEXT,
                  r.asset, r.matched_execution_id::TEXT,
                  EXISTS (
                    SELECT 1
                      FROM public.trade_executions other
                     WHERE other.user_id = r.user_id
                       AND other.symbol = r.symbol
                       AND other.exchange = 'BINANCE'
                       AND other.environment = 'DEMO'
                       AND other.id::TEXT <> $5::TEXT
                       AND other.execution_status IN (
                         'ENTRY_FILLED', 'PROTECTED',
                         'PROTECTION_FAILED', 'CLOSED'
                       )
                       AND other.created_at <= r.trade_time
                       AND (
                         other.closed_at IS NULL OR
                         other.closed_at >= r.trade_time
                       )
                  ) AS competing_execution
             FROM public.binance_demo_reconciliation_records r
            WHERE r.user_id = $1
              AND r.symbol = $2
              AND r.record_type = 'INCOME_FUNDING_FEE'
              AND r.trade_time >= $3::TIMESTAMPTZ
              AND r.trade_time <= $4::TIMESTAMPTZ
            ORDER BY r.id
            FOR UPDATE OF r`,
          [user_id, symbol,
            new Date(verifiedEntryTime).toISOString(),
            exec.execution_status === 'CLOSED'
              ? new Date(verifiedExitTime).toISOString()
              : new Date().toISOString(),
            execId],
        );

        let signedFundingFee = 0;
        for (const f of fundingRows.rows) {
          if (
            f.competing_execution ||
            (
              f.matched_execution_id !== null &&
              f.matched_execution_id !== execId
            )
          ) {
            throw new Error('Ambiguous funding ownership');
          }

          if (
            f.asset !== 'USDT' ||
            f.amount === null ||
            String(f.amount).trim() === '' ||
            !Number.isFinite(Number(f.amount))
          ) {
            throw new Error('Invalid funding financial evidence');
          }

          signedFundingFee += Number(f.amount);
          await claimReconciliationRecord(execId, f.id, query);
        }

        // Total commission: entry + exit commissions
        const totalCommission = entryCommission + exitCommission;

        // Net Realized P&L = Realized Trading P&L - Commissions + Signed Funding Income
        const netRealizedPnl = exec.execution_status === 'CLOSED'
          ? grossRealizedPnl - totalCommission + signedFundingFee
          : null;

        // Check if trade hit TP3 milestone
        let tp3ReachedAt = null;
        if (determinedExitReason === 'TAKE_PROFIT_3' && resolvedExitPrice !== null) {
          tp3ReachedAt = new Date(verifiedExitTime).toISOString();
        }

        // Persist reconciled financials to public.trade_executions
        await query(
          `UPDATE public.trade_executions
              SET actual_fill_price = $2::NUMERIC,
                  exit_fill_price = CASE WHEN $3::NUMERIC IS NOT NULL THEN $3::NUMERIC ELSE exit_fill_price END,
                  realized_pnl = CASE WHEN $4::NUMERIC IS NOT NULL THEN $4::NUMERIC ELSE realized_pnl END,
                  commission_usdt = $5::NUMERIC,
                  funding_fee_usdt = $6::NUMERIC,
                  net_realized_pnl = CASE WHEN $7::NUMERIC IS NOT NULL THEN $7::NUMERIC ELSE net_realized_pnl END,
                  exit_reason = COALESCE($8::VARCHAR, exit_reason),
                  tp3_reached_at = COALESCE(tp3_reached_at, $9::TIMESTAMPTZ),
                  reconciliation_status = 'RECONCILED',
                  last_reconciled_at = NOW()
            WHERE id = $1`,
          [
            execId,
            resolvedEntryPrice.toFixed(8),
            resolvedExitPrice ? resolvedExitPrice.toFixed(8) : null,
            exec.execution_status === 'CLOSED' ? grossRealizedPnl.toFixed(8) : null,
            totalCommission.toFixed(8),
            signedFundingFee.toFixed(8),
            netRealizedPnl !== null ? netRealizedPnl.toFixed(8) : null,
            determinedExitReason,
            tp3ReachedAt,
          ],
        );

        // Record lifecycle events idempotently into public.trade_lifecycle_events
        try {
          // 1. Entry Filled
          await query(
            `INSERT INTO public.trade_lifecycle_events (
               execution_id, user_id, symbol, event_type, source,
               exchange_order_id, client_order_id, order_type, side,
               price, quantity, event_time, payload
             ) VALUES ($1, $2, $3, 'ENTRY_FILLED', 'EXCHANGE_VERIFIED', $4, $5, 'MARKET', $6, $7, $8, $9, $10)
             ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
            [
              execId, user_id, symbol,
              exec.binance_order_id, exec.client_order_id,
              exec.side === 'LONG' ? 'BUY' : 'SELL',
              resolvedEntryPrice, verifiedEntryQty,
              new Date(verifiedEntryTime).toISOString(),
              JSON.stringify({ notional: exec.notional_usdt, leverage: exec.leverage }),
            ],
          );

          // 2. Trailing Armed
          if (exec.trailing_order_id || exec.trailing_client_algo_id) {
            await query(
              `INSERT INTO public.trade_lifecycle_events (
                 execution_id, user_id, symbol, event_type, source,
                 exchange_order_id, client_order_id, order_type, side,
                 price, activation_price, callback_rate, quantity, event_time, payload
               ) VALUES ($1, $2, $3, 'TRAILING_ARMED', 'INFERRED', $4, $5, 'TRAILING_STOP_MARKET', $6, $7, $8, 1.0, $9, $10, $11)
               ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
              [
                execId, user_id, symbol,
                exec.trailing_order_id, exec.trailing_client_algo_id,
                exec.side === 'LONG' ? 'SELL' : 'BUY',
                exec.tp1_price, exec.tp1_price, exec.quantity,
                exec.created_at,
                JSON.stringify({ note: 'Pre-placed with TP1 activation price and 1% callback rate' }),
              ],
            );
          }

          // 3. TP1 milestone
          if (exec.tp1_reached_at) {
            await query(
              `INSERT INTO public.trade_lifecycle_events (
                 execution_id, user_id, symbol, event_type, source,
                 price, event_time, payload
               ) VALUES ($1, $2, $3, 'TP1_REACHED', 'INFERRED', $4, $5, $6)
               ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
              [execId, user_id, symbol, exec.tp1_price, exec.tp1_reached_at, JSON.stringify({ verified: false, source: 'stored_milestone' })],
            );

          }

          // 4. TP2 milestone
          if (exec.tp2_reached_at) {
            await query(
              `INSERT INTO public.trade_lifecycle_events (
                 execution_id, user_id, symbol, event_type, source,
                 price, event_time, payload
               ) VALUES ($1, $2, $3, 'TP2_REACHED', 'INFERRED', $4, $5, $6)
               ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
              [execId, user_id, symbol, exec.tp2_price, exec.tp2_reached_at, JSON.stringify({ verified: false, source: 'stored_milestone' })],
            );

          }

          // 5. TP3 milestone
          if (tp3ReachedAt && resolvedExitPrice !== null) {
            await query(
              `INSERT INTO public.trade_lifecycle_events (
                 execution_id, user_id, symbol, event_type, source,
                 exchange_order_id, client_order_id, price, event_time, payload
               ) VALUES ($1, $2, $3, 'TP3_REACHED', 'EXCHANGE_VERIFIED', $4, $5, $6, $7, $8)
               ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
              [execId, user_id, symbol, exec.tp_order_id, exec.tp_client_algo_id, resolvedExitPrice, tp3ReachedAt, JSON.stringify({ verified: false, source: 'stored_milestone' })],
            );
          }

          // 6. Exit events
          if (exec.execution_status === 'CLOSED' && resolvedExitPrice !== null) {
            const exitTime = new Date(verifiedExitTime).toISOString();
            const exitPnl = grossRealizedPnl;
            if (determinedExitReason === 'TRAILING_STOP') {
              await query(
                `INSERT INTO public.trade_lifecycle_events (
                   execution_id, user_id, symbol, event_type, source,
                   exchange_order_id, client_order_id, order_type, side,
                   price, realized_pnl, event_time, payload
                 ) VALUES ($1, $2, $3, 'TRAILING_TRIGGERED', 'EXCHANGE_VERIFIED', $4, $5, 'TRAILING_STOP_MARKET', $6, $7, $8, $9, $10)
                 ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
                [
                  execId, user_id, symbol,
                  exec.trailing_order_id, exec.trailing_client_algo_id,
                  exec.side === 'LONG' ? 'SELL' : 'BUY',
                  resolvedExitPrice, exitPnl, exitTime,
                  JSON.stringify({ exitReason: determinedExitReason }),
                ],
              );
            } else if (determinedExitReason === 'STOP_LOSS') {
              await query(
                `INSERT INTO public.trade_lifecycle_events (
                   execution_id, user_id, symbol, event_type, source,
                   exchange_order_id, client_order_id, order_type, side,
                   price, realized_pnl, event_time, payload
                 ) VALUES ($1, $2, $3, 'STOP_LOSS_TRIGGERED', 'EXCHANGE_VERIFIED', $4, $5, 'STOP_MARKET', $6, $7, $8, $9, $10)
                 ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
                [
                  execId, user_id, symbol,
                  exec.sl_order_id, exec.sl_client_algo_id,
                  exec.side === 'LONG' ? 'SELL' : 'BUY',
                  resolvedExitPrice, exitPnl, exitTime,
                  JSON.stringify({ exitReason: determinedExitReason }),
                ],
              );
            }

            await query(
              `INSERT INTO public.trade_lifecycle_events (
                 execution_id, user_id, symbol, event_type, source,
                 price, realized_pnl, commission_usdt, event_time, payload
               ) VALUES ($1, $2, $3, 'CLOSED', 'EXCHANGE_VERIFIED', $4, $5, $6, $7, $8)
               ON CONFLICT (execution_id, event_type, source, event_time) DO NOTHING`,
              [
                execId, user_id, symbol,
                resolvedExitPrice, exitPnl, totalCommission, exitTime,
                JSON.stringify({ exitReason: determinedExitReason, netRealizedPnl }),
              ],
            );
          }
        } catch (evErr) { throw evErr; }

          await client.query('COMMIT');
          committed = true;
          totalReconciled++;

        } catch {
          syncError = 'One or more execution transactions failed.';
          console.warn('[TradePerformance] Execution reconciliation failed');

        } finally {
          if (!committed) {
            try {
              await client.query('ROLLBACK');
            } catch {
              discardClient = true;
              syncError = 'Reconciliation rollback failed.';
            }
          }

          client.release(discardClient);
        }
      }

      // Count unmatched trade fills
      const unmatchedRes = await query<{ count: string }>(
        `SELECT COUNT(*)::text as count
           FROM public.binance_demo_reconciliation_records
          WHERE user_id = $1 AND matched_execution_id IS NULL AND record_type = 'TRADE_FILL'`,
        [user_id],
      );
      totalUnmatched += Number(unmatchedRes.rows[0]?.count ?? 0);

      anyUserSucceeded = true;
    } catch (userErr) {
      const msg = userErr instanceof Error ? userErr.message : String(userErr);
      console.warn(`Reconciliation for user ${user_id} encountered an exchange error:`, msg);
      syncError = msg;
    }
  }

  // Update synchronization checkpoint
  const isStale = !anyUserSucceeded || Boolean(syncError);
  const prevCheckpoint = await getSyncCheckpoint();
  const effectiveReconciled = !isStale ? totalReconciled : prevCheckpoint.reconciledCount;
  const effectiveOpenPositions = !isStale ? totalOpenPositions : prevCheckpoint.openPositionsCount;

  await saveSyncCheckpoint({
    syncedAt: !isStale ? startedAt : (prevCheckpoint.syncedAt ?? startedAt),
    status: isStale ? 'STALE' : 'OK',
    reconciledCount: effectiveReconciled,
    openPositionsCount: effectiveOpenPositions,
    error: syncError,
  });

  return {
    ok: anyUserSucceeded && !isStale,
    syncedAt: !isStale ? startedAt : (prevCheckpoint.syncedAt ?? startedAt),
    reconciledCount: effectiveReconciled,
    openPositionsCount: effectiveOpenPositions,
    unmatchedCount: totalUnmatched,
    isStale,
    staleReason: isStale ? (syncError ?? 'Exchange communication failure') : undefined,
    error: syncError,
  };
}

/**
 * Returns unmatched exchange trades for admin reporting inspection.
 */
export async function getUnmatchedExchangeTrades(limit = 50): Promise<UnmatchedExchangeTrade[]> {
  try {
    const res = await query<{
      id: string;
      user_id: number;
      symbol: string;
      order_id: string;
      trade_time: string;
      raw_payload: Record<string, unknown>;
    }>(
      `SELECT id::TEXT, user_id, symbol, order_id, trade_time::TEXT, raw_payload
         FROM public.binance_demo_reconciliation_records
        WHERE matched_execution_id IS NULL AND record_type = 'TRADE_FILL'
        ORDER BY trade_time DESC
        LIMIT $1`,
      [limit],
    );

    return res.rows.map((row) => {
      const p = row.raw_payload;
      return {
        id: row.id,
        userId: row.user_id,
        symbol: row.symbol,
        orderId: row.order_id,
        side: (p.side === 'SELL' ? 'SELL' : 'BUY') as 'BUY' | 'SELL',
        price: Number(p.price ?? 0),
        qty: Number(p.qty ?? 0),
        realizedPnl: Number(p.realizedPnl ?? 0),
        commission: Number(p.commission ?? 0),
        commissionAsset: String(p.commissionAsset ?? 'USDT'),
        time: row.trade_time,
      };
    });
  } catch {
    return [];
  }
}
