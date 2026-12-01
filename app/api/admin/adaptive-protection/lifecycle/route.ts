import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '@/lib/auth';
import { query } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const searchParams = request.nextUrl.searchParams;
    const executionId = searchParams.get('executionId');

    // If specific execution requested, return execution plus full lifecycle timeline
    if (executionId) {
      const execRes = await query<Record<string, unknown>>(
        `SELECT id, user_id, symbol, side, strategy,
                entry_price, actual_fill_price, quantity,
                stop_loss, tp1_price, tp2_price, tp3_price,
                sl_order_id, sl_client_algo_id, tp_order_id, tp_client_algo_id,
                trailing_order_id, trailing_client_algo_id,
                exit_fill_price, exit_reason, realized_pnl, net_realized_pnl, commission_usdt,
                execution_status, created_at, closed_at,
                progressive_sl_stage, progressive_sl_price,
                progressive_sl_order_id, progressive_sl_client_algo_id,
                last_progressive_sl_update_at,
                max_favorable_progress, max_favorable_price, mfe_percent,
                tp1_reached_at, tp2_reached_at, tp3_reached_at
           FROM public.trade_executions
          WHERE id = $1`,
        [executionId],
      );

      if (!execRes.rows[0]) {
        return NextResponse.json({ error: 'Trade execution not found' }, { status: 404 });
      }

      const eventsRes = await query<Record<string, unknown>>(
        `SELECT id, execution_id, user_id, symbol, event_type, source,
                exchange_order_id, client_order_id, order_type, side,
                price, activation_price, callback_rate, quantity,
                realized_pnl, commission_usdt, event_time, created_at, payload
           FROM public.trade_lifecycle_events
          WHERE execution_id = $1
          ORDER BY event_time ASC, id ASC`,
        [executionId],
      );

      return NextResponse.json(
        {
          execution: execRes.rows[0],
          events: eventsRes.rows,
        },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } },
      );
    }

    // Default list: recent executions with progressive protection tracking
    const listRes = await query<Record<string, unknown>>(`
      SELECT id, user_id, symbol, side, strategy,
             entry_price, actual_fill_price, quantity,
             stop_loss, tp1_price, tp2_price, tp3_price,
             sl_order_id, sl_client_algo_id, tp_order_id, tp_client_algo_id,
             trailing_order_id, trailing_client_algo_id,
             exit_fill_price, exit_reason, realized_pnl, net_realized_pnl,
             execution_status, created_at, closed_at,
             progressive_sl_stage, progressive_sl_price,
             progressive_sl_order_id, progressive_sl_client_algo_id,
             last_progressive_sl_update_at,
             max_favorable_progress, max_favorable_price, mfe_percent,
             tp1_reached_at, tp2_reached_at, tp3_reached_at
        FROM public.trade_executions
       ORDER BY (closed_at IS NULL) DESC, id DESC
       LIMIT 50
    `);

    return NextResponse.json(
      { executions: listRes.rows },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Error in adaptive protection lifecycle API:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal Server Error' },
      { status: 500 },
    );
  }
}
