import { writeFile } from 'node:fs/promises';

const { query, pool } = await import('../lib/db.ts');

const output = process.argv.find((argument) => argument.startsWith('--output='))?.slice(9);

async function rows(sql, values = []) {
  return (await query(sql, values)).rows;
}

function number(value) {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function main() {
  const generatedAt = new Date().toISOString();
  const [signals, executions, reconciliation, protectionFailures, protectionEvidence, missingFinancials, tpIntegrity] = await Promise.all([
    rows(`SELECT scanner_type, side, status, entry_status, COUNT(*)::int AS count,
                 ROUND(AVG(setup_score), 2)::float8 AS average_score
            FROM public.market_signals
           GROUP BY scanner_type, side, status, entry_status
           ORDER BY scanner_type, side, status, entry_status`),
    rows(`SELECT strategy, side, execution_status, COALESCE(exit_reason, 'MISSING') AS exit_reason,
                 COUNT(*)::int AS count,
                 COUNT(*) FILTER (WHERE net_realized_pnl > 0)::int AS wins,
                 COUNT(*) FILTER (WHERE net_realized_pnl < 0)::int AS losses,
                 ROUND(SUM(COALESCE(net_realized_pnl, 0)), 8)::float8 AS net_pnl,
                 ROUND(SUM(COALESCE(commission_usdt, 0)), 8)::float8 AS commissions,
                 ROUND(SUM(COALESCE(funding_fee_usdt, 0)), 8)::float8 AS funding
            FROM public.trade_executions
           WHERE environment = 'DEMO'
           GROUP BY strategy, side, execution_status, COALESCE(exit_reason, 'MISSING')
           ORDER BY strategy, side, execution_status, exit_reason`),
    rows(`SELECT record_type, COUNT(*)::int AS count,
                 COUNT(*) FILTER (WHERE matched_execution_id IS NULL)::int AS unmatched,
                 ROUND(SUM(COALESCE(amount, 0)), 8)::float8 AS amount
            FROM public.binance_demo_reconciliation_records
           GROUP BY record_type ORDER BY record_type`),
    rows(`SELECT id::text, signal_id::text, symbol, side, strategy, execution_status,
                 protection_status, error_code, error_message, created_at, updated_at,
                 sl_order_id, tp_order_id, trailing_order_id,
                 sl_client_algo_id, tp_client_algo_id, trailing_client_algo_id
            FROM public.trade_executions
           WHERE environment = 'DEMO' AND execution_status = 'PROTECTION_FAILED'
           ORDER BY created_at`),
    rows(`SELECT execution.id::text AS execution_id, execution.symbol,
                 record.record_type, record.exchange_id, record.order_id, record.client_order_id,
                 record.trade_time, record.amount::text, record.matched_execution_id::text,
                 record.raw_payload->>'status' AS order_status,
                 record.raw_payload->>'side' AS exchange_side,
                 record.raw_payload->>'positionSide' AS position_side,
                 record.raw_payload->>'realizedPnl' AS exchange_realized_pnl,
                 record.raw_payload->>'commission' AS exchange_commission
            FROM public.trade_executions execution
            LEFT JOIN public.binance_demo_reconciliation_records record
              ON record.user_id = execution.user_id
             AND record.symbol = execution.symbol
             AND record.trade_time BETWEEN execution.created_at - INTERVAL '10 minutes'
                                       AND execution.created_at + INTERVAL '2 hours'
           WHERE execution.environment = 'DEMO'
             AND execution.execution_status = 'PROTECTION_FAILED'
           ORDER BY execution.id, record.trade_time, record.id`),
    rows(`SELECT COUNT(*)::int AS closed,
                 COUNT(*) FILTER (WHERE exit_reason IS NULL)::int AS missing_exit_reason,
                 COUNT(*) FILTER (WHERE realized_pnl IS NULL)::int AS missing_realized_pnl,
                 COUNT(*) FILTER (WHERE commission_usdt IS NULL)::int AS missing_commission,
                 COUNT(*) FILTER (WHERE net_realized_pnl IS NULL)::int AS missing_net_pnl,
                 COUNT(*) FILTER (WHERE exit_fill_price IS NULL)::int AS missing_exit_fill
            FROM public.trade_executions
           WHERE environment = 'DEMO' AND execution_status = 'CLOSED'`),
    rows(`SELECT COUNT(*) FILTER (WHERE tp3_reached_at IS NOT NULL)::int AS tp3_count,
                 COUNT(*) FILTER (WHERE tp3_reached_at IS NOT NULL AND tp1_reached_at IS NULL)::int AS tp3_missing_tp1,
                 COUNT(*) FILTER (WHERE tp3_reached_at IS NOT NULL AND tp2_reached_at IS NULL)::int AS tp3_missing_tp2,
                 COUNT(*) FILTER (WHERE tp1_reached_at IS NOT NULL AND tp2_reached_at = tp1_reached_at)::int AS identical_tp1_tp2,
                 COUNT(*) FILTER (WHERE exit_reason = 'TAKE_PROFIT_3' AND net_realized_pnl < 0)::int AS negative_tp3_net
            FROM public.trade_executions
           WHERE environment = 'DEMO'`),
  ]);

  const closed = executions.filter((row) => row.execution_status === 'CLOSED');
  const wins = closed.reduce((sum, row) => sum + Number(row.wins), 0);
  const losses = closed.reduce((sum, row) => sum + Number(row.losses), 0);
  const grossProfit = await rows(`SELECT
      ROUND(SUM(net_realized_pnl) FILTER (WHERE net_realized_pnl > 0), 8)::float8 AS gross_profit,
      ROUND(ABS(SUM(net_realized_pnl) FILTER (WHERE net_realized_pnl < 0)), 8)::float8 AS gross_loss,
      ROUND(AVG(net_realized_pnl), 8)::float8 AS expectancy,
      ROUND(SUM(net_realized_pnl), 8)::float8 AS net_pnl
    FROM public.trade_executions
    WHERE environment='DEMO' AND execution_status='CLOSED' AND net_realized_pnl IS NOT NULL`);
  const aggregate = grossProfit[0] ?? {};
  const grossLoss = number(aggregate.gross_loss);
  const report = {
    generatedAt,
    source: 'Staging PostgreSQL plus persisted Binance Demo reconciliation evidence',
    limitations: [
      'MFE and MAE are not stored for historical executions; they cannot be reconstructed without complete chronological mark-price candles.',
      'Unmatched exchange rows are reported but are not guessed into financial fields.',
      'This audit does not treat TP milestone timestamps as exchange fills unless matching venue evidence exists.',
    ],
    headline: {
      closedWithVerifiedNetPnl: wins + losses,
      wins,
      losses,
      winRate: wins + losses ? wins / (wins + losses) : null,
      profitFactor: grossLoss && grossLoss > 0 ? number(aggregate.gross_profit) / grossLoss : null,
      expectancy: number(aggregate.expectancy),
      netPnl: number(aggregate.net_pnl),
    },
    signals,
    executions,
    reconciliation,
    protectionFailures,
    protectionEvidence,
    missingFinancials: missingFinancials[0] ?? {},
    tpIntegrity: tpIntegrity[0] ?? {},
  };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (output) await writeFile(output, serialized, 'utf8');
  process.stdout.write(serialized);
}

try {
  await main();
} finally {
  await pool().end();
}
