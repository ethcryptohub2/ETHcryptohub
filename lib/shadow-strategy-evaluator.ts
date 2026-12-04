/**
 * Isolated, pure, side-effect-free shadow strategy evaluator for A2_Pullback_0.33R_K4 + BE@TP1.
 *
 * Designed exclusively for offline/shadow outcome recording without touching live execution,
 * signal_quality_settings, or customer enforcement.
 */

export type ShadowSide = 'LONG' | 'SHORT';

export type ShadowSignalInput = {
  signalKey: string;
  scannerType: 'STANDARD' | 'HIGH_RISK';
  symbol: string;
  side: ShadowSide;
  timeframe: string;
  generatedAtMs: number;
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number;
  quoteVolume24h?: number | null;
};

export type ShadowA2Plan = {
  strategyKey: 'A2_PULLBACK_033R_K4_BE_TP1';
  signalKey: string;
  scannerType: 'STANDARD' | 'HIGH_RISK';
  symbol: string;
  side: ShadowSide;
  timeframeMs: number;
  generatedAtMs: number;
  entryRef: number;
  limitPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number;
  waitUntilMs: number;
  holdDurationMs: number;
  spreadBps: number;
};

export type OneMinuteCandle = {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
};

export type ShadowSimulationOptions = {
  notional?: number;
  crossBps?: number;
  spreadBps?: number;
  entryFeeRate?: number;
  exitFeeRate?: number;
  tp3FeeRate?: number;
  stopSlipExtraBps?: number;
  adverseSelectionBps?: number;
  beOffsetPct?: number;
  trailPct?: number;
};

export type ShadowOutcome =
  | {
      filled: false;
      reason:
        | 'NO_CANDLES'
        | 'NO_FUTURE_BARS'
        | 'MISSED_LIMIT'
        | 'TP1_BEFORE_LIMIT';
    }
  | {
      filled: true;
      exitReason:
        | 'STOP_LOSS_FILLBAR'
        | 'STOP_LOSS_GAP'
        | 'STOP_LOSS'
        | 'BREAKEVEN_STOP'
        | 'TRAILING_STOP'
        | 'TAKE_PROFIT_3'
        | 'TIME_EXPIRY';
      entryFill: number;
      exitPrice: number;
      entryAtMs: number;
      closedAtMs: number;
      netPnl: number;
      grossPnl: number;
      fee: number;
      mfeR: number;
      maeR: number;
      tp1Hit: boolean;
    };

export type ShadowPortfolioPolicy = {
  maxConcurrent: number;
  maxConsecutiveLosses: number;
  breakerCooldownMs: number;
  symbolCooldownMs: number;
};

export const RECOMMENDED_SHADOW_PORTFOLIO_POLICY: ShadowPortfolioPolicy = {
  maxConcurrent: 3,
  maxConsecutiveLosses: 2,
  breakerCooldownMs: 4 * 3_600_000,
  symbolCooldownMs: 30 * 60_000,
};

export type ShadowOpenPosition = {
  symbol: string;
  closedAtMs: number;
  netPnl: number;
};

export type ShadowPortfolioState = {
  open: ShadowOpenPosition[];
  lastSymbolCloseMs: Record<string, number>;
  consecutiveLosses: number;
  breakerUntilMs: number;
};

function parseTimeframeMs(timeframe: string): number | null {
  const match = /^(\d+)(m|h)$/.exec(timeframe.trim());
  if (!match) return null;
  const count = Number(match[1]);
  if (!Number.isInteger(count) || count <= 0) return null;
  return count * (match[2] === 'h' ? 3_600_000 : 60_000);
}

/**
 * Returns tiered bid-ask full spread (bps) based on 24h quote volume.
 */
export function tieredSpreadBps(quoteVolume24h: number | null | undefined): number {
  if (quoteVolume24h === null || quoteVolume24h === undefined || !Number.isFinite(quoteVolume24h)) return 4;
  if (quoteVolume24h >= 500_000_000) return 2;
  if (quoteVolume24h >= 50_000_000) return 4;
  return 6;
}

/**
 * Builds the deterministic A2_Pullback_0.33R_K4 + BE@TP1 shadow execution plan for a signal.
 */
export function buildA2ShadowPlan(input: ShadowSignalInput): ShadowA2Plan | null {
  const tfMs = parseTimeframeMs(input.timeframe);
  if (
    !tfMs ||
    !Number.isFinite(input.generatedAtMs) ||
    ![input.entryPrice, input.stopLoss, input.tp1, input.tp2, input.tp3].every(
      (value) => Number.isFinite(value) && value > 0,
    )
  ) {
    return null;
  }

  const isLong = input.side === 'LONG';
  const risk = isLong ? input.entryPrice - input.stopLoss : input.stopLoss - input.entryPrice;
  if (risk <= 0) return null;

  const validTargets = isLong
    ? input.tp1 > input.entryPrice && input.tp3 >= input.tp1
    : input.tp1 < input.entryPrice && input.tp3 <= input.tp1;
  if (!validTargets) return null;

  const limitPrice = isLong ? input.entryPrice - 0.33 * risk : input.entryPrice + 0.33 * risk;
  if (limitPrice <= 0 || (isLong && limitPrice <= input.stopLoss) || (!isLong && limitPrice >= input.stopLoss)) {
    return null;
  }

  return {
    strategyKey: 'A2_PULLBACK_033R_K4_BE_TP1',
    signalKey: input.signalKey,
    scannerType: input.scannerType,
    symbol: input.symbol,
    side: input.side,
    timeframeMs: tfMs,
    generatedAtMs: input.generatedAtMs,
    entryRef: input.entryPrice,
    limitPrice,
    stopLoss: input.stopLoss,
    tp1: input.tp1,
    tp2: input.tp2,
    tp3: input.tp3,
    waitUntilMs: input.generatedAtMs + 4 * tfMs,
    holdDurationMs: 96 * tfMs,
    spreadBps: tieredSpreadBps(input.quoteVolume24h),
  };
}

function findFirstBarAtOrAfter(candles: readonly OneMinuteCandle[], timeMs: number): number {
  let lo = 0;
  let hi = candles.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid]!.openTime >= timeMs) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

/**
 * Evaluates a shadow A2 plan strictly causally on 1-minute candles using conservative maker cross-through
 * and pessimistic same-bar stop-first ordering.
 */
export function evaluateA2ShadowOutcomeOn1mCandles(
  plan: ShadowA2Plan,
  candles: readonly OneMinuteCandle[],
  options: ShadowSimulationOptions = {},
): ShadowOutcome {
  if (!candles.length) return { filled: false, reason: 'NO_CANDLES' };
  const startIdx = findFirstBarAtOrAfter(candles, plan.generatedAtMs);
  if (startIdx === -1) return { filled: false, reason: 'NO_FUTURE_BARS' };

  const notional = options.notional ?? 100;
  const crossFrac = (options.crossBps ?? 1) / 10_000;
  const halfSpread = ((options.spreadBps ?? plan.spreadBps) / 2) / 10_000;
  const entryFeeRate = options.entryFeeRate ?? 0.0002;
  const exitFeeRate = options.exitFeeRate ?? 0.0005;
  const tp3FeeRate = options.tp3FeeRate ?? 0.0002;
  const stopSlip = halfSpread + (options.stopSlipExtraBps ?? 2) / 10_000;
  const trailSlip = halfSpread + ((options.stopSlipExtraBps ?? 2) * 0.5) / 10_000;
  const advFrac = (options.adverseSelectionBps ?? 0) / 10_000;
  const beOffsetPct = options.beOffsetPct ?? 0.0015;
  const trailPct = options.trailPct ?? 0.01;

  const isLong = plan.side === 'LONG';
  const trigger = isLong ? plan.limitPrice * (1 - crossFrac) : plan.limitPrice * (1 + crossFrac);

  let fillIdx = -1;
  let rawEntry = plan.limitPrice;
  for (let i = startIdx; i < candles.length; i += 1) {
    const bar = candles[i]!;
    if (bar.openTime >= plan.waitUntilMs) break;
    if (isLong) {
      if (bar.high >= plan.tp1 && bar.low > trigger) {
        return { filled: false, reason: 'TP1_BEFORE_LIMIT' };
      }
      if (bar.open <= plan.limitPrice && (bar.open <= trigger || bar.low <= trigger)) {
        rawEntry = Math.min(bar.open, plan.limitPrice);
        fillIdx = i;
        break;
      }
      if (bar.low <= trigger) {
        rawEntry = plan.limitPrice;
        fillIdx = i;
        break;
      }
    } else {
      if (bar.low <= plan.tp1 && bar.high < trigger) {
        return { filled: false, reason: 'TP1_BEFORE_LIMIT' };
      }
      if (bar.open >= plan.limitPrice && (bar.open >= trigger || bar.high >= trigger)) {
        rawEntry = Math.max(bar.open, plan.limitPrice);
        fillIdx = i;
        break;
      }
      if (bar.high >= trigger) {
        rawEntry = plan.limitPrice;
        fillIdx = i;
        break;
      }
    }
  }
  if (fillIdx === -1) return { filled: false, reason: 'MISSED_LIMIT' };

  const entryFill = isLong ? rawEntry * (1 + advFrac) : rawEntry * (1 - advFrac);
  const qty = notional / entryFill;

  if ((isLong && entryFill <= plan.stopLoss) || (!isLong && entryFill >= plan.stopLoss)) {
    const exitPrice = isLong ? plan.stopLoss * (1 - stopSlip) : plan.stopLoss * (1 + stopSlip);
    const grossPnl = isLong ? (exitPrice - entryFill) * qty : (entryFill - exitPrice) * qty;
    const fee = notional * entryFeeRate + exitPrice * qty * exitFeeRate;
    return {
      filled: true,
      exitReason: 'STOP_LOSS_GAP',
      entryFill,
      exitPrice,
      entryAtMs: candles[fillIdx]!.openTime,
      closedAtMs: candles[fillIdx]!.closeTime,
      grossPnl: +grossPnl.toFixed(6),
      fee: +fee.toFixed(6),
      netPnl: +(grossPnl - fee).toFixed(6),
      mfeR: 0,
      maeR: 1,
      tp1Hit: false,
    };
  }

  const holdEndMs = candles[fillIdx]!.openTime + plan.holdDurationMs;
  let activeStop = plan.stopLoss;
  let tp1Hit = false;
  let extreme = rawEntry;
  let maxFav = rawEntry;
  let maxAdv = rawEntry;
  let exitPrice: number | null = null;
  let exitReason: Extract<ShadowOutcome, { filled: true }>['exitReason'] | null = null;
  let exitIdx = fillIdx;
  let usedTp3Maker = false;

  for (let i = fillIdx; i < candles.length; i += 1) {
    const bar = candles[i]!;
    if (i > fillIdx && bar.openTime >= holdEndMs) break;
    exitIdx = i;
    const isFillBar = i === fillIdx;

    if (isLong) {
      maxFav = Math.max(maxFav, bar.high);
      maxAdv = Math.min(maxAdv, bar.low);
      const trailLevel = tp1Hit ? extreme * (1 - trailPct) : Number.NEGATIVE_INFINITY;
      const effectiveStop = Math.max(activeStop, trailLevel);
      if (bar.low <= effectiveStop) {
        const isTrail = tp1Hit && trailLevel > activeStop;
        exitPrice = effectiveStop * (1 - (isTrail ? trailSlip : stopSlip));
        exitReason = isFillBar
          ? 'STOP_LOSS_FILLBAR'
          : isTrail
            ? 'TRAILING_STOP'
            : activeStop > plan.stopLoss
              ? 'BREAKEVEN_STOP'
              : 'STOP_LOSS';
        break;
      }
      if (isFillBar) continue;
      if (!tp1Hit && bar.high >= plan.tp1) {
        tp1Hit = true;
        activeStop = Math.max(activeStop, rawEntry * (1 + beOffsetPct));
        extreme = Math.max(extreme, bar.high);
        const tsSame = Math.max(activeStop, extreme * (1 - trailPct));
        if (bar.close <= tsSame) {
          exitPrice = tsSame * (1 - trailSlip);
          exitReason = 'TRAILING_STOP';
          break;
        }
      } else if (tp1Hit) {
        extreme = Math.max(extreme, bar.high);
      }
      if (bar.high >= plan.tp3) {
        exitPrice = plan.tp3;
        exitReason = 'TAKE_PROFIT_3';
        usedTp3Maker = true;
        break;
      }
    } else {
      maxFav = Math.min(maxFav, bar.low);
      maxAdv = Math.max(maxAdv, bar.high);
      const trailLevel = tp1Hit ? extreme * (1 + trailPct) : Number.POSITIVE_INFINITY;
      const effectiveStop = Math.min(activeStop, trailLevel);
      if (bar.high >= effectiveStop) {
        const isTrail = tp1Hit && trailLevel < activeStop;
        exitPrice = effectiveStop * (1 + (isTrail ? trailSlip : stopSlip));
        exitReason = isFillBar
          ? 'STOP_LOSS_FILLBAR'
          : isTrail
            ? 'TRAILING_STOP'
            : activeStop < plan.stopLoss
              ? 'BREAKEVEN_STOP'
              : 'STOP_LOSS';
        break;
      }
      if (isFillBar) continue;
      if (!tp1Hit && bar.low <= plan.tp1) {
        tp1Hit = true;
        activeStop = Math.min(activeStop, rawEntry * (1 - beOffsetPct));
        extreme = Math.min(extreme, bar.low);
        const tsSame = Math.min(activeStop, extreme * (1 + trailPct));
        if (bar.close >= tsSame) {
          exitPrice = tsSame * (1 + trailSlip);
          exitReason = 'TRAILING_STOP';
          break;
        }
      } else if (tp1Hit) {
        extreme = Math.min(extreme, bar.low);
      }
      if (bar.low <= plan.tp3) {
        exitPrice = plan.tp3;
        exitReason = 'TAKE_PROFIT_3';
        usedTp3Maker = true;
        break;
      }
    }
  }

  if (exitPrice === null || exitReason === null) {
    const close = candles[exitIdx]!.close;
    exitPrice = isLong ? close * (1 - halfSpread) : close * (1 + halfSpread);
    exitReason = 'TIME_EXPIRY';
  }

  const grossPnl = isLong ? (exitPrice - entryFill) * qty : (entryFill - exitPrice) * qty;
  const fee = notional * entryFeeRate + exitPrice * qty * (usedTp3Maker ? tp3FeeRate : exitFeeRate);
  const riskDist = Math.abs(entryFill - plan.stopLoss);
  const mfeR = riskDist > 0 ? Math.max(0, (isLong ? maxFav - entryFill : entryFill - maxFav) / riskDist) : 0;
  const maeR = riskDist > 0 ? Math.max(0, (isLong ? entryFill - maxAdv : maxAdv - entryFill) / riskDist) : 0;

  return {
    filled: true,
    exitReason,
    entryFill,
    exitPrice,
    entryAtMs: candles[fillIdx]!.openTime,
    closedAtMs: candles[exitIdx]!.closeTime,
    grossPnl: +grossPnl.toFixed(6),
    fee: +fee.toFixed(6),
    netPnl: +(grossPnl - fee).toFixed(6),
    mfeR: +mfeR.toFixed(3),
    maeR: +maeR.toFixed(3),
    tp1Hit,
  };
}

/**
 * Pure portfolio admission check implementing maxConcurrent + 2-loss cooldown breaker + symbol cooldown.
 */
export function evaluateShadowPortfolioAdmission(
  state: ShadowPortfolioState,
  candidate: { symbol: string; evaluatedAtMs: number },
  policy: ShadowPortfolioPolicy = RECOMMENDED_SHADOW_PORTFOLIO_POLICY,
): { allowed: boolean; reasons: string[]; nextState: ShadowPortfolioState } {
  const stillOpen: ShadowOpenPosition[] = [];
  const closedEvents: ShadowOpenPosition[] = [];
  for (const pos of state.open) {
    if (pos.closedAtMs <= candidate.evaluatedAtMs) closedEvents.push(pos);
    else stillOpen.push(pos);
  }
  closedEvents.sort((a, b) => a.closedAtMs - b.closedAtMs);

  const lastSymbolCloseMs = { ...state.lastSymbolCloseMs };
  let consecutiveLosses = state.consecutiveLosses;
  let breakerUntilMs = state.breakerUntilMs;

  for (const cl of closedEvents) {
    lastSymbolCloseMs[cl.symbol] = Math.max(lastSymbolCloseMs[cl.symbol] ?? 0, cl.closedAtMs);
    if (cl.netPnl < 0) {
      consecutiveLosses += 1;
      if (consecutiveLosses >= policy.maxConsecutiveLosses && policy.breakerCooldownMs > 0) {
        breakerUntilMs = Math.max(breakerUntilMs, cl.closedAtMs + policy.breakerCooldownMs);
      }
    } else {
      consecutiveLosses = 0;
    }
  }

  if (
    policy.breakerCooldownMs > 0 &&
    consecutiveLosses >= policy.maxConsecutiveLosses &&
    candidate.evaluatedAtMs >= breakerUntilMs
  ) {
    consecutiveLosses = 0;
  }

  const reasons: string[] = [];
  if (stillOpen.length >= policy.maxConcurrent) reasons.push('MAX_CONCURRENT_REACHED');
  if (consecutiveLosses >= policy.maxConsecutiveLosses) reasons.push('CONSECUTIVE_LOSS_BREAKER_ACTIVE');
  if (stillOpen.some((pos) => pos.symbol === candidate.symbol)) reasons.push('ACTIVE_SYMBOL_POSITION');
  const lastClose = lastSymbolCloseMs[candidate.symbol];
  if (lastClose !== undefined && candidate.evaluatedAtMs - lastClose < policy.symbolCooldownMs) {
    reasons.push('SYMBOL_COOLDOWN_ACTIVE');
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    nextState: {
      open: stillOpen,
      lastSymbolCloseMs,
      consecutiveLosses,
      breakerUntilMs,
    },
  };
}
