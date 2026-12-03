import { writeFile } from 'node:fs/promises';
import { evaluateSignalQuality } from '../lib/signal-quality-supervisor.ts';
import { pool, query } from '../lib/db.ts';

const output = process.argv.find((argument) => argument.startsWith('--output='))?.slice(9);

function metrics(rows) {
  const realized = rows.map((row) => row.netPnl).filter((value) => typeof value === 'number' && Number.isFinite(value));
  const wins = realized.filter((value) => value > 0);
  const losses = realized.filter((value) => value < 0);
  const grossProfit = wins.reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(losses.reduce((sum, value) => sum + value, 0));
  let equity = 0; let peak = 0; let drawdown = 0;
  for (const value of realized) { equity += value; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, peak - equity); }
  return {
    signals: rows.length,
    verifiedTrades: realized.length,
    wins: wins.length,
    losses: losses.length,
    winRate: realized.length ? wins.length / realized.length : null,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    expectancy: realized.length ? equity / realized.length : null,
    netPnl: equity,
    maximumDrawdown: drawdown,
    missed: rows.filter((row) => row.status === 'MISSED').length,
  };
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function direction(value, allowNeutral = false) {
  if (value === 'BULLISH' || value === 'BEARISH' || (allowNeutral && value === 'NEUTRAL')) return value;
  return 'UNAVAILABLE';
}

function mappedInput(row, approvedToday, consecutiveLosses) {
  const ema9 = finiteNumber(row.ema9);
  const ema20 = finiteNumber(row.ema20);
  const emaDirection = row.ema_dir ??
    (ema9 !== null && ema20 !== null ? (ema9 > ema20 ? 'BULLISH' : ema9 < ema20 ? 'BEARISH' : 'MIXED') : 'UNAVAILABLE');
  const entryPrice = finiteNumber(row.entry_price);
  const support = finiteNumber(row.support_lvl);
  const resistance = finiteNumber(row.resistance_lvl);
  const breakoutLevel = finiteNumber(row.breakout_level);
  const structureAligned = row.structure_aligned === true || row.structure_aligned === false
    ? row.structure_aligned
    : breakoutLevel !== null
      ? true
      : support !== null && resistance !== null && entryPrice !== null
        ? (row.side === 'LONG' ? entryPrice >= support && entryPrice <= resistance * 1.01 : entryPrice <= resistance && entryPrice >= support * 0.99)
        : null;
  return {
    scannerType: row.scanner_type,
    symbol: row.symbol,
    side: row.side,
    timeframe: row.timeframe,
    generatedAtMs: Date.parse(row.generated_at),
    evaluatedAtMs: Date.parse(row.generated_at),
    entryPrice,
    stopLoss: finiteNumber(row.initial_stop),
    tp3: finiteNumber(row.tp3),
    setupScore: finiteNumber(row.setup_score),
    quoteVolume24h: finiteNumber(row.quote_volume),
    relativeVolume: finiteNumber(row.relative_volume),
    atr: finiteNumber(row.atr),
    supertrend: direction(row.supertrend_dir),
    emaDirection: direction(emaDirection),
    btcRegime: direction(row.btc_regime, true),
    structureAligned,
    duplicate: false,
    approvedToday,
    consecutiveLosses,
  };
}

async function main() {
  const result = await query(`SELECT s.id::text, s.scanner_type, s.symbol, s.side, s.timeframe,
      s.generated_at, s.status, s.setup_score, s.entry_price::text, s.initial_stop::text, s.tp3::text,
      COALESCE(snapshot.indicator_snapshot->>'breakoutLevel', snapshot.indicator_snapshot->'context'->>'breakoutLevel', s.research_snapshot->>'breakoutLevel', s.research_snapshot->'context'->>'breakoutLevel') AS breakout_level,
      COALESCE(snapshot.market_structure_snapshot->>'support', snapshot.indicator_snapshot->'supportResistance'->>'support', s.research_snapshot->'supportResistance'->>'support') AS support_lvl,
      COALESCE(snapshot.market_structure_snapshot->>'resistance', snapshot.indicator_snapshot->'supportResistance'->>'resistance', s.research_snapshot->'supportResistance'->>'resistance') AS resistance_lvl,
      COALESCE(snapshot.indicator_snapshot->>'ema9', snapshot.indicator_snapshot->'context'->>'ema9', s.research_snapshot->>'ema9', s.research_snapshot->'context'->>'ema9') AS ema9,
      COALESCE(snapshot.indicator_snapshot->>'ema20', snapshot.indicator_snapshot->'context'->>'ema20', s.research_snapshot->>'ema20', s.research_snapshot->'context'->>'ema20') AS ema20,
      COALESCE(snapshot.indicator_snapshot->'ema'->>'direction', snapshot.indicator_snapshot->'context'->>'emaDirection', s.research_snapshot->'ema'->>'direction', s.research_snapshot->'context'->>'emaDirection') AS ema_dir,
      COALESCE((snapshot.indicator_snapshot->'context'->>'structureAligned')::boolean, (s.research_snapshot->'context'->>'structureAligned')::boolean) AS structure_aligned,
      COALESCE(snapshot.indicator_snapshot->>'quoteVolume24h', s.research_snapshot->>'quoteVolume24h', snapshot.volume_snapshot->>'quoteVolume24h') AS quote_volume,
      COALESCE(snapshot.indicator_snapshot->>'relativeVolume', snapshot.indicator_snapshot->'context'->>'relativeVolume', s.research_snapshot->>'relativeVolume', s.research_snapshot->'context'->>'relativeVolume', snapshot.volume_snapshot->>'relativeVolume') AS relative_volume,
      COALESCE(snapshot.indicator_snapshot->'supertrend'->>'atr', snapshot.indicator_snapshot->'context'->>'atr', s.research_snapshot->'supertrend'->>'atr', s.research_snapshot->'context'->>'atr') AS atr,
      COALESCE(snapshot.indicator_snapshot->'supertrend'->>'direction', snapshot.indicator_snapshot->'context'->>'supertrend', CASE WHEN jsonb_typeof(snapshot.indicator_snapshot->'supertrend') = 'string' THEN snapshot.indicator_snapshot->>'supertrend' END, s.research_snapshot->'supertrend'->>'direction', s.research_snapshot->'context'->>'supertrend', CASE WHEN jsonb_typeof(s.research_snapshot->'supertrend') = 'string' THEN s.research_snapshot->>'supertrend' END) AS supertrend_dir,
      COALESCE(snapshot.indicator_snapshot->>'btcDirection', snapshot.indicator_snapshot->'context'->>'btcDirection', snapshot.indicator_snapshot->'context'->>'btcRegime', s.research_snapshot->>'btcDirection', s.research_snapshot->'context'->>'btcDirection', s.research_snapshot->'context'->>'btcRegime') AS btc_regime,
      execution.net_realized_pnl::float8 AS net_pnl, execution.closed_at
    FROM public.market_signals s
    LEFT JOIN public.signal_research_snapshots snapshot ON snapshot.signal_id=s.id
    LEFT JOIN LATERAL (
      SELECT SUM(net_realized_pnl)::numeric AS net_realized_pnl, MAX(closed_at) AS closed_at
      FROM public.trade_executions e
      WHERE e.signal_id=s.id AND e.environment='DEMO' AND e.execution_status='CLOSED' AND e.net_realized_pnl IS NOT NULL
    ) execution ON TRUE
    WHERE s.generated_at < NOW() - INTERVAL '15 minutes'
    ORDER BY s.generated_at, s.id`);
  const rows = result.rows;
  const normalized = rows.map((row) => ({ ...row, netPnl: row.net_pnl === null ? null : Number(row.net_pnl) }));
  const approved = [];
  const approvedClosures = [];
  let consecutiveLosses = 0; let day = ''; let approvedToday = 0;
  for (const row of normalized) {
    const signalAt = Date.parse(row.generated_at);
    const signalDay = new Date(row.generated_at).toISOString().slice(0, 10);
    if (signalDay !== day) {
      day = signalDay;
      approvedToday = 0;
      consecutiveLosses = 0;
    }
    while (approvedClosures.length > 0 && approvedClosures[0].at <= signalAt) {
      const event = approvedClosures.shift();
      consecutiveLosses = event.pnl < 0 ? consecutiveLosses + 1 : 0;
    }
    const decision = evaluateSignalQuality(mappedInput(row, approvedToday, consecutiveLosses));
    if (decision.approved) {
      approvedToday += 1;
      approved.push({ ...row, qualityScore: decision.score });
      if (row.closed_at && row.netPnl !== null && Number.isFinite(row.netPnl)) {
        approvedClosures.push({ at: Date.parse(row.closed_at), pnl: row.netPnl });
        approvedClosures.sort((a, b) => a.at - b.at);
      }
    }
  }
  const warmup = Math.floor(rows.length * 0.3);
  const testRows = normalized.slice(warmup);
  const approvedIds = new Set(approved.map((row) => row.id));
  const folds = [];
  const foldSize = Math.max(1, Math.floor((rows.length - warmup) / 5));
  for (let start = warmup; start < rows.length; start += foldSize) {
    const test = normalized.slice(start, Math.min(rows.length, start + foldSize));
    folds.push({
      trainingEnd: rows[start - 1]?.generated_at ?? null,
      testStart: test[0]?.generated_at ?? null,
      testEnd: test.at(-1)?.generated_at ?? null,
      baseline: metrics(test),
      proposed: metrics(test.filter((row) => approvedIds.has(row.id))),
    });
  }

  const verifiedRows = normalized.filter((row) => row.netPnl !== null);
  const verifiedWarmup = Math.floor(verifiedRows.length * 0.3);
  const verifiedOos = verifiedRows.slice(verifiedWarmup);
  const verifiedFolds = [];
  const vFoldSize = Math.max(1, Math.floor((verifiedRows.length - verifiedWarmup) / 5));
  for (let start = verifiedWarmup; start < verifiedRows.length; start += vFoldSize) {
    const test = verifiedRows.slice(start, Math.min(verifiedRows.length, start + vFoldSize));
    verifiedFolds.push({
      trainingEnd: verifiedRows[start - 1]?.generated_at ?? null,
      testStart: test[0]?.generated_at ?? null,
      testEnd: test.at(-1)?.generated_at ?? null,
      baseline: metrics(test),
      proposed: metrics(test.filter((row) => approvedIds.has(row.id))),
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    methodology: 'Fixed policy; chronological 30% warmup plus five untouched forward test windows. Decisions use only signal-time snapshots and prior approved closed outcomes (daily breaker reset).',
    caveats: ['Historical MFE/MAE is unavailable.', 'Missing net P&L is excluded from financial metrics.', 'Results do not authorize customer enforcement.'],
    policy: { minimumScore: 85, minimumRiskReward: 2, maximumApprovedDaily: 5, maximumConsecutiveLosses: 2 },
    completeHistory: metrics(normalized),
    completeHistoryProposed: metrics(approved),
    outOfSampleBaseline: metrics(testRows),
    outOfSampleProposed: metrics(testRows.filter((row) => approvedIds.has(row.id))),
    folds,
    verifiedTradeHorizonBaseline: metrics(verifiedOos),
    verifiedTradeHorizonProposed: metrics(verifiedOos.filter((row) => approvedIds.has(row.id))),
    verifiedFolds,
  };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (output) await writeFile(output, serialized, 'utf8');
  process.stdout.write(serialized);
}

try { await main(); } finally { await pool().end(); }
