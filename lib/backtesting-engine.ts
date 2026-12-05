export type BacktestCandle = {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
};

export type BacktestSignal = {
  id: string;
  strategy: 'STANDARD' | 'HIGH_RISK';
  side: 'LONG' | 'SHORT';
  generatedAt: number;
  entryExpiresAt: number;
  expiresAt: number;
  candleIntervalMs: number;
  entryPrice: number;
  entryZoneLow: number;
  entryZoneHigh: number;
  stop: number;
  tp1: number;
  tp2: number;
  tp3: number | null;
};

export type BacktestEvent = {
  type: 'ENTRY_REACHED' | 'TP1_HIT' | 'TP2_HIT' | 'TP3_HIT' | 'STOP_LOSS_HIT';
  observedAt: number;
  price: number;
};

export type OhlcAmbiguityReport = {
  detected: boolean;
  count: number;
  resolution: 'NONE' | 'STOP_FIRST' | 'FATAL_AMBIGUOUS';
};

export type BacktestResult = {
  signalId: string;
  strategy: BacktestSignal['strategy'];
  status: 'OPEN' | 'WAITING_ENTRY' | 'TP2_HIT' | 'TP3_HIT' | 'STOP_LOSS_HIT' |
    'MISSED' | 'ENTRY_INVALIDATED' | 'EXPIRED' | 'AMBIGUOUS' | 'DATA_INCOMPLETE';
  events: BacktestEvent[];
  simulatedEntry: number | null;
  simulatedExit: number | null;
  grossReturnPercent: number | null;
  grossRiskMultiple: number | null;
  mfePercent: number | null;
  maePercent: number | null;
  mfeRiskMultiple: number | null;
  maeRiskMultiple: number | null;
  tp1Hit: boolean;
  ohlcAmbiguity: OhlcAmbiguityReport;
  reason: string;
};

const validTimestamp = (value: number) => Number.isSafeInteger(value) && value >= 0;
const validPrice = (value: number) => Number.isFinite(value) && value > 0;

/**
 * An explicitly supplied TP3 closes the research position.
 * High-Risk strategy parity uses TP2 as the final target.
 */
export function evaluateHistoricalSignal(
  signal: BacktestSignal, candles: readonly BacktestCandle[], asOf: number,
): BacktestResult {
  const { generatedAt, entryExpiresAt, expiresAt, candleIntervalMs: interval } = signal;
  if (!signal.id || !['STANDARD', 'HIGH_RISK'].includes(signal.strategy) ||
      !['LONG', 'SHORT'].includes(signal.side) ||
      ![generatedAt, entryExpiresAt, expiresAt, asOf, interval].every(validTimestamp) ||
      interval < 2 || generatedAt >= entryExpiresAt || entryExpiresAt > expiresAt || asOf < generatedAt) {
    throw new RangeError('Invalid historical signal scope or time window.');
  }
  const direction = signal.side === 'LONG' ? 1 : -1;
  if (signal.tp3 === null && signal.strategy !== 'HIGH_RISK') throw new RangeError('Standard requires TP3.');
  const targetPrices = signal.tp3 === null ? [signal.tp1, signal.tp2] : [signal.tp1, signal.tp2, signal.tp3];
  const directionalLevels = [signal.stop, signal.entryPrice, ...targetPrices];
  if (![...directionalLevels, signal.entryZoneLow, signal.entryZoneHigh].every(validPrice) ||
      signal.entryZoneLow > signal.entryPrice || signal.entryPrice > signal.entryZoneHigh ||
      directionalLevels.some((level, index) => index > 0 && direction * (level - directionalLevels[index - 1]!) <= 0) ||
      (direction === 1
        ? signal.stop >= signal.entryZoneLow || signal.tp1 <= signal.entryZoneHigh
        : signal.stop <= signal.entryZoneHigh || signal.tp1 >= signal.entryZoneLow)) {
    throw new RangeError('Invalid historical entry, stop or TP1/TP2/TP3 ordering.');
  }

  const events: BacktestEvent[] = [];
  let simulatedEntry: number | null = null;
  let maxFavPrice: number | null = null;
  let maxAdvPrice: number | null = null;
  let ambiguityCount = 0;
  let ambiguityResolution: OhlcAmbiguityReport['resolution'] = 'NONE';
  let reached = 0;
  const targetEvents = ['TP1_HIT', 'TP2_HIT', 'TP3_HIT'] as const;
  const finalTarget = signal.tp3 === null ? 'TP2_HIT' : 'TP3_HIT';
  function finish(status: BacktestResult['status'], reason: string, simulatedExit: number | null = null): BacktestResult {
    const difference = simulatedEntry !== null && simulatedExit !== null
      ? direction * (simulatedExit - simulatedEntry) : null;
    const returnPercent = difference === null || simulatedEntry === null ? NaN : 100 * (difference / simulatedEntry);
    const riskDistance = simulatedEntry !== null ? Math.abs(simulatedEntry - signal.stop) : NaN;
    const riskMultiple = difference === null || simulatedEntry === null ? NaN : difference / riskDistance;
    const grossReturnPercent = Number.isFinite(returnPercent) ? returnPercent : null;
    const grossRiskMultiple = Number.isFinite(riskMultiple) ? riskMultiple : null;

    let mfePercent: number | null = null;
    let maePercent: number | null = null;
    let mfeRiskMultiple: number | null = null;
    let maeRiskMultiple: number | null = null;
    if (simulatedEntry !== null && maxFavPrice !== null && maxAdvPrice !== null) {
      const mfeDiff = Math.max(0, direction * (maxFavPrice - simulatedEntry));
      const maeDiff = Math.max(0, direction * (simulatedEntry - maxAdvPrice));
      mfePercent = 100 * (mfeDiff / simulatedEntry);
      maePercent = 100 * (maeDiff / simulatedEntry);
      mfeRiskMultiple = riskDistance > 0 ? mfeDiff / riskDistance : null;
      maeRiskMultiple = riskDistance > 0 ? maeDiff / riskDistance : null;
    }

    const finalResolution: OhlcAmbiguityReport['resolution'] =
      status === 'AMBIGUOUS' ? 'FATAL_AMBIGUOUS' : ambiguityResolution;
    const finalCount = status === 'AMBIGUOUS' ? Math.max(1, ambiguityCount) : ambiguityCount;

    return {
      signalId: signal.id,
      strategy: signal.strategy,
      status,
      events,
      simulatedEntry,
      simulatedExit,
      grossReturnPercent,
      grossRiskMultiple,
      mfePercent,
      maePercent,
      mfeRiskMultiple,
      maeRiskMultiple,
      tp1Hit: reached >= 1,
      ohlcAmbiguity: {
        detected: finalCount > 0,
        count: finalCount,
        resolution: finalResolution,
      },
      reason,
    };
  }

  // Use only fully observable candles and never examine the pre-signal portion of a bar.
  let expectedOpen = Math.ceil(generatedAt / interval) * interval;
  const stopTouched = (candle: BacktestCandle) => direction === 1 ? candle.low <= signal.stop : candle.high >= signal.stop;
  const targetTouched = (candle: BacktestCandle, target: number) => direction === 1 ? candle.high >= target : candle.low <= target;
  const insideEntry = (price: number) => price >= signal.entryZoneLow && price <= signal.entryZoneHigh;
  for (const candle of candles) {
    if (!validTimestamp(candle.openTime) || !validTimestamp(candle.closeTime)) {
      return finish('DATA_INCOMPLETE', 'A candle timestamp is invalid.');
    }
    if (candle.openTime < generatedAt || candle.closeTime >= asOf || candle.openTime >= expiresAt) continue;
    if (candle.openTime !== expectedOpen || candle.closeTime !== candle.openTime + interval - 1 ||
        ![candle.open, candle.high, candle.low, candle.close].every(validPrice) ||
        candle.low > Math.min(candle.open, candle.close) || candle.high < Math.max(candle.open, candle.close)) {
      return finish('DATA_INCOMPLETE', 'Historical candles are incomplete, out of order or invalid.');
    }
    expectedOpen += interval;
    const entryTouched = candle.high >= signal.entryZoneLow && candle.low <= signal.entryZoneHigh;
    const stillWaiting = simulatedEntry === null;
    const deadline = stillWaiting ? entryExpiresAt : expiresAt;
    if (candle.openTime >= deadline) break;
    const remaining = targetPrices.slice(reached);
    const stop = stopTouched(candle);
    const nextTarget = remaining.some(target => targetTouched(candle, target));
    const wouldTrigger = stillWaiting ? entryTouched : stop || nextTarget;
    if (candle.closeTime >= deadline) {
      if (wouldTrigger) return finish('AMBIGUOUS', 'An OHLC candle spans the deadline and contains a possible trigger.');
      break;
    }
    if (stillWaiting) {
      if (!entryTouched) {
        const invalidated = direction === 1 ? candle.high < signal.entryZoneLow : candle.low > signal.entryZoneHigh;
        return invalidated ? finish('ENTRY_INVALIDATED', 'Price moved beyond the entry zone toward the stop.') :
          finish('MISSED', 'Price moved beyond the entry zone toward the targets.');
      }
      if (!insideEntry(candle.open) && (stop || nextTarget)) {
        return finish('AMBIGUOUS', 'An OHLC candle contains both entry and an exit or target with unknown sequence.');
      }
      simulatedEntry = Math.min(signal.entryZoneHigh, Math.max(signal.entryZoneLow, candle.open));
      maxFavPrice = simulatedEntry;
      maxAdvPrice = simulatedEntry;
      events.push({ type: 'ENTRY_REACHED', price: simulatedEntry, observedAt: candle.closeTime });
    }
    if (maxFavPrice !== null && maxAdvPrice !== null) {
      const favBar = direction === 1 ? candle.high : candle.low;
      const advBar = direction === 1 ? candle.low : candle.high;
      maxFavPrice = direction === 1 ? Math.max(maxFavPrice, favBar) : Math.min(maxFavPrice, favBar);
      maxAdvPrice = direction === 1 ? Math.min(maxAdvPrice, advBar) : Math.max(maxAdvPrice, advBar);
    }
    const stopGap = direction * (candle.open - signal.stop) <= 0;
    while (reached < targetPrices.length && direction * (candle.open - targetPrices[reached]!) >= 0) {
      const price = targetPrices[reached]!;
      const type = targetEvents[reached]!;
      events.push({ type, price, observedAt: candle.openTime });
      reached++;
      if (type === finalTarget) return finish(type, 'The final target closed the simulated position after an opening gap.', price);
    }
    if (stop) {
      if (nextTarget) {
        ambiguityCount += 1;
        ambiguityResolution = 'STOP_FIRST';
      }
      const exit = stopGap ? candle.open : signal.stop;
      events.push({ type: 'STOP_LOSS_HIT', price: exit, observedAt: candle.closeTime });
      return finish('STOP_LOSS_HIT', 'The simulated position closed at the stop or a worse opening gap. The stop takes precedence over targets of unknown intrabar order.', exit);
    }
    while (reached < targetPrices.length && targetTouched(candle, targetPrices[reached]!)) {
      const target = targetPrices[reached]!;
      const type = targetEvents[reached]!;
      events.push({ type, price: target, observedAt: candle.closeTime });
      reached++;
      if (type === finalTarget) return finish(type, 'The final target closed the simulated position.', target);
    }
  }

  const deadline = simulatedEntry === null ? entryExpiresAt : expiresAt;
  const observedThrough = Math.min(asOf, deadline);
  if (expectedOpen + interval <= observedThrough) {
    return finish('DATA_INCOMPLETE', 'Closed candles are missing before the evaluation boundary.');
  }
  if (asOf >= deadline && expectedOpen < deadline) {
    return finish('DATA_INCOMPLETE', 'The candle covering the deadline is unavailable.');
  }
  if (asOf >= deadline) {
    return simulatedEntry === null ? finish('MISSED', 'The entry window expired without a verified entry.') :
      finish('EXPIRED', 'The position remained unresolved when the signal expired.');
  }
  return simulatedEntry === null ? finish('WAITING_ENTRY', 'The entry window remains open.') :
    finish('OPEN', 'The simulated position is open. Milestones do not realize returns.');
}

export type A2PullbackSignal = {
  id: string;
  strategy: BacktestSignal['strategy'];
  side: 'LONG' | 'SHORT';
  generatedAt: number;
  timeframeMs: number;
  entryRef: number;
  stop: number;
  tp1: number;
  tp2: number;
  tp3: number;
  pullbackFraction?: number;
  waitBars?: number;
  holdBars?: number;
  crossBps?: number;
  beOffsetPct?: number;
  trailPct?: number;
  touchPartialFillRatio?: number;
};

export type A2PullbackResult = {
  signalId: string;
  strategy: BacktestSignal['strategy'];
  status:
    | 'MISSED_LIMIT'
    | 'TP1_BEFORE_LIMIT'
    | 'STOP_LOSS_FILLBAR'
    | 'STOP_LOSS_GAP'
    | 'STOP_LOSS'
    | 'BREAKEVEN_STOP'
    | 'TRAILING_STOP'
    | 'TAKE_PROFIT_3'
    | 'TIME_EXPIRY'
    | 'DATA_INCOMPLETE';
  limitPrice: number;
  fillRatio: number;
  simulatedEntry: number | null;
  simulatedExit: number | null;
  enteredAt: number | null;
  exitedAt: number | null;
  grossReturnPercent: number | null;
  grossRiskMultiple: number | null;
  mfePercent: number | null;
  maePercent: number | null;
  mfeRiskMultiple: number | null;
  maeRiskMultiple: number | null;
  tp1Hit: boolean;
  ohlcAmbiguity: OhlcAmbiguityReport;
  reason: string;
};

/**
 * Evaluates the A2 Pullback (0.33R limit + K=4 wait + BE@TP1 + trailing stop) policy
 * strictly causally on 1-minute bars with conservative stop-first intrabar ordering,
 * partial/missed-fill tracking, MFE/MAE, and OHLC ambiguity reporting.
 */
export function evaluateA2PullbackSignal(
  signal: A2PullbackSignal,
  candles1m: readonly BacktestCandle[],
  asOf: number,
): A2PullbackResult {
  const interval = 60_000;
  const pullbackFraction = signal.pullbackFraction ?? 0.33;
  const waitBars = signal.waitBars ?? 4;
  const holdBars = signal.holdBars ?? 96;
  const crossFrac = (signal.crossBps ?? 1) / 10_000;
  const beOffsetPct = signal.beOffsetPct ?? 0.0015;
  const trailPct = signal.trailPct ?? 0.01;
  const touchPartialFillRatio = signal.touchPartialFillRatio ?? 0;

  if (
    !signal.id || !['STANDARD', 'HIGH_RISK'].includes(signal.strategy) ||
    !['LONG', 'SHORT'].includes(signal.side) ||
    ![signal.generatedAt, signal.timeframeMs, asOf].every(validTimestamp) ||
    signal.timeframeMs < interval || asOf < signal.generatedAt ||
    ![signal.entryRef, signal.stop, signal.tp1, signal.tp2, signal.tp3].every(validPrice) ||
    !Number.isFinite(pullbackFraction) || pullbackFraction <= 0 || pullbackFraction >= 1 ||
    !Number.isFinite(touchPartialFillRatio) || touchPartialFillRatio < 0 || touchPartialFillRatio > 1
  ) {
    throw new RangeError('Invalid A2 Pullback signal scope or levels.');
  }

  const isLong = signal.side === 'LONG';
  const direction = isLong ? 1 : -1;
  const risk = direction * (signal.entryRef - signal.stop);
  const validTargets = isLong
    ? signal.tp1 > signal.entryRef && signal.tp2 >= signal.tp1 && signal.tp3 >= signal.tp2
    : signal.tp1 < signal.entryRef && signal.tp2 <= signal.tp1 && signal.tp3 <= signal.tp2;
  if (risk <= 0 || !validTargets) {
    throw new RangeError('Invalid A2 Pullback stop or target progression.');
  }

  const limitPrice = signal.entryRef - direction * pullbackFraction * risk;
  if (limitPrice <= 0 || direction * (limitPrice - signal.stop) <= 0) {
    throw new RangeError('A2 Pullback limit price violates stop boundary.');
  }

  const waitUntil = signal.generatedAt + waitBars * signal.timeframeMs;
  const trigger = isLong ? limitPrice * (1 - crossFrac) : limitPrice * (1 + crossFrac);
  let ambiguityCount = 0;
  let ambiguityResolution: OhlcAmbiguityReport['resolution'] = 'NONE';

  function emptyResult(status: A2PullbackResult['status'], reason: string): A2PullbackResult {
    return {
      signalId: signal.id,
      strategy: signal.strategy,
      status,
      limitPrice,
      fillRatio: 0,
      simulatedEntry: null,
      simulatedExit: null,
      enteredAt: null,
      exitedAt: null,
      grossReturnPercent: null,
      grossRiskMultiple: null,
      mfePercent: null,
      maePercent: null,
      mfeRiskMultiple: null,
      maeRiskMultiple: null,
      tp1Hit: false,
      ohlcAmbiguity: { detected: false, count: 0, resolution: 'NONE' },
      reason,
    };
  }

  const observable = candles1m.filter(
    (c) => validTimestamp(c.openTime) && validTimestamp(c.closeTime) && c.openTime >= signal.generatedAt && c.closeTime < asOf,
  );
  if (!observable.length) {
    return emptyResult('DATA_INCOMPLETE', 'No fully closed 1-minute bars after signal timestamp.');
  }

  let expectedOpen = Math.ceil(signal.generatedAt / interval) * interval;
  let fillIndex = -1;
  let fillRatio = 0;
  let simulatedEntry = limitPrice;

  for (let i = 0; i < observable.length; i += 1) {
    const bar = observable[i]!;
    if (bar.openTime !== expectedOpen || bar.closeTime !== bar.openTime + interval - 1 ||
        ![bar.open, bar.high, bar.low, bar.close].every(validPrice) ||
        bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close)) {
      return emptyResult('DATA_INCOMPLETE', '1-minute candles are incomplete, out of order, or invalid.');
    }
    expectedOpen += interval;
    if (bar.openTime >= waitUntil) break;

    const tp1Reached = isLong ? bar.high >= signal.tp1 : bar.low <= signal.tp1;
    const crossedTrigger = isLong ? bar.low <= trigger : bar.high >= trigger;
    const touchedLimitOnly = !crossedTrigger && (isLong ? bar.low <= limitPrice : bar.high >= limitPrice);

    if (tp1Reached && !crossedTrigger && (!touchedLimitOnly || touchPartialFillRatio === 0)) {
      return emptyResult('TP1_BEFORE_LIMIT', 'Price reached TP1 before filling the pullback limit.');
    }
    if (isLong ? bar.open <= limitPrice : bar.open >= limitPrice) {
      if (isLong ? (bar.open <= trigger || bar.low <= trigger) : (bar.open >= trigger || bar.high >= trigger)) {
        simulatedEntry = isLong ? Math.min(bar.open, limitPrice) : Math.max(bar.open, limitPrice);
        fillRatio = 1;
        fillIndex = i;
        break;
      }
    }
    if (crossedTrigger) {
      simulatedEntry = limitPrice;
      fillRatio = 1;
      fillIndex = i;
      break;
    }
    if (touchedLimitOnly && touchPartialFillRatio > 0) {
      simulatedEntry = limitPrice;
      fillRatio = touchPartialFillRatio;
      fillIndex = i;
      break;
    }
  }

  if (fillIndex === -1) {
    if (expectedOpen < Math.min(asOf, waitUntil)) {
      return emptyResult('DATA_INCOMPLETE', '1-minute candles missing before A2 pullback wait expiry.');
    }
    return emptyResult('MISSED_LIMIT', 'Pullback limit was not filled within the wait window.');
  }

  const enteredBar = observable[fillIndex]!;
  const enteredAt = enteredBar.openTime;
  const holdEndMs = enteredAt + holdBars * signal.timeframeMs;
  const riskDist = Math.abs(simulatedEntry - signal.stop);

  function finalize(
    status: A2PullbackResult['status'],
    simulatedExit: number,
    exitedAt: number,
    maxFavPrice: number,
    maxAdvPrice: number,
    tp1Hit: boolean,
    reason: string,
  ): A2PullbackResult {
    const diff = direction * (simulatedExit - simulatedEntry);
    const grossReturnPercent = 100 * (diff / simulatedEntry);
    const grossRiskMultiple = riskDist > 0 ? diff / riskDist : null;
    const mfeDiff = Math.max(0, direction * (maxFavPrice - simulatedEntry));
    const maeDiff = Math.max(0, direction * (simulatedEntry - maxAdvPrice));
    return {
      signalId: signal.id,
      strategy: signal.strategy,
      status,
      limitPrice,
      fillRatio,
      simulatedEntry,
      simulatedExit,
      enteredAt,
      exitedAt,
      grossReturnPercent: Number.isFinite(grossReturnPercent) ? grossReturnPercent : null,
      grossRiskMultiple: grossRiskMultiple !== null && Number.isFinite(grossRiskMultiple) ? grossRiskMultiple : null,
      mfePercent: 100 * (mfeDiff / simulatedEntry),
      maePercent: 100 * (maeDiff / simulatedEntry),
      mfeRiskMultiple: riskDist > 0 ? mfeDiff / riskDist : null,
      maeRiskMultiple: riskDist > 0 ? maeDiff / riskDist : null,
      tp1Hit,
      ohlcAmbiguity: {
        detected: ambiguityCount > 0,
        count: ambiguityCount,
        resolution: ambiguityResolution,
      },
      reason,
    };
  }

  if (direction * (simulatedEntry - signal.stop) <= 0) {
    return finalize(
      'STOP_LOSS_GAP',
      simulatedEntry,
      enteredBar.closeTime,
      simulatedEntry,
      simulatedEntry,
      false,
      'Entry gapped beyond the stop level.',
    );
  }

  let activeStop = signal.stop;
  let tp1Hit = false;
  let extreme = simulatedEntry;
  let maxFavPrice = simulatedEntry;
  let maxAdvPrice = simulatedEntry;
  let exitIndex = fillIndex;

  for (let i = fillIndex; i < observable.length; i += 1) {
    const bar = observable[i]!;
    if (i > fillIndex) {
      if (bar.openTime !== expectedOpen || bar.closeTime !== bar.openTime + interval - 1 ||
          ![bar.open, bar.high, bar.low, bar.close].every(validPrice) ||
          bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close)) {
        return emptyResult('DATA_INCOMPLETE', '1-minute candles became discontinuous after entry.');
      }
      expectedOpen += interval;
    }
    if (i > fillIndex && bar.openTime >= holdEndMs) break;
    exitIndex = i;
    const isFillBar = i === fillIndex;
    maxFavPrice = isLong ? Math.max(maxFavPrice, bar.high) : Math.min(maxFavPrice, bar.low);
    maxAdvPrice = isLong ? Math.min(maxAdvPrice, bar.low) : Math.max(maxAdvPrice, bar.high);

    const trailLevel = tp1Hit
      ? (isLong ? extreme * (1 - trailPct) : extreme * (1 + trailPct))
      : (isLong ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY);
    const effectiveStop = isLong ? Math.max(activeStop, trailLevel) : Math.min(activeStop, trailLevel);
    const stopHit = isLong ? bar.low <= effectiveStop : bar.high >= effectiveStop;
    const tp3HitOnBar = isLong ? bar.high >= signal.tp3 : bar.low <= signal.tp3;

    if (stopHit) {
      if (!isFillBar && tp3HitOnBar) {
        ambiguityCount += 1;
        ambiguityResolution = 'STOP_FIRST';
      }
      const isTrail = tp1Hit && (isLong ? trailLevel > activeStop : trailLevel < activeStop);
      const status: A2PullbackResult['status'] = isFillBar
        ? 'STOP_LOSS_FILLBAR'
        : isTrail
          ? 'TRAILING_STOP'
          : (isLong ? activeStop > signal.stop : activeStop < signal.stop)
            ? 'BREAKEVEN_STOP'
            : 'STOP_LOSS';
      const gappedStop = isLong ? Math.min(bar.open, effectiveStop) : Math.max(bar.open, effectiveStop);
      const exitPrice = isFillBar ? effectiveStop : (isLong ? (bar.open <= effectiveStop ? gappedStop : effectiveStop) : (bar.open >= effectiveStop ? gappedStop : effectiveStop));
      return finalize(status, exitPrice, bar.closeTime, maxFavPrice, maxAdvPrice, tp1Hit, 'Conservative stop-first exit triggered.');
    }

    if (isFillBar) continue;

    if (!tp1Hit && (isLong ? bar.high >= signal.tp1 : bar.low <= signal.tp1)) {
      tp1Hit = true;
      activeStop = isLong
        ? Math.max(activeStop, simulatedEntry * (1 + beOffsetPct))
        : Math.min(activeStop, simulatedEntry * (1 - beOffsetPct));
      extreme = isLong ? Math.max(extreme, bar.high) : Math.min(extreme, bar.low);
      const sameBarTrail = isLong
        ? Math.max(activeStop, extreme * (1 - trailPct))
        : Math.min(activeStop, extreme * (1 + trailPct));
      if (isLong ? bar.close <= sameBarTrail : bar.close >= sameBarTrail) {
        return finalize('TRAILING_STOP', sameBarTrail, bar.closeTime, maxFavPrice, maxAdvPrice, tp1Hit, 'Trailing stop hit after TP1.');
      }
    } else if (tp1Hit) {
      extreme = isLong ? Math.max(extreme, bar.high) : Math.min(extreme, bar.low);
    }

    if (tp3HitOnBar) {
      return finalize('TAKE_PROFIT_3', signal.tp3, bar.closeTime, maxFavPrice, maxAdvPrice, tp1Hit, 'TP3 target reached.');
    }
  }

  const lastObserved = observable[exitIndex]!;
  if (lastObserved.openTime + interval < Math.min(asOf, holdEndMs)) {
    return emptyResult('DATA_INCOMPLETE', '1-minute candles ended before hold horizon elapsed.');
  }
  return finalize('TIME_EXPIRY', lastObserved.close, lastObserved.closeTime, maxFavPrice, maxAdvPrice, tp1Hit, 'Hold horizon elapsed without SL or TP3.');
}
