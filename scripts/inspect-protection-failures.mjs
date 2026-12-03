import { createBinanceEnvironmentAdapter } from '../lib/binance-futures.ts';
import { pool, query } from '../lib/db.ts';

function sanitizeOrder(order) {
  if (!order || typeof order !== 'object') return null;
  return {
    symbol: order.symbol ?? null,
    orderId: order.orderId === undefined ? null : String(order.orderId),
    clientOrderId: order.clientOrderId ?? order.origClientOrderId ?? null,
    status: order.status ?? null,
    side: order.side ?? null,
    type: order.type ?? null,
    avgPrice: order.avgPrice ?? null,
    executedQty: order.executedQty ?? null,
    updateTime: order.updateTime ?? null,
  };
}

async function main() {
  const failures = await query(`SELECT id::text, user_id, symbol, side, client_order_id,
      sl_client_algo_id, tp_client_algo_id, trailing_client_algo_id, created_at, error_message
    FROM public.trade_executions
    WHERE environment='DEMO' AND execution_status='PROTECTION_FAILED'
    ORDER BY created_at`);
  const inspected = [];
  for (const failure of failures.rows) {
    const adapter = await createBinanceEnvironmentAdapter(failure.user_id, 'DEMO');
    const positions = await adapter.request('GET', '/fapi/v3/positionRisk', { symbol: failure.symbol });
    let entryOrder = null;
    let entryOrderError = null;
    if (failure.client_order_id) {
      try {
        entryOrder = sanitizeOrder(await adapter.request('GET', '/fapi/v1/order', {
          symbol: failure.symbol,
          origClientOrderId: failure.client_order_id,
        }));
      } catch (error) {
        entryOrderError = error instanceof Error ? error.message : 'Entry order lookup failed.';
      }
    }
    const algoOrders = [];
    for (const clientAlgoId of [failure.sl_client_algo_id, failure.tp_client_algo_id, failure.trailing_client_algo_id]) {
      if (!clientAlgoId) continue;
      try {
        const algo = await adapter.request('GET', '/fapi/v1/algoOrder', { clientAlgoId });
        algoOrders.push({ clientAlgoId, status: algo?.algoStatus ?? algo?.status ?? null, algoId: algo?.algoId === undefined ? null : String(algo.algoId) });
      } catch (error) {
        algoOrders.push({ clientAlgoId, error: error instanceof Error ? error.message : 'Algo order lookup failed.' });
      }
    }
    inspected.push({
      executionId: failure.id,
      symbol: failure.symbol,
      intendedSide: failure.side,
      createdAt: failure.created_at,
      storedError: failure.error_message,
      position: Array.isArray(positions) ? positions.map((position) => ({
        symbol: position.symbol,
        positionAmt: position.positionAmt,
        entryPrice: position.entryPrice,
        markPrice: position.markPrice,
        unRealizedProfit: position.unRealizedProfit,
        updateTime: position.updateTime,
      })) : [],
      entryOrder,
      entryOrderError,
      algoOrders,
    });
  }
  process.stdout.write(`${JSON.stringify({ inspectedAt: new Date().toISOString(), failures: inspected }, null, 2)}\n`);
}

try {
  await main();
} finally {
  await pool().end();
}
