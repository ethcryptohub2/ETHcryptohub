import fs from 'node:fs';

const pass = fs.readFileSync('C:\\SmartExit-Staging-Backups\\libpq\\pgpass.conf', 'utf8').trim().split(':').pop();
process.env.SUPABASE_DB_HOST = 'aws-0-ap-southeast-2.pooler.supabase.com';
process.env.SUPABASE_DB_PORT = '5432';
process.env.SUPABASE_DB_NAME = 'postgres';
process.env.SUPABASE_DB_USER = 'postgres.ghecpkpaxbrvehquhzkr';
process.env.SUPABASE_DB_PASSWORD = pass;
process.env.SUPABASE_DB_REJECT_UNAUTHORIZED = 'false';

const { query } = await import('../lib/db.ts');

const TARGETS = [197, 200, 203, 208, 216, 220, 254];
for (const id of TARGETS) {
  const exec = (await query('SELECT id, symbol, side, execution_status, exit_reason, actual_fill_price, exit_fill_price, tp1_reached_at, tp2_reached_at, tp3_reached_at, sl_client_algo_id, tp_client_algo_id, trailing_client_algo_id FROM public.trade_executions WHERE id = $1', [id])).rows[0];
  const fills = (await query('SELECT exchange_id, order_id, client_order_id, trade_time, amount, raw_payload FROM public.binance_demo_reconciliation_records WHERE matched_execution_id = $1 AND record_type = $2', [id, 'TRADE_FILL'])).rows;
  console.log(`\n--- EXEC ${id} ${exec.symbol} ---`);
  console.log(`DB exit_reason: ${exec.exit_reason} | TP milestones: tp1=${exec.tp1_reached_at ? exec.tp1_reached_at.toISOString() : 'NULL'} tp2=${exec.tp2_reached_at ? exec.tp2_reached_at.toISOString() : 'NULL'} tp3=${exec.tp3_reached_at ? exec.tp3_reached_at.toISOString() : 'NULL'}`);
  console.log(`Client Algo IDs: sl=${exec.sl_client_algo_id} tp3=${exec.tp_client_algo_id} trailing=${exec.trailing_client_algo_id}`);
  for (const f of fills) {
    const p = f.raw_payload;
    console.log(`  Fill: [${p.side}] ${p.qty} @ ${p.price} | realizedPnl: ${p.realizedPnl} | orderId: ${f.order_id} | time: ${new Date(p.time).toISOString()}`);
    // Check if there is an ORDER record for this orderId to get clientOrderId
    const ord = (await query('SELECT client_order_id, raw_payload FROM public.binance_demo_reconciliation_records WHERE order_id = $1 AND record_type = $2', [f.order_id, 'ORDER'])).rows[0];
    if (ord) {
      console.log(`    Order record clientOrderId: ${ord.client_order_id || ord.raw_payload?.clientOrderId} | type: ${ord.raw_payload?.type}`);
    }
  }
}

process.exit(0);
