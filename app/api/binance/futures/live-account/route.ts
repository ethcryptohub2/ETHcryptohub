import { AuthError, requireUser } from '../../../../../lib/auth';
import { isBinanceSignedReadAllowed } from '../../../../../lib/binance-demo-access';
import { createBinanceEnvironmentAdapter } from '../../../../../lib/binance-futures';
import { LiveAccessError, requireLiveEligibility } from '../../../../../lib/live-trading-access';
import { listUserExecutions } from '../../../../../lib/trading-execution';
import { z } from 'zod';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
const position = z.object({
  symbol: z.string(), positionAmt: z.string(), entryPrice: z.string(), unRealizedProfit: z.string(),
});
const order = z.object({ symbol: z.string(), side: z.string(), type: z.string(), status: z.string() });
const protection = z.object({
  symbol: z.string(), side: z.string(), orderType: z.string(), algoStatus: z.string(),
});

export async function GET() {
  try {
    const user = await requireUser();
    await requireLiveEligibility(user.id);
    const history = await listUserExecutions(user.id, { page: 1, environment: 'LIVE', exchange: 'BINANCE' });
    const executions = history.items.map((item) => ({
      id: item.id, symbol: item.symbol, side: item.side, status: item.execution_status,
      realizedPnl: item.realized_pnl,
    }));
    if (!isBinanceSignedReadAllowed('LIVE')) {
      return Response.json({ data: { executions, account: null } }, { headers });
    }
    const adapter = await createBinanceEnvironmentAdapter(user.id, 'LIVE');
    const [positions, orders, protections] = await Promise.all([
      adapter.request('GET', '/fapi/v3/positionRisk').then((data) => z.array(position).parse(data)),
      adapter.request('GET', '/fapi/v1/openOrders').then((data) => z.array(order).parse(data)),
      adapter.request('GET', '/fapi/v1/openAlgoOrders').then((data) => z.array(protection).parse(data)),
    ]);
    return Response.json({ data: { executions, account: {
      positions: positions.filter((row) => Number(row.positionAmt) !== 0), orders, protections,
    } } }, { headers });
  } catch (error) {
    if (error instanceof AuthError || error instanceof LiveAccessError) {
      return Response.json({ error: error.message }, { status: error.status, headers });
    }
    return Response.json({ error: 'Live account details are unavailable.' }, { status: 503, headers });
  }
}
