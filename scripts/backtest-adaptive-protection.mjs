#!/usr/bin/env node
/**
 * SmartExit Adaptive Profit Protection — Backtesting & Regression Analysis
 *
 * Compares BASELINE algorithm vs ADAPTIVE_PROTECTION algorithm across
 * all historical closed trade executions (Standard & High-Risk).
 *
 * Usage:
 *   node --import tsx scripts/backtest-adaptive-protection.mjs [--strategy STANDARD|HIGH_RISK_SCALPING|ALL]
 *
 * Safety:
 *   - Read-only. No exchange calls, no DB writes.
 *   - Uses closed historical trade data from public.trade_executions.
 *   - Simulates price progression without look-ahead bias.
 */

import fs from 'node:fs';

// === DB Bootstrap ===
let pass;
try {
  pass = fs.readFileSync('C:\\SmartExit-Staging-Backups\\libpq\\pgpass.conf', 'utf8').trim().split(':').pop();
} catch {
  pass = process.env.SUPABASE_DB_PASSWORD || '';
}
process.env.SUPABASE_DB_HOST = 'aws-0-ap-southeast-2.pooler.supabase.com';
process.env.SUPABASE_DB_PORT = '5432';
process.env.SUPABASE_DB_NAME = 'postgres';
process.env.SUPABASE_DB_USER = 'postgres.ghecpkpaxbrvehquhzkr';
process.env.SUPABASE_DB_PASSWORD = pass;
process.env.SUPABASE_DB_REJECT_UNAUTHORIZED = 'false';

const { query } = await import('../lib/db.ts');
const {
  calculateNormalizedProgress,
  computeProgressiveCandidateStopPrice,
  determineProgressiveStage,
  DEFAULT_ADAPTIVE_CONFIG,
} = await import('../lib/adaptive-profit-protection.ts');

const strategyFilter = process.argv.includes('--strategy')
  ? process.argv[process.argv.indexOf('--strategy') + 1]
  : 'ALL';

console.log('\n========================================');
console.log(' SmartExit Adaptive Profit Protection ');
console.log('     BACKTEST & REGRESSION ANALYSIS    ');
console.log('========================================\n');
console.log(`Strategy Filter: ${strategyFilter}`);

// === Load historical closed executions ===
const whereClause = strategyFilter !== 'ALL'
  ? `WHERE execution_status = 'CLOSED' AND closed_at IS NOT NULL AND strategy = $1`
  : `WHERE execution_status = 'CLOSED' AND closed_at IS NOT NULL AND actual_fill_price IS NOT NULL AND stop_loss IS NOT NULL AND tp1_price IS NOT NULL`;

const params = strategyFilter !== 'ALL' ? [strategyFilter] : [];

const execRes = await query(`
  SELECT
    id, symbol, side, strategy,
    actual_fill_price::NUMERIC AS entry_price,
    stop_loss::NUMERIC AS stop_loss,
    tp1_price::NUMERIC AS tp1_price,
    tp2_price::NUMERIC AS tp2_price,
    tp3_price::NUMERIC AS tp3_price,
    exit_fill_price::NUMERIC AS exit_fill_price,
    exit_reason,
    realized_pnl::NUMERIC AS realized_pnl,
    net_realized_pnl::NUMERIC AS net_realized_pnl,
    commission_usdt::NUMERIC AS commission_usdt,
    funding_fee_usdt::NUMERIC AS funding_fee_usdt,
    created_at, closed_at,
    max_favorable_progress::NUMERIC AS max_favorable_progress,
    mfe_percent::NUMERIC AS mfe_percent
  FROM public.trade_executions
  ${whereClause}
  ORDER BY id ASC
`, params);

const trades = execRes.rows;
console.log(`\nLoaded ${trades.length} closed historical trades for backtesting.\n`);

if (trades.length === 0) {
  console.log('No closed trades found with filter. Exiting.');
  process.exit(0);
}

// === Simulation helpers ===
function simulateAdaptiveProtection(trade, config = DEFAULT_ADAPTIVE_CONFIG) {
  const side = trade.side;
  const entry = Number(trade.entry_price);
  const sl = Number(trade.stop_loss);
  const tp1 = Number(trade.tp1_price);
  const tp3 = Number(trade.tp3_price);
  const exitPrice = Number(trade.exit_fill_price);
  const exitReason = trade.exit_reason;
  const mfeProg = Number(trade.max_favorable_progress || 0);

  // Reconstruct conservative worst-case price path from MFE
  // We simulate: entry -> peak MFE -> exit fill.
  // Checkpoint stops using the progression milestones we know happened.
  let currentStage = 'STAGE_0_ENTRY';
  let progressiveStop = sl;

  // Determine what stage the trade ACTUALLY reached (from recorded MFE progress)
  const milestones = [
    { progress: 1.0, stage: 'STAGE_5_TRAILING_ACTIVE' },
    { progress: 0.90, stage: 'STAGE_4_PROFIT_LOCK_40' },
    { progress: 0.75, stage: 'STAGE_3_PROFIT_LOCK_10' },
    { progress: 0.50, stage: 'STAGE_2_FEE_ADJUSTED_BREAKEVEN' },
    { progress: 0.25, stage: 'STAGE_1_RISK_REDUCED_50' },
  ];

  let highestStageReached = 'STAGE_0_ENTRY';
  for (const m of milestones) {
    if (mfeProg >= m.progress) {
      highestStageReached = m.stage;
      break;
    }
  }

  // Calculate candidate stop at the highest reached stage
  if (highestStageReached !== 'STAGE_0_ENTRY' && highestStageReached !== 'STAGE_5_TRAILING_ACTIVE') {
    const candidateStop = computeProgressiveCandidateStopPrice(
      highestStageReached,
      side,
      entry,
      tp1,
      sl,
      config,
    );
    // Apply ratchet
    if (side === 'LONG' && candidateStop > sl) {
      progressiveStop = candidateStop;
    } else if (side === 'SHORT' && candidateStop < sl) {
      progressiveStop = candidateStop;
    }
  }

  // Determine if the adaptive stop would have been triggered instead of the original exit
  let adaptiveExitReason = exitReason;
  let adaptiveExitPrice = exitPrice;

  if (
    exitReason === 'STOP_LOSS' &&
    highestStageReached !== 'STAGE_0_ENTRY' &&
    highestStageReached !== 'STAGE_5_TRAILING_ACTIVE'
  ) {
    // The original stop was hit. Would our progressive stop also have triggered?
    const originalSlHit =
      side === 'LONG' ? exitPrice <= sl : exitPrice >= sl;

    const progressiveSlHit =
      side === 'LONG' ? exitPrice <= progressiveStop : exitPrice >= progressiveStop;

    if (originalSlHit && !progressiveSlHit) {
      // Progressive stop would NOT have triggered at original SL hit price
      // The trade would continue — conservative sim: assume progressive stop eventually hits at progressiveStop
      adaptiveExitReason = 'PROGRESSIVE_STOP_LOSS';
      adaptiveExitPrice = progressiveStop;
    } else if (originalSlHit && progressiveSlHit) {
      // Both stops triggered at the same price
      adaptiveExitReason = 'PROGRESSIVE_STOP_LOSS';
      adaptiveExitPrice = progressiveStop;
    }
  }

  // Calculate adaptive PnL
  const baseRealizedPnl = Number(trade.realized_pnl);
  const baseNetPnl = Number(trade.net_realized_pnl);
  const commission = Number(trade.commission_usdt || 0);
  const fundingFee = Number(trade.funding_fee_usdt || 0);

  let adaptiveRealizedPnl = baseRealizedPnl;
  let adaptiveNetPnl = baseNetPnl;

  if (adaptiveExitPrice !== exitPrice) {
    // Conservative estimation: PnL scales linearly with exit distance
    const originalDistance = side === 'LONG' ? exitPrice - entry : entry - exitPrice;
    const adaptiveDistance = side === 'LONG' ? adaptiveExitPrice - entry : entry - adaptiveExitPrice;

    if (Math.abs(originalDistance) > 0 && Math.abs(adaptiveDistance) > 0) {
      const scaleFactor = adaptiveDistance / originalDistance;
      adaptiveRealizedPnl = baseRealizedPnl * scaleFactor;
      adaptiveNetPnl = adaptiveRealizedPnl - commission - fundingFee;
    }
  }

  return {
    originalStage: 'STAGE_0_ENTRY',
    highestStageReached,
    progressiveStop,
    adaptiveExitReason,
    adaptiveExitPrice,
    adaptiveRealizedPnl,
    adaptiveNetPnl,
    prematurelyStopped:
      adaptiveExitReason === 'PROGRESSIVE_STOP_LOSS' &&
      (mfeProg >= 1.0 ? false : true), // Was NOT on a path to TP3 when stopped
    originalExitReason: exitReason,
    originalExitPrice: exitPrice,
    originalRealizedPnl: baseRealizedPnl,
    originalNetPnl: baseNetPnl,
  };
}

function calcDrawdown(pnlSeries) {
  let peak = 0;
  let maxDrawdown = 0;
  let cumulative = 0;
  for (const p of pnlSeries) {
    cumulative += p;
    if (cumulative > peak) peak = cumulative;
    const dd = peak - cumulative;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }
  return maxDrawdown;
}

// === Strategy groups ===
const strategyGroups = strategyFilter === 'ALL'
  ? ['ALL', 'STANDARD', 'HIGH_RISK_SCALPING']
  : [strategyFilter];

const config = DEFAULT_ADAPTIVE_CONFIG;
const results = {};

for (const stratGroup of strategyGroups) {
  const groupTrades = stratGroup === 'ALL'
    ? trades
    : trades.filter((t) => t.strategy === stratGroup);

  if (groupTrades.length === 0) {
    results[stratGroup] = { totalTrades: 0 };
    continue;
  }

  const baseline = {
    total: groupTrades.length,
    tp3Hits: 0,
    slHits: 0,
    trailingHits: 0,
    prematureStops: 0,
    totalNetPnl: 0,
    wins: 0,
    losses: 0,
    maxDrawdown: 0,
    pnlSeries: [],
    totalCommission: 0,
  };

  const adaptive = {
    total: groupTrades.length,
    tp3Hits: 0,
    slHits: 0,
    progressiveSlHits: 0,
    trailingHits: 0,
    prematureStops: 0,
    totalNetPnl: 0,
    wins: 0,
    losses: 0,
    maxDrawdown: 0,
    pnlSeries: [],
    profitGivebackRecovered: 0,
    totalCommission: 0,
  };

  for (const trade of groupTrades) {
    const sim = simulateAdaptiveProtection(trade, config);

    // Baseline
    baseline.totalNetPnl += sim.originalNetPnl;
    baseline.pnlSeries.push(sim.originalNetPnl);
    baseline.totalCommission += Number(trade.commission_usdt || 0);
    if (sim.originalNetPnl > 0) baseline.wins++;
    else if (sim.originalNetPnl < 0) baseline.losses++;

    if (sim.originalExitReason === 'TAKE_PROFIT_3') baseline.tp3Hits++;
    else if (sim.originalExitReason === 'STOP_LOSS') baseline.slHits++;
    else if (sim.originalExitReason === 'TRAILING_STOP') baseline.trailingHits++;

    // Adaptive
    adaptive.totalNetPnl += sim.adaptiveNetPnl;
    adaptive.pnlSeries.push(sim.adaptiveNetPnl);
    adaptive.totalCommission += Number(trade.commission_usdt || 0);
    if (sim.adaptiveNetPnl > 0) adaptive.wins++;
    else if (sim.adaptiveNetPnl < 0) adaptive.losses++;

    if (sim.adaptiveExitReason === 'TAKE_PROFIT_3') adaptive.tp3Hits++;
    else if (sim.adaptiveExitReason === 'STOP_LOSS') adaptive.slHits++;
    else if (sim.adaptiveExitReason === 'PROGRESSIVE_STOP_LOSS') adaptive.progressiveSlHits++;
    else if (sim.adaptiveExitReason === 'TRAILING_STOP') adaptive.trailingHits++;

    if (sim.prematurelyStopped) adaptive.prematureStops++;

    // Track profit giveback recovered
    if (sim.adaptiveNetPnl > sim.originalNetPnl) {
      adaptive.profitGivebackRecovered += sim.adaptiveNetPnl - sim.originalNetPnl;
    }
  }

  baseline.maxDrawdown = calcDrawdown(baseline.pnlSeries);
  adaptive.maxDrawdown = calcDrawdown(adaptive.pnlSeries);
  baseline.avgPnlPerTrade = baseline.totalNetPnl / baseline.total;
  adaptive.avgPnlPerTrade = adaptive.totalNetPnl / adaptive.total;

  results[stratGroup] = { baseline, adaptive, tradeCount: groupTrades.length };
}

// === Report ===
console.log('\n' + '='.repeat(80));
console.log(' BACKTEST RESULTS');
console.log('='.repeat(80));

function pct(val, total) {
  if (!total) return '0.0%';
  return ((val / total) * 100).toFixed(1) + '%';
}

function usd(val) {
  return (val >= 0 ? '+' : '') + Number(val).toFixed(2) + ' USDT';
}

for (const [group, r] of Object.entries(results)) {
  if (!r.tradeCount) continue;
  console.log(`\n${'─'.repeat(60)}`);
  console.log(` STRATEGY GROUP: ${group} (${r.tradeCount} trades)`);
  console.log(`${'─'.repeat(60)}`);

  const b = r.baseline;
  const a = r.adaptive;

  console.log('\n METRIC                        BASELINE         ADAPTIVE PROTECTION');
  console.log(' ' + '─'.repeat(68));

  const rows = [
    ['Total Trades', b.total, a.total],
    ['TP3 Completion Rate', pct(b.tp3Hits, b.total), pct(a.tp3Hits, a.total)],
    ['TP3 Hits (count)', b.tp3Hits, a.tp3Hits],
    ['Original SL Hit Rate', pct(b.slHits, b.total), pct(a.slHits, a.total)],
    ['Progressive SL Exit Rate', 'N/A', pct(a.progressiveSlHits, a.total)],
    ['Trailing Stop Rate', pct(b.trailingHits, b.total), pct(a.trailingHits, a.total)],
    ['Winning Trades', pct(b.wins, b.total), pct(a.wins, a.total)],
    ['Net Realized PnL', usd(b.totalNetPnl), usd(a.totalNetPnl)],
    ['Avg Net PnL / Trade', usd(b.avgPnlPerTrade), usd(a.avgPnlPerTrade)],
    ['Maximum Drawdown', usd(b.maxDrawdown), usd(a.maxDrawdown)],
    ['Premature Stops', 'N/A', a.prematureStops],
    ['Profit Giveback Recovered', 'N/A', usd(a.profitGivebackRecovered)],
  ];

  for (const [label, bVal, aVal] of rows) {
    const l = ` ${label}`.padEnd(32);
    const bv = String(bVal).padStart(16);
    const av = String(aVal).padStart(24);
    console.log(`${l}${bv}${av}`);
  }

  const pnlDelta = a.totalNetPnl - b.totalNetPnl;
  console.log(`\n NET PnL DELTA (Adaptive vs Baseline): ${usd(pnlDelta)}`);
  if (pnlDelta > 0) {
    console.log(` ✓ Adaptive Protection improved net PnL by +${Math.abs(pnlDelta).toFixed(2)} USDT across ${r.tradeCount} historical trades.`);
  } else if (pnlDelta < 0) {
    console.log(` ⚠ Adaptive Protection reduced net PnL by ${Math.abs(pnlDelta).toFixed(2)} USDT (${a.prematureStops} premature stops contributed).`);
  } else {
    console.log(' = Net PnL is equivalent under both algorithms on this dataset.');
  }

  if (a.maxDrawdown < b.maxDrawdown) {
    const ddImprovement = ((b.maxDrawdown - a.maxDrawdown) / b.maxDrawdown * 100).toFixed(1);
    console.log(` ✓ Maximum Drawdown improved by ${ddImprovement}% under adaptive protection.`);
  }
}

console.log('\n' + '='.repeat(80));
console.log(' KEY CAVEATS AND LIMITATIONS');
console.log('='.repeat(80));
console.log(` 1. This simulation uses only the MAXIMUM FAVORABLE PROGRESS recorded in the
    database (max_favorable_progress) as a proxy for the actual price path.`);
console.log(` 2. The actual mark price series between entry and exit is NOT available.
    Price progression is estimated conservatively using peak MFE only.`);
console.log(` 3. No look-ahead bias: stage transitions are computed strictly from the
    fraction of TP1 distance the trade is known to have covered.`);
console.log(` 4. Binance fill slippage and additional order replacement fees are
    NOT deducted in this simulation (net PnL from exchange is used).`);
console.log(` 5. These results support shadow mode validation only. Do NOT activate
    live exchange modifications without full 1-minute mark-price kline data.`);
console.log('\n RECOMMENDATION: Enable shadow mode, observe MFE accumulation for 7+ days,');
console.log(' then commission a full backtesting run with historical 1m mark price data.');
console.log('='.repeat(80) + '\n');

process.exit(0);
