import * as db from './db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;

export type SignalScannerType = 'STANDARD' | 'HIGH_RISK';

export interface SignalHistoryFilters {
  page: number;
  pageSize: number;
  scannerType?: SignalScannerType;
  side?: 'LONG' | 'SHORT';
  timeframe?: string;
  status?: string;
  symbol?: string;
  strategy?: string;
  from?: string;
  to?: string;
  successful?: boolean;
}

const activeSignalSql = `s.status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')
  AND s.generated_at <= statement_timestamp() AND s.expires_at > statement_timestamp()
  AND public.signal_quality_allows(s.id)`;
const successfulSignalSql = `EXISTS (
  SELECT 1 FROM public.signal_events success_event
   WHERE success_event.signal_id = s.id
     AND success_event.event_type IN ('TP1_HIT', 'TP2_HIT', 'TP3_HIT')
)`;

function filterSql(filters: SignalHistoryFilters) {
  const values: unknown[] = [];
  const clauses: string[] = [
    `(s.status NOT IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT') OR public.signal_quality_allows(s.id))`,
  ];
  const add = (clause: (index: number) => string, value: unknown) => {
    values.push(value);
    clauses.push(clause(values.length));
  };
  if (filters.scannerType) add((i) => `s.scanner_type = $${i}`, filters.scannerType);
  if (filters.side) add((i) => `s.side = $${i}`, filters.side);
  if (filters.timeframe) add((i) => `s.timeframe = $${i}`, filters.timeframe);
  if (filters.status) add((i) => `s.status = $${i}`, filters.status);
  if (filters.symbol) add((i) => `s.symbol ILIKE $${i}`, `%${filters.symbol}%`);
  if (filters.strategy) add((i) => `s.strategy_name ILIKE $${i}`, `%${filters.strategy}%`);
  if (filters.from) add((i) => `s.generated_at >= $${i}::TIMESTAMPTZ`, filters.from);
  if (filters.to) add((i) => `s.generated_at < $${i}::TIMESTAMPTZ`, filters.to);
  if (filters.successful) clauses.push(successfulSignalSql);
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values };
}

export async function listSignalHistory(filters: SignalHistoryFilters) {
  const { where, values } = filterSql(filters);
  const count = await query<{ total: string }>(
    `SELECT COUNT(*)::TEXT AS total FROM public.market_signals s ${where}`,
    values,
  );
  const offset = (filters.page - 1) * filters.pageSize;
  const result = await query(
    `SELECT s.id::TEXT AS id, s.scanner_type, s.exchange, s.symbol, s.side, s.timeframe,
            s.strategy_name, s.setup_score, s.entry_price::TEXT AS entry_price,
            s.entry_zone_low::TEXT AS entry_zone_low, s.entry_zone_high::TEXT AS entry_zone_high,
            s.initial_stop::TEXT AS stop_loss, s.tp1::TEXT AS take_profit_1,
            s.tp2::TEXT AS take_profit_2, s.tp3::TEXT AS take_profit_3,
            s.latest_price::TEXT AS current_market_price, s.actual_entry_price::TEXT,
            s.actual_exit_price::TEXT, s.realized_pnl::TEXT, s.simulated_pnl::TEXT,
            s.generated_at, s.entry_expires_at, s.expires_at, s.entry_status, s.status,
            s.closed_at, s.source_metadata,
            d.quality_score AS decision_quality_score,
            d.risk_reward::TEXT AS decision_risk_reward,
            d.decision_status AS quality_decision_status,
            d.reasons AS quality_reasons,
            d.ai_advisory AS ai_advisory,
            sq.square_status,
            sq.square_error_reason,
            COALESCE((
              SELECT jsonb_agg(e.event_type ORDER BY e.event_timestamp, e.id)
                FROM public.signal_events e WHERE e.signal_id = s.id
                 AND e.event_type IN ('TP1_HIT', 'TP2_HIT', 'TP3_HIT')
            ), '[]'::JSONB) AS achieved_targets,
            (
              SELECT MIN(e.event_timestamp)
                FROM public.signal_events e
               WHERE e.signal_id = s.id AND e.event_type IN ('TP1_HIT', 'TP2_HIT', 'TP3_HIT')
            ) AS first_target_hit_at
       FROM public.market_signals s
       LEFT JOIN LATERAL (
         SELECT quality_score, risk_reward, decision_status, reasons, ai_advisory
           FROM public.signal_quality_decisions qd
          WHERE qd.signal_id = s.id OR qd.signal_key = s.signal_key
          ORDER BY qd.id DESC
          LIMIT 1
       ) d ON TRUE
       LEFT JOIN LATERAL (
         SELECT q.status AS square_status, q.error_reason AS square_error_reason
           FROM public.square_signal_events sse
           JOIN public.square_post_queue q ON q.signal_event_id = sse.id
          WHERE sse.signal_id = s.id
          ORDER BY sse.id DESC, q.id DESC
          LIMIT 1
       ) sq ON TRUE
       ${where}
      ORDER BY s.generated_at DESC, s.id DESC
      LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, filters.pageSize, offset],
  );
  return { items: result.rows, total: Number(count.rows[0]?.total ?? 0), page: filters.page, pageSize: filters.pageSize };
}

export async function getSignalHistoryDetail(signalId: string, userId: number) {
  const [signal, events, research, userEntry] = await Promise.all([
    query(
      `SELECT s.id::TEXT AS id, s.scanner_type, s.exchange, s.symbol, s.side, s.timeframe,
              s.strategy_name, s.setup_score, s.entry_price::TEXT, s.entry_zone_low::TEXT,
              s.entry_zone_high::TEXT, s.initial_stop::TEXT AS stop_loss,
              s.tp1::TEXT AS take_profit_1, s.tp2::TEXT AS take_profit_2,
              s.tp3::TEXT AS take_profit_3, s.latest_price::TEXT AS current_market_price,
              s.actual_entry_price::TEXT, s.actual_exit_price::TEXT,
              s.realized_pnl::TEXT, s.simulated_pnl::TEXT, s.generated_at,
              s.entry_expires_at, s.expires_at, s.entry_status, s.status, s.closed_at,
              s.source_metadata
         FROM public.market_signals s
        WHERE s.id = $1
          AND (s.status NOT IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT') OR public.signal_quality_allows(s.id))`,
      [signalId],
    ),
    query(
      `SELECT id::TEXT AS id, event_type, event_price::TEXT AS event_price,
              event_timestamp, payload, metadata
         FROM public.signal_events
        WHERE signal_id = $1 AND (actor_user_id IS NULL OR actor_user_id = $2)
        ORDER BY event_timestamp, id`,
      [signalId, userId],
    ),
    query(
      `SELECT indicator_snapshot, volume_snapshot, market_structure_snapshot,
              derivatives_snapshot, sentiment_snapshot, data_sources, captured_at
         FROM public.signal_research_snapshots WHERE signal_id = $1`,
      [signalId],
    ),
    query(
      `SELECT entry_price::TEXT, exit_price::TEXT, realized_pnl::TEXT, status, entered_at, closed_at
         FROM public.signal_user_entries WHERE signal_id = $1 AND user_id = $2`,
      [signalId, userId],
    ),
  ]);
  if (!signal.rows[0]) return null;
  return {
    signal: signal.rows[0],
    events: events.rows,
    research: research.rows[0] ?? null,
    userEntry: userEntry.rows[0] ?? null,
  };
}

export async function recordUserSignalTrade(
  userId: number,
  signalId: string,
  entryPrice?: string,
  exitPrice?: string,
) {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const signal = await client.query<{ id: string; signal_key: string; side: 'LONG' | 'SHORT' }>(
      `SELECT id::TEXT, signal_key, side FROM public.market_signals WHERE id = $1 FOR SHARE`,
      [signalId],
    );
    if (!signal.rowCount) throw new Error('Signal not found.');
    const existing = await client.query<{ entry_price: string | null; status: 'ENTERED' | 'CLOSED' }>(
      `SELECT entry_price::TEXT, status
         FROM public.signal_user_entries
        WHERE user_id = $1 AND signal_id = $2 FOR UPDATE`,
      [userId, signalId],
    );
    if (existing.rows[0]?.status === 'CLOSED') throw new Error('This user-reported trade is already closed and cannot be overwritten.');
    const resolvedEntry = entryPrice ?? existing.rows[0]?.entry_price;
    if (!resolvedEntry) throw new Error('Record an actual entry price before closing the user-reported trade.');
    const isClosed = exitPrice !== undefined;
    const update = await client.query<{ entry_price: string; exit_price: string | null; realized_pnl: string | null }>(
      `INSERT INTO public.signal_user_entries (
         user_id, signal_id, entry_price, exit_price, realized_pnl, status, closed_at, updated_at
       ) VALUES (
         $1, $2, $3, $4,
         CASE WHEN $5 = 'CLOSED'
              THEN CASE WHEN $6 = 'LONG' THEN $4::NUMERIC - $3::NUMERIC ELSE $3::NUMERIC - $4::NUMERIC END
              ELSE NULL END,
         $5, CASE WHEN $5 = 'CLOSED' THEN NOW() ELSE NULL END, NOW()
       )
       ON CONFLICT (user_id, signal_id) DO UPDATE SET
         entry_price = EXCLUDED.entry_price,
         exit_price = EXCLUDED.exit_price,
         realized_pnl = EXCLUDED.realized_pnl,
         status = EXCLUDED.status,
         closed_at = EXCLUDED.closed_at,
         updated_at = NOW()
       WHERE public.signal_user_entries.status <> 'CLOSED'
       RETURNING entry_price::TEXT, exit_price::TEXT, realized_pnl::TEXT`,
      [userId, signalId, resolvedEntry, exitPrice ?? null, isClosed ? 'CLOSED' : 'ENTERED', signal.rows[0]!.side],
    );
    if (!update.rowCount) throw new Error('This user-reported trade could not be updated.');
    if (entryPrice !== undefined) {
      await client.query(
        `INSERT INTO public.signal_events (
           signal_id, idempotency_key, event_type, payload, event_price,
           event_timestamp, metadata, actor_user_id
         ) VALUES ($1, $2, 'ENTRY_MARKED_AS_ENTERED', $3::JSONB, $4, NOW(), $5::JSONB, $6)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          signalId,
          `${signal.rows[0]!.signal_key}:USER:${userId}:ENTRY_MARKED_AS_ENTERED`,
          JSON.stringify({ state: 'ENTERED' }),
          resolvedEntry,
          JSON.stringify({ scope: 'per-user', priceSource: 'USER_REPORTED_FILL', tradeExecution: false }),
          userId,
        ],
      );
    }
    if (isClosed) {
      await client.query(
        `INSERT INTO public.signal_events (
           signal_id, idempotency_key, event_type, payload, event_price, event_timestamp, metadata, actor_user_id
         ) VALUES ($1, $2, 'TRADE_CLOSED', $3::JSONB, $4, NOW(), $5::JSONB, $6)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          signalId,
          `${signal.rows[0]!.signal_key}:USER:${userId}:TRADE_CLOSED`,
          JSON.stringify({ result: 'user-reported', realizedPnl: update.rows[0]!.realized_pnl }),
          exitPrice,
          JSON.stringify({ priceSource: 'USER_REPORTED_FILL', tradeExecution: false }),
          userId,
        ],
      );
    }
    await client.query('COMMIT');
    return update.rows[0];
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('User signal trade record rollback failed:', rollbackError instanceof Error ? rollbackError.message : 'Unknown rollback error.');
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function listUserSignalEntries(
  userId: number,
  options: { page?: number; pageSize?: number; status?: 'ENTERED' | 'CLOSED' | 'ALL' } = {},
) {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.max(1, Math.min(100, options.pageSize ?? 20));
  const offset = (page - 1) * pageSize;

  const statusClause = options.status && options.status !== 'ALL'
    ? `AND e.status = '${options.status}'`
    : '';

  const [countRes, rowsRes] = await Promise.all([
    query<{ total: string }>(
      `SELECT COUNT(*)::TEXT AS total
         FROM public.signal_user_entries e
        WHERE e.user_id = $1 ${statusClause}`,
      [userId],
    ),
    query(
      `SELECT e.signal_id::TEXT AS signal_id, s.scanner_type, s.symbol, s.side, s.timeframe,
              s.strategy_name, s.entry_price::TEXT AS reference_entry,
              s.initial_stop::TEXT AS stop_loss, s.tp1::TEXT AS take_profit_1,
              s.tp2::TEXT AS take_profit_2, s.tp3::TEXT AS take_profit_3,
              e.entry_price::TEXT AS actual_entry, e.exit_price::TEXT AS actual_exit,
              e.realized_pnl::TEXT AS realized_pnl, e.status, e.entered_at, e.closed_at,
              s.status AS signal_status
         FROM public.signal_user_entries e
         JOIN public.market_signals s ON s.id = e.signal_id
        WHERE e.user_id = $1 ${statusClause}
        ORDER BY (e.status = 'ENTERED') DESC, e.entered_at DESC, e.signal_id DESC
        LIMIT $2 OFFSET $3`,
      [userId, pageSize, offset],
    ),
  ]);

  const total = Number(countRes.rows[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return {
    items: rowsRes.rows,
    total,
    page,
    pageSize,
    totalPages,
  };
}

export async function getPaperTradingSummary(userId: number) {
  const [closedTrades, openPositions] = await Promise.all([
    query<{
      entry_price: string;
      exit_price: string | null;
      side: string;
    }>(
      `SELECT e.entry_price::TEXT, e.exit_price::TEXT, s.side
         FROM public.signal_user_entries e
         JOIN public.market_signals s ON s.id = e.signal_id
        WHERE e.user_id = $1 AND e.status = 'CLOSED'`,
      [userId],
    ),
    query<{
      entry_price: string;
      latest_price: string | null;
      side: string;
    }>(
      `SELECT e.entry_price::TEXT, s.latest_price::TEXT, s.side
         FROM public.signal_user_entries e
         JOIN public.market_signals s ON s.id = e.signal_id
        WHERE e.user_id = $1 AND e.status = 'ENTERED'`,
      [userId],
    ),
  ]);

  const startingBalance = 0.0;
  const standardNotionalPerPosition = 100.0;
  const takerFeeRate = 0.0004; // 0.04% standard Binance VIP0 taker fee per fill

  let realizedGrossPnl = 0;
  let totalClosedFees = 0;
  let winningCount = 0;
  let losingCount = 0;
  let grossProfit = 0;
  let grossLoss = 0;

  for (const trade of closedTrades.rows) {
    const entry = Number(trade.entry_price);
    const exit = Number(trade.exit_price);
    if (entry > 0 && exit > 0) {
      const quantity = standardNotionalPerPosition / entry;
      const exitNotional = quantity * exit;
      const tradePnl = trade.side === 'LONG'
        ? exitNotional - standardNotionalPerPosition
        : standardNotionalPerPosition - exitNotional;

      const entryFee = standardNotionalPerPosition * takerFeeRate;
      const exitFee = exitNotional * takerFeeRate;
      totalClosedFees += entryFee + exitFee;

      realizedGrossPnl += tradePnl;
      if (tradePnl > 0) {
        winningCount += 1;
        grossProfit += tradePnl;
      } else {
        losingCount += 1;
        grossLoss += tradePnl;
      }
    }
  }

  // Mark-to-market unrealized PnL and entry fees on open positions
  let unrealizedPnl = 0;
  let totalOpenFees = 0;
  for (const pos of openPositions.rows) {
    const entry = Number(pos.entry_price);
    const latest = Number(pos.latest_price);
    if (entry > 0 && latest > 0) {
      const quantity = standardNotionalPerPosition / entry;
      const currentNotional = quantity * latest;
      const posPnl = pos.side === 'LONG'
        ? currentNotional - standardNotionalPerPosition
        : standardNotionalPerPosition - currentNotional;

      unrealizedPnl += posPnl;
      totalOpenFees += standardNotionalPerPosition * takerFeeRate;
    }
  }

  const closedCount = closedTrades.rows.length;
  const openCount = openPositions.rows.length;
  const estimatedTradingFees = totalClosedFees + totalOpenFees;
  const currentVirtualEquity = startingBalance + realizedGrossPnl + unrealizedPnl - estimatedTradingFees;
  const winRate = closedCount > 0 ? (winningCount / closedCount) * 100 : 0;
  const profitFactor = Math.abs(grossLoss) > 0
    ? Math.round((grossProfit / Math.abs(grossLoss)) * 100) / 100
    : grossProfit > 0
      ? 99.99
      : 0;

  return {
    startingBalance,
    totalRealizedPnl: Math.round(realizedGrossPnl * 100) / 100,
    realizedGrossPnl: Math.round(realizedGrossPnl * 100) / 100,
    realizedNetPnl: Math.round((realizedGrossPnl - totalClosedFees) * 100) / 100,
    totalClosedFees: Math.round(totalClosedFees * 100) / 100,
    totalOpenFees: Math.round(totalOpenFees * 100) / 100,
    unrealizedPnl: Math.round(unrealizedPnl * 100) / 100,
    estimatedTradingFees: Math.round(estimatedTradingFees * 100) / 100,
    currentVirtualEquity: Math.round(currentVirtualEquity * 100) / 100,
    openPositionsCount: openCount,
    closedTradesCount: closedCount,
    winningTradesCount: winningCount,
    losingTradesCount: losingCount,
    winRatePercent: Math.round(winRate * 10) / 10,
    profitFactor,
    takerFeeRatePercent: 0.04,
    storageType: 'DATABASE_PERSISTENT' as const,
    table: 'public.signal_user_entries' as const,
  };
}

const aggregateQuery = `
  WITH event_totals AS (
    SELECT signal_id,
           BOOL_OR(event_type = 'TP1_HIT') AS tp1_hit,
           BOOL_OR(event_type = 'TP2_HIT') AS tp2_hit,
           BOOL_OR(event_type = 'TP3_HIT') AS tp3_hit,
           BOOL_OR(event_type = 'STOP_LOSS_HIT') AS stop_hit
      FROM public.signal_events
     GROUP BY signal_id
  ), user_performance AS (
    SELECT signal_id, AVG(realized_pnl) AS realized_pnl
      FROM public.signal_user_entries
     WHERE user_id = $1 AND status = 'CLOSED'
     GROUP BY signal_id
  )
  SELECT COUNT(*)::TEXT AS total,
         COUNT(*) FILTER (WHERE scanner_type = 'STANDARD')::TEXT AS standard,
         COUNT(*) FILTER (WHERE scanner_type = 'HIGH_RISK')::TEXT AS high_risk,
         COUNT(*) FILTER (WHERE ${activeSignalSql})::TEXT AS active,
         COUNT(*) FILTER (WHERE COALESCE(e.tp1_hit, FALSE))::TEXT AS tp1,
         COUNT(*) FILTER (WHERE COALESCE(e.tp2_hit, FALSE))::TEXT AS tp2,
         COUNT(*) FILTER (WHERE COALESCE(e.tp3_hit, FALSE))::TEXT AS tp3,
         COUNT(*) FILTER (WHERE COALESCE(e.stop_hit, FALSE) OR status = 'STOP_LOSS_HIT')::TEXT AS stop_loss,
         COUNT(*) FILTER (WHERE status = 'EXPIRED')::TEXT AS expired,
         COUNT(*) FILTER (WHERE status = 'MISSED' OR entry_status = 'MISSED')::TEXT AS missed,
         COUNT(*) FILTER (WHERE status = 'ENTRY_INVALIDATED' OR entry_status = 'INVALIDATED')::TEXT AS invalidated,
         ROUND(100.0 * COUNT(*) FILTER (WHERE COALESCE(e.tp1_hit, FALSE)) / NULLIF(COUNT(*), 0), 2)::TEXT AS tp1_rate,
         ROUND(100.0 * COUNT(*) FILTER (WHERE COALESCE(e.tp2_hit, FALSE)) / NULLIF(COUNT(*), 0), 2)::TEXT AS tp2_rate,
         ROUND(100.0 * COUNT(*) FILTER (WHERE COALESCE(e.tp3_hit, FALSE)) / NULLIF(COUNT(*), 0), 2)::TEXT AS tp3_rate,
         ROUND(100.0 * COUNT(*) FILTER (WHERE entry_status = 'ENTERED') / NULLIF(COUNT(*), 0), 2)::TEXT AS entry_success_rate,
         AVG(user_perf.realized_pnl)::TEXT AS average_realized_pnl,
         AVG(perf.simulated_pnl)::TEXT AS average_simulated_pnl,
         AVG(perf.holding_duration_seconds)::TEXT AS average_holding_duration_seconds
    FROM public.market_signals s
    LEFT JOIN event_totals e ON e.signal_id = s.id
    LEFT JOIN user_performance user_perf ON user_perf.signal_id = s.id
    LEFT JOIN public.signal_performance perf ON perf.signal_id = s.id`;

export async function getSignalPerformanceSummary(userId: number) {
  const [summary, byScanner, byStrategy, byTimeframe, bySymbol] = await Promise.all([
    query(aggregateQuery, [userId]),
    query(
      `WITH user_performance AS (
         SELECT signal_id, AVG(realized_pnl) AS realized_pnl
           FROM public.signal_user_entries WHERE user_id = $1 AND status = 'CLOSED' GROUP BY signal_id
       )
       SELECT scanner_type, COUNT(*)::TEXT AS total,
              COUNT(*) FILTER (WHERE status = 'STOP_LOSS_HIT')::TEXT AS stop_loss,
              COUNT(*) FILTER (WHERE status = 'EXPIRED')::TEXT AS expired,
              COUNT(*) FILTER (WHERE entry_status = 'MISSED')::TEXT AS missed,
              AVG(user_perf.realized_pnl)::TEXT AS average_realized_pnl,
              AVG(perf.simulated_pnl)::TEXT AS average_simulated_pnl
         FROM public.market_signals s
         LEFT JOIN user_performance user_perf ON user_perf.signal_id = s.id
         LEFT JOIN public.signal_performance perf ON perf.signal_id = s.id
        GROUP BY scanner_type ORDER BY scanner_type`,
      [userId],
    ),
    query(
      `SELECT strategy_name, scanner_type, COUNT(*)::TEXT AS total,
              COUNT(*) FILTER (WHERE ${successfulSignalSql})::TEXT AS target_hit
         FROM public.market_signals s GROUP BY strategy_name, scanner_type ORDER BY total DESC`,
    ),
    query(
      `SELECT timeframe, scanner_type, COUNT(*)::TEXT AS total,
              COUNT(*) FILTER (WHERE ${successfulSignalSql})::TEXT AS target_hit
         FROM public.market_signals s GROUP BY timeframe, scanner_type ORDER BY timeframe, scanner_type`,
    ),
    query(
      `SELECT symbol, scanner_type, COUNT(*)::TEXT AS total,
              COUNT(*) FILTER (WHERE ${successfulSignalSql})::TEXT AS target_hit
         FROM public.market_signals s GROUP BY symbol, scanner_type ORDER BY total DESC LIMIT 100`,
    ),
  ]);
  return {
    definitions: {
      targetRates: 'Distinct signals with the specified target event divided by all generated signals; target hits are milestones, not closed trades.',
      entrySuccessRate: 'Shared signals with a recorded entry milestone divided by generated signals.',
      winRate: 'Not reported. Expired and missed signals are not treated as losses.',
      averageRealizedPnl: 'Average realized PnL from your own recorded entry and exit prices. Fees are not measured by this report.',
      averageSimulatedPnl: 'Average only of explicitly recorded simulated terminal outcomes; excludes signals without an outcome.',
    },
    summary: summary.rows[0] ?? {},
    byScanner: byScanner.rows,
    byStrategy: byStrategy.rows,
    byTimeframe: byTimeframe.rows,
    bySymbol: bySymbol.rows,
  };
}

export async function getAdminSignalStats() {
  const [summary, failures, lastWrite, byScanner, duplicates] = await Promise.all([
    query(
      `SELECT COUNT(*)::TEXT AS total,
              COUNT(*) FILTER (WHERE generated_at >= CURRENT_DATE)::TEXT AS generated_today,
              COUNT(*) FILTER (WHERE ${successfulSignalSql})::TEXT AS successful_targets,
              COUNT(*) FILTER (WHERE status = 'STOP_LOSS_HIT')::TEXT AS stop_loss,
              COUNT(*) FILTER (WHERE status = 'EXPIRED')::TEXT AS expired,
              COUNT(*) FILTER (WHERE status = 'MISSED')::TEXT AS missed,
              COUNT(*) FILTER (WHERE status = 'ENTRY_INVALIDATED')::TEXT AS invalidated,
              COUNT(*) FILTER (WHERE ${activeSignalSql})::TEXT AS active
         FROM public.market_signals s`,
    ),
    query(
      `SELECT COUNT(*)::TEXT AS total,
              COUNT(*) FILTER (WHERE resolved_at IS NULL)::TEXT AS unresolved,
              COUNT(*) FILTER (WHERE occurred_at >= NOW() - INTERVAL '24 hours')::TEXT AS last_24_hours
         FROM public.signal_persistence_failures`,
    ),
    query<{ last_write: string | null }>(
      `SELECT MAX(created_at)::TEXT AS last_write FROM public.signal_events
        WHERE event_type IN ('SIGNAL_GENERATED', 'NEW_SIGNAL')`,
    ),
    query(
      `SELECT scanner_type, COUNT(*)::TEXT AS total,
              COUNT(*) FILTER (WHERE generated_at >= CURRENT_DATE)::TEXT AS generated_today,
              COUNT(*) FILTER (WHERE ${activeSignalSql})::TEXT AS active
         FROM public.market_signals s GROUP BY scanner_type ORDER BY scanner_type`,
    ),
    query<{ count: string }>(
      `SELECT COALESCE(SUM(repeated_scan_count), 0)::TEXT AS count FROM public.market_signals`,
    ),
  ]);
  const pending = await query<{ total: string }>(
    `SELECT COUNT(*)::TEXT AS total FROM public.signal_events WHERE processed_at IS NULL`,
  );
  return {
    summary: summary.rows[0] ?? {},
    persistenceFailures: failures.rows[0] ?? {},
    pendingEvents: Number(pending.rows[0]?.total ?? 0),
    duplicatePreventionEvents: Number(duplicates.rows[0]?.count ?? 0),
    lastSuccessfulWrite: lastWrite.rows[0]?.last_write ?? null,
    byScanner: byScanner.rows,
  };
}
