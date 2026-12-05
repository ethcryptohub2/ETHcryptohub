export type ReplayFillPair = {
  id: string;
  side: 'LONG' | 'SHORT';
  entry: number;
  exit: number;
  quantity: number;
  enteredAt: number;
  exitedAt: number;
  funding: readonly { timestamp: number; markPrice: number; rate: number }[] | null;
  fillRatio?: number;
  regime?: string;
  mfeRiskMultiple?: number;
  maeRiskMultiple?: number;
};

export type ReplayCostAssumptions = {
  feeBps: number;
  slippageBps: number;
  spreadBps?: number;
  entryFeeBps?: number;
  exitFeeBps?: number;
};

export type RegimePerformanceSummary = {
  tradeCount: number;
  wins: number;
  losses: number;
  breakEven: number;
  winRate: number | null;
  net: number;
  expectancy: number | null;
  profitFactor: number | null;
};

export function accountHistoricalReplay(
  fills: readonly ReplayFillPair[], assumptions: ReplayCostAssumptions, startingEquity: number,
) {
  const { feeBps, slippageBps } = assumptions;
  const spreadBps = assumptions.spreadBps ?? 0;
  const entryFeeBps = assumptions.entryFeeBps ?? feeBps;
  const exitFeeBps = assumptions.exitFeeBps ?? feeBps;
  if (!Number.isFinite(startingEquity) || startingEquity <= 0 ||
      ![feeBps, slippageBps, spreadBps, entryFeeBps, exitFeeBps].every(value => Number.isFinite(value) && value >= 0 && value <= 1000)) {
    throw new RangeError('Invalid replay cost assumptions or starting equity.');
  }
  const halfSpreadBps = spreadBps / 2;
  const ids = new Set<string>();
  const trades = fills.map(fill => {
    const fillRatio = fill.fillRatio ?? 1;
    if (!fill.id || ids.has(fill.id) || !['LONG', 'SHORT'].includes(fill.side) ||
        ![fill.entry, fill.exit, fill.quantity].every(value => Number.isFinite(value) && value > 0) ||
        !Number.isFinite(fillRatio) || fillRatio <= 0 || fillRatio > 1 ||
        ![fill.enteredAt, fill.exitedAt].every(value => Number.isSafeInteger(value) && value >= 0) ||
        fill.exitedAt <= fill.enteredAt) throw new RangeError('Invalid or duplicate historical trade.');
    ids.add(fill.id);
    const effectiveQty = fill.quantity * fillRatio;
    const direction = fill.side === 'LONG' ? 1 : -1;
    const slippedEntry = fill.entry * (1 + direction * (slippageBps + halfSpreadBps) / 10_000);
    const slippedExit = fill.exit * (1 - direction * (slippageBps + halfSpreadBps) / 10_000);
    const gross = direction * (fill.exit - fill.entry) * effectiveQty;
    const slippage = (fill.entry + fill.exit) * slippageBps / 10_000 * effectiveQty;
    const spread = (fill.entry + fill.exit) * halfSpreadBps / 10_000 * effectiveQty;
    const fees = (slippedEntry * entryFeeBps + slippedExit * exitFeeBps) / 10_000 * effectiveQty;
    const settlements = new Set<number>();
    const funding = fill.funding?.reduce((total, event) => {
      if (!Number.isSafeInteger(event.timestamp) || event.timestamp <= fill.enteredAt ||
          event.timestamp >= fill.exitedAt || settlements.has(event.timestamp) ||
          !Number.isFinite(event.markPrice) || event.markPrice <= 0 || !Number.isFinite(event.rate)) {
        throw new RangeError('Invalid or ambiguous historical funding event.');
      }
      settlements.add(event.timestamp);
      return total - direction * event.rate * event.markPrice * effectiveQty;
    }, 0) ?? null;
    const net = funding === null ? null : gross - slippage - spread - fees + funding;
    if (![gross, slippage, spread, fees, net ?? 0].every(Number.isFinite)) throw new RangeError('Replay amounts exceed numeric limits.');
    return {
      id: fill.id,
      exitedAt: fill.exitedAt,
      fillRatio,
      regime: fill.regime ?? 'UNSPECIFIED',
      mfeRiskMultiple: fill.mfeRiskMultiple ?? null,
      maeRiskMultiple: fill.maeRiskMultiple ?? null,
      gross,
      slippage,
      spread,
      fees,
      funding,
      net,
    };
  }).sort((left, right) => left.exitedAt - right.exitedAt || left.id.localeCompare(right.id));

  const unknownFundingTrades = trades.filter(trade => trade.net === null).length;
  if (unknownFundingTrades) return { trades, unknownFundingTrades, realized: null };
  const byExit = new Map<number, number>();
  const byRegime = new Map<string, { wins: number; losses: number; breakEven: number; winning: number; losing: number; net: number; count: number }>();
  let winning = 0, losing = 0, wins = 0, losses = 0;
  let totalFees = 0, totalSlippage = 0, totalSpread = 0, totalFunding = 0, partialFills = 0;
  let mfeSum = 0, mfeCount = 0, maeSum = 0, maeCount = 0;
  for (const trade of trades) {
    const net = trade.net!;
    if (net > 0) { winning += net; wins++; }
    if (net < 0) { losing -= net; losses++; }
    totalFees += trade.fees;
    totalSlippage += trade.slippage;
    totalSpread += trade.spread;
    totalFunding += trade.funding ?? 0;
    if (trade.fillRatio < 1) partialFills += 1;
    if (trade.mfeRiskMultiple !== null && Number.isFinite(trade.mfeRiskMultiple)) {
      mfeSum += trade.mfeRiskMultiple;
      mfeCount += 1;
    }
    if (trade.maeRiskMultiple !== null && Number.isFinite(trade.maeRiskMultiple)) {
      maeSum += trade.maeRiskMultiple;
      maeCount += 1;
    }
    const bucket = byRegime.get(trade.regime) ?? { wins: 0, losses: 0, breakEven: 0, winning: 0, losing: 0, net: 0, count: 0 };
    bucket.count += 1;
    bucket.net += net;
    if (net > 0) { bucket.wins += 1; bucket.winning += net; }
    else if (net < 0) { bucket.losses += 1; bucket.losing -= net; }
    else { bucket.breakEven += 1; }
    byRegime.set(trade.regime, bucket);
    byExit.set(trade.exitedAt, (byExit.get(trade.exitedAt) ?? 0) + net);
  }
  let equity = startingEquity, peak = startingEquity, maxDrawdown = 0;
  const equityCurve = Array.from(byExit, ([timestamp, delta]) => {
    equity += delta;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
    return { timestamp, equity };
  });
  if (![equity, winning, losing, maxDrawdown].every(Number.isFinite)) throw new RangeError('Portfolio amounts exceed numeric limits.');
  const regimeBreakdown: Record<string, RegimePerformanceSummary> = Object.fromEntries(
    [...byRegime.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([regime, bucket]) => [
      regime,
      {
        tradeCount: bucket.count,
        wins: bucket.wins,
        losses: bucket.losses,
        breakEven: bucket.breakEven,
        winRate: bucket.count ? bucket.wins / bucket.count : null,
        net: bucket.net,
        expectancy: bucket.count ? bucket.net / bucket.count : null,
        profitFactor: bucket.losing > 0 ? bucket.winning / bucket.losing : null,
      },
    ]),
  );
  return { trades, unknownFundingTrades, realized: {
    net: equity - startingEquity,
    tradeCount: trades.length,
    wins,
    losses,
    breakEven: trades.length - wins - losses,
    winRate: trades.length ? wins / trades.length : null,
    expectancy: trades.length ? (equity - startingEquity) / trades.length : null,
    profitFactor: losing > 0 ? winning / losing : null,
    maxDrawdown,
    grossProfit: winning,
    grossLoss: losing,
    totalFees,
    totalSlippage,
    totalSpread,
    totalFunding,
    partialFills,
    averageMfeR: mfeCount > 0 ? mfeSum / mfeCount : null,
    averageMaeR: maeCount > 0 ? maeSum / maeCount : null,
    regimeBreakdown,
    equityCurve,
  } };
}
