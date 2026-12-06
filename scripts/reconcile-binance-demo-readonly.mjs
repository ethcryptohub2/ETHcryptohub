import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { pool, query, assertDatabaseTargetIsolation } from '../lib/db.ts';
import { createBinanceEnvironmentAdapter } from '../lib/binance-futures.ts';
import {
  listOpenBinanceAlgoOrders,
  queryBinanceAlgoOrder,
} from '../lib/binance-algo-orders.ts';
import { fetchBoundedHistory } from '../lib/bounded-history.ts';

const STAGING_PROJECT_REF = 'ghecpkpaxbrvehquhzkr';
const READ_ONLY_PATHS = new Set([
  '/fapi/v3/positionRisk',
  '/fapi/v1/openOrders',
  '/fapi/v1/order',
  '/fapi/v1/openAlgoOrders',
  '/fapi/v1/algoOrder',
  '/fapi/v1/userTrades',
  '/fapi/v1/income',
]);
const outputPath = process.argv.find((argument) => argument.startsWith('--output='))?.slice(9);

const positionSchema = z.object({
  symbol: z.string(),
  positionAmt: z.string(),
  entryPrice: z.string(),
  markPrice: z.string(),
  unRealizedProfit: z.string(),
  leverage: z.string().optional(),
}).passthrough();
const orderSchema = z.object({
  orderId: z.union([z.number(), z.string()]),
  status: z.string(),
  type: z.string().optional(),
  side: z.string().optional(),
  stopPrice: z.string().optional(),
  avgPrice: z.string().optional(),
  executedQty: z.string().optional(),
  clientOrderId: z.string().optional(),
}).passthrough();
const tradeSchema = z.object({
  orderId: z.union([z.number(), z.string()]),
  side: z.enum(['BUY', 'SELL']),
  price: z.string(),
  qty: z.string(),
  realizedPnl: z.string(),
  commission: z.string().optional(),
  commissionAsset: z.string().optional(),
  time: z.number(),
}).passthrough();
const incomeSchema = z.object({
  incomeType: z.string(),
  income: z.string(),
  asset: z.string(),
  time: z.number(),
}).passthrough();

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
    throw new Error('Binance Demo reconciliation requires the verified SmartExit Staging database.');
  }
}

function finite(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numericId(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) ? value : null;
}

async function main() {
  assertVerifiedStagingTarget();
  const result = await query(`
    SELECT id::text AS execution_id,user_id,symbol,side,execution_status,
           quantity::text AS quantity,created_at::text AS created_at,
           closed_at::text AS closed_at,binance_order_id,client_order_id,
           sl_order_id,tp_order_id,trailing_order_id,exit_order_id,
           sl_client_algo_id,tp_client_algo_id,trailing_client_algo_id,
           progressive_sl_order_id,progressive_sl_client_algo_id,
           tp1_reached_at::text AS tp1_reached_at,
           tp2_reached_at::text AS tp2_reached_at,
           tp3_reached_at::text AS tp3_reached_at,
           error_code
      FROM public.trade_executions
     WHERE exchange='BINANCE'
       AND environment='DEMO'
       AND execution_status IN ('ENTRY_FILLED','PROTECTED','PROTECTION_FAILED')
       AND created_at >= NOW()-INTERVAL '30 days'
     ORDER BY created_at DESC
  `);

  const report = {
    mode: 'read-only',
    databaseProjectRef: STAGING_PROJECT_REF,
    exchangeBase: 'https://demo-fapi.binance.com',
    executionsChecked: result.rows.length,
    exchangeRequestsAreGetOnly: true,
    executionResults: [],
    failures: {},
    tpMilestoneEvidence: 'Binance userTrades are collected; TP1/TP2 have no dedicated stored exchange-order references.',
  };
  const rowsByUser = new Map();
  for (const row of result.rows) {
    const userRows = rowsByUser.get(row.user_id) ?? [];
    userRows.push(row);
    rowsByUser.set(row.user_id, userRows);
  }

  for (const [userId, userRows] of rowsByUser) {
    let adapter;
    try {
      adapter = await createBinanceEnvironmentAdapter(userId, 'DEMO');
    } catch (error) {
      report.failures.credentials = error instanceof Error ? error.message : 'BINANCE_DEMO_CREDENTIALS_UNAVAILABLE';
      continue;
    }
    const readOnlyAdapter = {
      request: async (method, path, parameters = {}) => {
        if (method !== 'GET' || !READ_ONLY_PATHS.has(path)) {
          throw new Error('READ_ONLY_ENDPOINT_NOT_ALLOWED');
        }
        return adapter.request('GET', path, parameters);
      },
    };
    const read = (path, parameters = {}) => readOnlyAdapter.request('GET', path, parameters);

    let positions = [];
    try {
      const parsed = z.array(positionSchema).safeParse(await read('/fapi/v3/positionRisk'));
      if (!parsed.success) throw new Error('INVALID_BINANCE_DEMO_POSITION_RESPONSE');
      positions = parsed.data;
    } catch (error) {
      report.failures.positionRisk = error instanceof Error ? error.message : 'POSITION_RISK_READ_FAILED';
    }

    const symbols = [...new Set(userRows.map((row) => row.symbol))];
    for (const symbol of symbols) {
      const symbolRows = userRows.filter((row) => row.symbol === symbol);
      const startTime = Math.max(
        0,
        Math.min(...symbolRows.map((row) => Date.parse(row.created_at))) - 120_000,
      );
      const endTime = Math.min(
        Date.now(),
        Math.max(...symbolRows.map((row) => row.closed_at ? Date.parse(row.closed_at) : Date.now())),
      );
      const symbolFailure = {};
      let openOrders = [];
      let openAlgoOrders = [];
      let trades = [];
      let income = [];
      try {
        const parsed = z.array(orderSchema).safeParse(await read('/fapi/v1/openOrders', { symbol }));
        if (!parsed.success) throw new Error('INVALID_BINANCE_DEMO_OPEN_ORDERS_RESPONSE');
        openOrders = parsed.data;
      } catch (error) {
        symbolFailure.openOrders = error instanceof Error ? error.message : 'OPEN_ORDERS_READ_FAILED';
      }
      try {
        openAlgoOrders = await listOpenBinanceAlgoOrders(readOnlyAdapter, symbol);
      } catch (error) {
        symbolFailure.openAlgoOrders = error instanceof Error ? error.message : 'OPEN_ALGO_ORDERS_READ_FAILED';
      }
      try {
        const raw = await fetchBoundedHistory(
          (parameters) => read('/fapi/v1/userTrades', { symbol, ...parameters }),
          symbol,
          startTime,
          endTime,
          1000,
          { maxRequests: 20 },
        );
        const parsed = z.array(tradeSchema).safeParse(raw);
        if (!parsed.success) throw new Error('INVALID_BINANCE_DEMO_TRADE_RESPONSE');
        trades = parsed.data;
      } catch (error) {
        symbolFailure.userTrades = error instanceof Error ? error.message : 'USER_TRADES_READ_FAILED';
      }
      try {
        const raw = await fetchBoundedHistory(
          (parameters) => read('/fapi/v1/income', { symbol, ...parameters }),
          symbol,
          startTime,
          endTime,
          1000,
          { maxRequests: 20 },
        );
        const parsed = z.array(incomeSchema).safeParse(raw);
        if (!parsed.success) throw new Error('INVALID_BINANCE_DEMO_INCOME_RESPONSE');
        income = parsed.data;
      } catch (error) {
        symbolFailure.income = error instanceof Error ? error.message : 'INCOME_READ_FAILED';
      }

      for (const row of symbolRows) {
        const position = positions.find((item) => item.symbol === symbol && finite(item.positionAmt) !== 0);
        const expectedSignedQuantity = finite(row.quantity) === null
          ? null
          : finite(row.quantity) * (row.side === 'LONG' ? 1 : -1);
        const actualPositionAmount = position ? finite(position.positionAmt) : 0;
        const expectedAlgoRefs = [
          { role: 'STOP_LOSS', id: row.progressive_sl_order_id ?? row.sl_order_id, clientId: row.progressive_sl_client_algo_id ?? row.sl_client_algo_id },
          { role: 'TP3', id: row.tp_order_id, clientId: row.tp_client_algo_id },
          { role: 'TRAILING_STOP', id: row.trailing_order_id, clientId: row.trailing_client_algo_id },
        ].filter((reference) => reference.id || reference.clientId);
        const protections = [];
        for (const reference of expectedAlgoRefs) {
          const matchingOpenOrder = openAlgoOrders.find((order) =>
            (reference.id && String(order.algoId) === String(reference.id)) ||
            (reference.clientId && order.clientAlgoId === reference.clientId),
          );
          let queriedStatus = null;
          let queryFailure = null;
          try {
            const identifier = numericId(reference.id)
              ? { algoId: reference.id }
              : reference.clientId ? { clientAlgoId: reference.clientId } : null;
            if (identifier) {
              const raw = await queryBinanceAlgoOrder(readOnlyAdapter, symbol, identifier);
              queriedStatus = raw && typeof raw === 'object' && 'algoStatus' in raw
                ? String(raw.algoStatus)
                : 'UNRECOGNIZED_RESPONSE';
            }
          } catch (error) {
            queryFailure = error instanceof Error ? error.message : 'ALGO_ORDER_QUERY_FAILED';
          }
          protections.push({
            role: reference.role,
            openOrderFound: Boolean(matchingOpenOrder),
            openOrderStatus: matchingOpenOrder?.algoStatus ?? null,
            queriedStatus,
            queryFailure,
          });
        }

        const orderReferences = [
          ['ENTRY', row.binance_order_id],
          ['EXIT', row.exit_order_id],
        ].filter(([, id]) => numericId(id));
        const queriedOrders = [];
        for (const [role, orderId] of orderReferences) {
          try {
            const raw = await read('/fapi/v1/order', { symbol, orderId });
            const parsed = orderSchema.safeParse(raw);
            queriedOrders.push({
              role,
              status: parsed.success ? parsed.data.status : 'UNRECOGNIZED_RESPONSE',
            });
          } catch (error) {
            queriedOrders.push({
              role,
              status: 'QUERY_FAILED',
              error: error instanceof Error ? error.message : 'ORDER_QUERY_FAILED',
            });
          }
        }

        const relatedOrderIds = new Set([
          row.binance_order_id,
          row.exit_order_id,
          row.sl_order_id,
          row.tp_order_id,
          row.trailing_order_id,
          row.progressive_sl_order_id,
        ].filter(Boolean).map(String));
        const relatedTrades = trades.filter((trade) => relatedOrderIds.has(String(trade.orderId)));
        const realizedPnl = relatedTrades.reduce((sum, trade) => sum + (finite(trade.realizedPnl) ?? 0), 0);
        const commissionByAsset = Object.fromEntries(
          [...new Set(relatedTrades.map((trade) => trade.commissionAsset ?? 'UNKNOWN'))].map((asset) => [
            asset,
            relatedTrades
              .filter((trade) => (trade.commissionAsset ?? 'UNKNOWN') === asset)
              .reduce((sum, trade) => sum + (finite(trade.commission ?? 0) ?? 0), 0),
          ]),
        );
        const incomeTotals = Object.fromEntries(
          [...new Set(income.map((item) => item.incomeType))].map((type) => [
            type,
            income.filter((item) => item.incomeType === type)
              .reduce((sum, item) => sum + (finite(item.income) ?? 0), 0),
          ]),
        );
        report.executionResults.push({
          executionId: row.execution_id,
          symbol,
          databaseStatus: row.execution_status,
          recordedErrorCode: row.error_code,
          expectedSignedQuantity,
          actualPositionAmount,
          positionMatchesExecution: expectedSignedQuantity === null
            ? false
            : Math.abs(expectedSignedQuantity - actualPositionAmount) <= 1e-8,
          openRegularOrderCount: openOrders.length,
          openAlgoOrderCount: openAlgoOrders.length,
          queriedOrders,
          protections,
          userTradesReturned: trades.length,
          executionReferenceFills: relatedTrades.length,
          executionReferenceRealizedPnl: realizedPnl,
          executionReferenceCommissionByAsset: commissionByAsset,
          symbolUserTradesRealizedPnl: trades.reduce((sum, trade) => sum + (finite(trade.realizedPnl) ?? 0), 0),
          symbolUserTradesCommissionByAsset: Object.fromEntries(
            [...new Set(trades.map((trade) => trade.commissionAsset ?? 'UNKNOWN'))].map((asset) => [
              asset,
              trades.filter((trade) => (trade.commissionAsset ?? 'UNKNOWN') === asset)
                .reduce((sum, trade) => sum + (finite(trade.commission ?? 0) ?? 0), 0),
            ]),
          ),
          incomeTotals,
          recordedTpMilestones: {
            tp1: row.tp1_reached_at,
            tp2: row.tp2_reached_at,
            tp3: row.tp3_reached_at,
          },
          failures: symbolFailure,
        });
      }
      if (Object.keys(symbolFailure).length) report.failures[symbol] = symbolFailure;
    }
  }

  if (outputPath) await writeFile(resolve(outputPath), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

try {
  await main();
} finally {
  await pool().end();
}
