import fs from 'node:fs';

const pass = fs.readFileSync('C:\\SmartExit-Staging-Backups\\libpq\\pgpass.conf', 'utf8').trim().split(':').pop();
process.env.SUPABASE_DB_HOST = 'aws-0-ap-southeast-2.pooler.supabase.com';
process.env.SUPABASE_DB_PORT = '5432';
process.env.SUPABASE_DB_NAME = 'postgres';
process.env.SUPABASE_DB_USER = 'postgres.ghecpkpaxbrvehquhzkr';
process.env.SUPABASE_DB_PASSWORD = pass;
process.env.SUPABASE_DB_REJECT_UNAUTHORIZED = 'false';

const { query } = await import('../lib/db.ts');

const tpExits = (await query(`
  SELECT id, symbol, side, execution_status, exit_reason, entry_price, actual_fill_price, exit_fill_price,
         tp1_price, tp2_price, tp3_price, stop_loss,
         sl_order_id, tp_order_id, trailing_order_id, exit_order_id,
         sl_client_algo_id, tp_client_algo_id, trailing_client_algo_id, exit_client_order_id,
         created_at, closed_at
    FROM public.trade_executions
   WHERE exit_reason IN ('TAKE_PROFIT_1', 'TAKE_PROFIT_2')
   ORDER BY id ASC
`)).rows;

console.log(`Found ${tpExits.length} executions with exit_reason TAKE_PROFIT_1 or TAKE_PROFIT_2:`);

for (const exec of tpExits) {
  // Find matched reconciliation records
  const fills = (await query(`
    SELECT exchange_id, order_id, client_order_id, record_type, amount, raw_payload
      FROM public.binance_demo_reconciliation_records
     WHERE matched_execution_id = $1 AND record_type = 'TRADE_FILL'
  `, [exec.id])).rows;

  const orders = (await query(`
    SELECT exchange_id, order_id, client_order_id, record_type, raw_payload
      FROM public.binance_demo_reconciliation_records
     WHERE symbol = $1 AND record_type = 'ORDER'
       AND order_id = ANY($2::text[])
  `, [exec.symbol, fills.map(f => String(f.order_id))])).rows;

  console.log(`\nEXEC ${exec.id} ${exec.symbol} (${exec.side}) | Current Exit Reason: ${exec.exit_reason}`);
  console.log(`  Target Algos: SL=${exec.sl_client_algo_id} TP3=${exec.tp_client_algo_id} Trailing=${exec.trailing_client_algo_id}`);
  console.log(`  Exit Price: ${exec.exit_fill_price} | TP1: ${exec.tp1_price} | TP2: ${exec.tp2_price} | TP3: ${exec.tp3_price}`);

  for (const f of fills) {
    const ord = orders.find(o => String(o.order_id) === String(f.order_id));
    const cOrdId = ord?.client_order_id || ord?.raw_payload?.clientOrderId || f.client_order_id || f.raw_payload?.clientOrderId;
    console.log(`  Fill Order: ${f.order_id} | ClientOrderId: ${cOrdId} | side: ${f.raw_payload?.side} | price: ${f.raw_payload?.price} | qty: ${f.raw_payload?.qty} | pnl: ${f.raw_payload?.realizedPnl}`);
  }
}

process.exit(0);
