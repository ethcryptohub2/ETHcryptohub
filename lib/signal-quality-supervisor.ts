export type SignalQualityInput = {
  scannerType: 'STANDARD' | 'HIGH_RISK';
  symbol: string;
  side: 'LONG' | 'SHORT';
  timeframe: string;
  generatedAtMs: number;
  evaluatedAtMs: number;
  entryPrice: number | null;
  stopLoss: number | null;
  tp3: number | null;
  tp1?: number | null;
  tp2?: number | null;
  setupScore: number | null;
  quoteVolume24h: number | null;
  relativeVolume: number | null;
  atr: number | null;
  supertrend: 'BULLISH' | 'BEARISH' | 'UNAVAILABLE';
  emaDirection: 'BULLISH' | 'BEARISH' | 'MIXED' | 'UNAVAILABLE';
  btcRegime: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'UNAVAILABLE';
  structureAligned: boolean | null;
  structureReversalConfirmed?: boolean | null;
  rsi?: number | null;
  macdLine?: number | null;
  macdSignal?: number | null;
  macdHistogram?: number | null;
  adx?: number | null;
  vwap?: number | null;
  ema9?: number | null;
  ema20?: number | null;
  ema50?: number | null;
  ema200?: number | null;
  support?: number | null;
  resistance?: number | null;
  priceChangePercent24h?: number | null;
  duplicate: boolean;
  approvedToday: number;
  consecutiveLosses: number;
  lastLossAtMs?: number | null;
  recoveryProbeActive?: boolean;
};

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type CircuitBreakerDecision = {
  state: CircuitBreakerState;
  blocked: boolean;
  riskMultiplier: number;
  cooldownUntilMs: number | null;
  cooldownRemainingMs: number | null;
};

export type SignalQualityPolicy = {
  minimumScore: number;
  minimumRiskReward: number;
  maximumApprovedDaily: number;
  maximumConsecutiveLosses: number;
  minimumQuoteVolume: number;
  circuitBreakerCooldownMinutes?: number;
  circuitBreakerMaxCooldownMinutes?: number;
  reducedRiskMultiplier?: number;
};

export type SignalQualityDecision = {
  approved: boolean;
  status: 'APPROVE' | 'REJECT' | 'WAIT';
  evidenceComplete: boolean;
  score: number;
  riskReward: number | null;
  tp1RiskReward: number | null;
  tp2RiskReward: number | null;
  tp3RiskReward: number | null;
  evaluatedTarget: 'TP3';
  reasons: string[];
  components: Record<string, number>;
  circuitBreakerState: CircuitBreakerState;
  riskMultiplier: number;
};

export type SignalGuardianInput = {
  symbol: string;
  side: 'LONG' | 'SHORT';
  evaluatedAtMs: number;
  generatedAtMs: number;
  cooldownMinutes: number;
  structureReversalConfirmed: boolean | null;
  activeSignal: { id: string; side: 'LONG' | 'SHORT' } | null;
  lastClosedSignal: { id: string; side: 'LONG' | 'SHORT'; closedAtMs: number | null } | null;
};

export type SignalGuardianDecision = {
  allowed: boolean;
  normalizedSymbol: string;
  reasons: string[];
};

export function normalizeSignalSymbol(symbol: string): string {
  const hadPerpSuffix = /[-_.]?PERP$/i.test(symbol.trim());
  let normalized = symbol.trim().toUpperCase().replace(/[-_.]?PERP$/, '').replace(/:USDT$/, '');
  normalized = normalized.replace(/[^A-Z0-9]/g, '');
  if (normalized.length > 4 && (normalized.endsWith('USDT') || normalized.endsWith('USDC') || normalized.endsWith('USD1'))) {
    return normalized.slice(0, -4);
  }
  if (hadPerpSuffix && normalized.length > 3 && normalized.endsWith('USD')) {
    return normalized.slice(0, -3);
  }
  return normalized;
}

export function evaluateSignalGuardian(input: SignalGuardianInput): SignalGuardianDecision {
  const normalizedSymbol = normalizeSignalSymbol(input.symbol);
  const reasons: string[] = [];

  if (!normalizedSymbol) reasons.push('SIGNAL_SYMBOL_UNVERIFIED');
  if (!Number.isInteger(input.cooldownMinutes) || input.cooldownMinutes < 30 || input.cooldownMinutes > 60) {
    reasons.push('SYMBOL_COOLDOWN_POLICY_INVALID');
  }
  if (input.activeSignal) reasons.push('ACTIVE_SYMBOL_SIGNAL_EXISTS');

  const lastClosedSignal = input.lastClosedSignal;
  if (lastClosedSignal) {
    const closedAtMs = lastClosedSignal.closedAtMs;
    const closureTimeVerified = closedAtMs !== null && Number.isFinite(closedAtMs);
    const cooldownUntil = closedAtMs !== null && Number.isFinite(closedAtMs)
      ? closedAtMs + input.cooldownMinutes * 60_000
      : Number.POSITIVE_INFINITY;
    if (!closureTimeVerified || !Number.isFinite(input.evaluatedAtMs) || input.evaluatedAtMs < cooldownUntil) {
      if (!closureTimeVerified) reasons.push('SIGNAL_CLOSURE_TIMESTAMP_UNVERIFIED');
      reasons.push('SYMBOL_COOLDOWN_ACTIVE');
    }
    if (closedAtMs === null || !Number.isFinite(closedAtMs) ||
      !Number.isFinite(input.generatedAtMs) || input.generatedAtMs <= closedAtMs) {
      reasons.push('SIGNAL_GENERATED_AFTER_CLOSURE_UNVERIFIED');
    }
    if (lastClosedSignal.side !== input.side &&
      (!Number.isFinite(input.generatedAtMs) ||
        closedAtMs === null ||
        !Number.isFinite(closedAtMs) ||
        input.generatedAtMs <= closedAtMs ||
        input.structureReversalConfirmed !== true)) {
      reasons.push('OPPOSITE_SIGNAL_REVERSAL_UNCONFIRMED');
    }
  }

  return { allowed: reasons.length === 0, normalizedSymbol, reasons };
}

export const DEFAULT_SIGNAL_QUALITY_POLICY: SignalQualityPolicy = {
  minimumScore: 90,
  minimumRiskReward: 2,
  maximumApprovedDaily: 5,
  maximumConsecutiveLosses: 2,
  minimumQuoteVolume: 10_000_000,
  circuitBreakerCooldownMinutes: 240,
  circuitBreakerMaxCooldownMinutes: 1440,
  reducedRiskMultiplier: 0.5,
};

/**
 * Evaluates consecutive-loss circuit-breaker state with cooldown and half-open
 * single-probe recovery so capital is protected without permanent deadlock.
 */
export function evaluateCircuitBreakerState(input: {
  consecutiveLosses: number;
  lastLossAtMs?: number | null;
  evaluatedAtMs: number;
  recoveryProbeActive?: boolean;
  policy?: Pick<
    SignalQualityPolicy,
    'maximumConsecutiveLosses' | 'circuitBreakerCooldownMinutes' | 'circuitBreakerMaxCooldownMinutes' | 'reducedRiskMultiplier'
  >;
}): CircuitBreakerDecision {
  const maxLosses = input.policy?.maximumConsecutiveLosses ?? DEFAULT_SIGNAL_QUALITY_POLICY.maximumConsecutiveLosses;
  if (input.consecutiveLosses < maxLosses) {
    return {
      state: 'CLOSED',
      blocked: false,
      riskMultiplier: 1,
      cooldownUntilMs: null,
      cooldownRemainingMs: 0,
    };
  }

  const lastLossAtMs = input.lastLossAtMs ?? null;
  if (
    lastLossAtMs === null ||
    !Number.isFinite(lastLossAtMs) ||
    !Number.isFinite(input.evaluatedAtMs) ||
    input.evaluatedAtMs < lastLossAtMs
  ) {
    return {
      state: 'OPEN',
      blocked: true,
      riskMultiplier: 0,
      cooldownUntilMs: null,
      cooldownRemainingMs: null,
    };
  }

  const baseCooldownMinutes =
    input.policy?.circuitBreakerCooldownMinutes ?? DEFAULT_SIGNAL_QUALITY_POLICY.circuitBreakerCooldownMinutes ?? 240;
  const maxCooldownMinutes =
    input.policy?.circuitBreakerMaxCooldownMinutes ?? DEFAULT_SIGNAL_QUALITY_POLICY.circuitBreakerMaxCooldownMinutes ?? 1440;
  const reducedRisk =
    input.policy?.reducedRiskMultiplier ?? DEFAULT_SIGNAL_QUALITY_POLICY.reducedRiskMultiplier ?? 0.5;

  const excessLosses = Math.max(0, input.consecutiveLosses - maxLosses);
  const cooldownMinutes = Math.min(
    maxCooldownMinutes,
    baseCooldownMinutes * Math.pow(2, Math.min(excessLosses, 4)),
  );
  const cooldownUntilMs = lastLossAtMs + cooldownMinutes * 60_000;

  if (input.evaluatedAtMs < cooldownUntilMs) {
    return {
      state: 'OPEN',
      blocked: true,
      riskMultiplier: 0,
      cooldownUntilMs,
      cooldownRemainingMs: cooldownUntilMs - input.evaluatedAtMs,
    };
  }

  if (input.recoveryProbeActive) {
    return {
      state: 'HALF_OPEN',
      blocked: true,
      riskMultiplier: 0,
      cooldownUntilMs,
      cooldownRemainingMs: 0,
    };
  }

  return {
    state: 'HALF_OPEN',
    blocked: false,
    riskMultiplier: reducedRisk,
    cooldownUntilMs,
    cooldownRemainingMs: 0,
  };
}

export type SignalExecutionCostModel = {
  spreadBps: number;
  halfSpreadBps: number;
  feeBpsPerLeg: number;
  slippageBpsPerSide: number;
  fundingAllowanceBps: number;
  winCostBps: number;
  lossCostBps: number;
};

/**
 * Returns tiered bid-ask full spread (bps) based on 24h USDT quote volume.
 */
export function tieredSpreadBps(quoteVolume24h: number | null | undefined): number {
  if (quoteVolume24h === null || quoteVolume24h === undefined || !Number.isFinite(quoteVolume24h)) return 6;
  if (quoteVolume24h >= 500_000_000) return 2;
  if (quoteVolume24h >= 50_000_000) return 4;
  return 6;
}

/**
 * Computes conservative Binance USD-M Futures execution cost allowances in basis points.
 */
export function computeSignalExecutionCosts(
  scannerType: 'STANDARD' | 'HIGH_RISK',
  quoteVolume24h: number | null | undefined,
): SignalExecutionCostModel {
  const spreadBps = tieredSpreadBps(quoteVolume24h);
  const halfSpreadBps = spreadBps / 2;
  const feeBpsPerLeg = 5;
  const slippageBpsPerSide = scannerType === 'HIGH_RISK' ? 5 : 2;
  const fundingAllowanceBps = scannerType === 'STANDARD' ? 2 : 1;
  const winCostBps = 2 * feeBpsPerLeg + halfSpreadBps + slippageBpsPerSide + fundingAllowanceBps;
  const lossCostBps = 2 * feeBpsPerLeg + 2 * halfSpreadBps + 2 * slippageBpsPerSide + fundingAllowanceBps;
  return {
    spreadBps,
    halfSpreadBps,
    feeBpsPerLeg,
    slippageBpsPerSide,
    fundingAllowanceBps,
    winCostBps,
    lossCostBps,
  };
}

function directionForSide(side: 'LONG' | 'SHORT') {
  return side === 'LONG' ? 'BULLISH' : 'BEARISH';
}

function timeframeMs(timeframe: string) {
  const match = /^(\d+)(m|h)$/.exec(timeframe);
  if (!match) return null;
  return Number(match[1]) * (match[2] === 'h' ? 3_600_000 : 60_000);
}

function isFinitePositive(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function hasCompleteEvidence(input: SignalQualityInput, fresh: boolean): boolean {
  const isLong = input.side === 'LONG';
  const hasAnchorLevel = isLong
    ? isFinitePositive(input.support) && input.support < input.entryPrice!
    : isFinitePositive(input.resistance) && input.resistance > input.entryPrice!;
  const opposingLevelValid = isLong
    ? input.resistance === null || input.resistance === undefined ||
      (isFinitePositive(input.resistance) && input.resistance > input.entryPrice!)
    : input.support === null || input.support === undefined ||
      (isFinitePositive(input.support) && input.support < input.entryPrice!);
  const standardStructureValid =
    isFinitePositive(input.entryPrice) &&
    hasAnchorLevel &&
    opposingLevelValid;

  return fresh &&
    (input.supertrend === 'BULLISH' || input.supertrend === 'BEARISH') &&
    (input.emaDirection === 'BULLISH' || input.emaDirection === 'BEARISH' || input.emaDirection === 'MIXED') &&
    (input.btcRegime === 'BULLISH' || input.btcRegime === 'BEARISH' || input.btcRegime === 'NEUTRAL') &&
    typeof input.structureAligned === 'boolean' &&
    isFinitePositive(input.entryPrice) &&
    isFinitePositive(input.stopLoss) &&
    isFinitePositive(input.tp3) &&
    isFinitePositive(input.quoteVolume24h) &&
    isFiniteNumber(input.relativeVolume) &&
    isFinitePositive(input.atr) &&
    isFiniteNumber(input.setupScore) &&
    isFiniteNumber(input.rsi) &&
    isFiniteNumber(input.macdLine) &&
    isFiniteNumber(input.macdSignal) &&
    isFiniteNumber(input.macdHistogram) &&
    isFiniteNumber(input.adx) &&
    isFinitePositive(input.vwap) &&
    isFinitePositive(input.ema9) &&
    isFinitePositive(input.ema20) &&
    (input.scannerType !== 'STANDARD' ||
      (isFinitePositive(input.ema50) &&
        isFinitePositive(input.ema200) &&
        standardStructureValid));
}

function validateIndicatorConfirmation(input: SignalQualityInput): boolean {
  const isLong = input.side === 'LONG';
  const entry = input.entryPrice;
  if (!isFinitePositive(entry) ||
      !isFiniteNumber(input.rsi) ||
      !isFiniteNumber(input.macdLine) ||
      !isFiniteNumber(input.macdSignal) ||
      !isFiniteNumber(input.macdHistogram) ||
      !isFiniteNumber(input.adx) ||
      !isFinitePositive(input.vwap) ||
      !isFinitePositive(input.ema9) ||
      !isFinitePositive(input.ema20) ||
      (input.scannerType === 'STANDARD' &&
        (!isFinitePositive(input.ema50) || !isFinitePositive(input.ema200)))) {
    return false;
  }

  if (isLong ? !(input.ema9 > input.ema20 && entry > input.ema20) : !(input.ema9 < input.ema20 && entry < input.ema20)) {
    return false;
  }
  if (input.scannerType === 'STANDARD') {
    if (isLong ? entry <= input.ema200! : entry >= input.ema200!) {
      return false;
    }
    if (isLong ? input.ema20! <= input.ema50! : input.ema20! >= input.ema50!) return false;
    if (isFiniteNumber(input.priceChangePercent24h)) {
      if (isLong ? input.priceChangePercent24h < 0 : input.priceChangePercent24h > 0) return false;
    }
  }
  if (isFiniteNumber(input.priceChangePercent24h) && Math.abs(input.priceChangePercent24h) > 35) {
    return false;
  }
  if (!Number.isFinite(input.rsi) || input.rsi < 0 || input.rsi > 100) return false;
  if (input.scannerType === 'HIGH_RISK') {
    if (isLong ? (input.rsi < 50 || input.rsi > 75) : (input.rsi > 50 || input.rsi < 25)) return false;
  } else {
    if (isLong ? (input.rsi < 45 || input.rsi > 72) : (input.rsi > 55 || input.rsi < 28)) return false;
  }
  if (isLong ? input.macdHistogram! <= 0 || input.macdLine! <= input.macdSignal! :
      input.macdHistogram! >= 0 || input.macdLine! >= input.macdSignal!) return false;
  const minAdx = input.scannerType === 'HIGH_RISK' ? 18 : 20;
  if (input.adx < minAdx) return false;
  if (isLong ? entry <= input.vwap : entry >= input.vwap) return false;
  return true;
}

export function evaluateSignalQuality(
  input: SignalQualityInput,
  policy: SignalQualityPolicy = DEFAULT_SIGNAL_QUALITY_POLICY,
): SignalQualityDecision {
  const expectedDirection = directionForSide(input.side);
  const isLong = input.side === 'LONG';
  const costs = computeSignalExecutionCosts(input.scannerType, input.quoteVolume24h);
  let risk = 0;
  let riskReward: number | null = null;
  let tp1RiskReward: number | null = null;
  let tp2RiskReward: number | null = null;
  let tp3RiskReward: number | null = null;
  let riskPercent = Number.POSITIVE_INFINITY;
  let targetsOrdered = true;

  const computeTargetNetRr = (targetPrice: number | null | undefined): number | null => {
    if (!isFinitePositive(targetPrice) || !isFinitePositive(input.entryPrice) || risk <= 0) return null;
    const targetDist = isLong ? targetPrice - input.entryPrice : input.entryPrice - targetPrice;
    if (targetDist <= 0) return null;
    const grossRiskPct = (risk / input.entryPrice) * 100;
    const grossRewardPct = (targetDist / input.entryPrice) * 100;
    const netRewardPct = grossRewardPct - costs.winCostBps / 100;
    const netRiskPct = grossRiskPct + costs.lossCostBps / 100;
    return netRiskPct > 0 && netRewardPct > 0 ? netRewardPct / netRiskPct : null;
  };

  if (
    isFinitePositive(input.entryPrice) &&
    isFinitePositive(input.stopLoss) &&
    isFinitePositive(input.tp3)
  ) {
    risk = isLong ? input.entryPrice - input.stopLoss : input.stopLoss - input.entryPrice;
    const reward = isLong ? input.tp3 - input.entryPrice : input.entryPrice - input.tp3;

    if (isFinitePositive(input.tp1)) {
      const tp1Dist = isLong ? input.tp1 - input.entryPrice : input.entryPrice - input.tp1;
      const tp1Pct = (tp1Dist / input.entryPrice) * 100;
      if (
        tp1Dist <= 0 ||
        tp1Dist < risk * 0.8 - 1e-9 ||
        tp1Pct <= costs.winCostBps / 100 ||
        (isLong ? input.tp1 > input.tp3 : input.tp1 < input.tp3)
      ) {
        targetsOrdered = false;
      }
      if (isFinitePositive(input.tp2)) {
        if (isLong ? (input.tp2 < input.tp1 || input.tp2 > input.tp3) : (input.tp2 > input.tp1 || input.tp2 < input.tp3)) {
          targetsOrdered = false;
        }
      }
    } else if (isFinitePositive(input.tp2)) {
      if (isLong ? (input.tp2 <= input.entryPrice || input.tp2 > input.tp3) : (input.tp2 >= input.entryPrice || input.tp2 < input.tp3)) {
        targetsOrdered = false;
      }
    }

    if (risk > 0 && reward > 0 && targetsOrdered) {
      const grossRiskPct = (risk / input.entryPrice) * 100;
      const grossRewardPct = (reward / input.entryPrice) * 100;
      const netRewardPct = grossRewardPct - costs.winCostBps / 100;
      const netRiskPct = grossRiskPct + costs.lossCostBps / 100;
      riskReward = netRiskPct > 0 && netRewardPct > 0 ? netRewardPct / netRiskPct : null;
      tp1RiskReward = computeTargetNetRr(input.tp1);
      tp2RiskReward = computeTargetNetRr(input.tp2);
      tp3RiskReward = riskReward;
      riskPercent = grossRiskPct;
    } else if (risk > 0) {
      riskPercent = (risk / input.entryPrice) * 100;
    }
  }

  const interval = timeframeMs(input.timeframe);
  const age = input.evaluatedAtMs - input.generatedAtMs;
  const fresh = interval !== null && Number.isFinite(age) && age >= 0 &&
    age <= Math.max(interval * 1.5, 5 * 60_000);
  const evidenceComplete = hasCompleteEvidence(input, fresh);
  const indicatorConfirmed = validateIndicatorConfirmation(input);
  const trendAligned = input.supertrend === expectedDirection &&
    input.emaDirection === expectedDirection &&
    indicatorConfirmed;
  const btcAligned = input.btcRegime === 'NEUTRAL' || input.btcRegime === expectedDirection;
  const minRelativeVolume = input.scannerType === 'HIGH_RISK' ? 1.5 : 1.2;
  const volumeAligned = isFinitePositive(input.quoteVolume24h) &&
    input.quoteVolume24h >= policy.minimumQuoteVolume &&
    isFiniteNumber(input.relativeVolume) &&
    input.relativeVolume >= minRelativeVolume;

  const maxRiskPercent = input.scannerType === 'HIGH_RISK' ? 3 : 4;
  const atrPercent = isFinitePositive(input.atr) && isFinitePositive(input.entryPrice)
    ? (input.atr / input.entryPrice) * 100
    : Number.NaN;
  const stopToAtr = isFinitePositive(input.atr) && risk > 0 ? risk / input.atr : Number.NaN;
  const volatilityValid = isFinitePositive(input.atr) &&
    Number.isFinite(atrPercent) && atrPercent >= 0.1 - 1e-9 && atrPercent <= 5 + 1e-9 &&
    Number.isFinite(stopToAtr) && stopToAtr >= 1 - 1e-9 &&
    riskPercent >= 0.75 - 1e-9 && riskPercent <= maxRiskPercent + 1e-9;

  const anchorLevel = isLong ? input.support : input.resistance;
  const opposingLevel = isLong ? input.resistance : input.support;
  let structureRoomOk = input.scannerType !== 'STANDARD' ||
    (isFinitePositive(input.entryPrice) &&
      (isLong
        ? isFinitePositive(anchorLevel) && anchorLevel < input.entryPrice &&
          (opposingLevel === null || opposingLevel === undefined ||
            (isFinitePositive(opposingLevel) && opposingLevel > input.entryPrice))
        : isFinitePositive(anchorLevel) && anchorLevel > input.entryPrice &&
          (opposingLevel === null || opposingLevel === undefined ||
            (isFinitePositive(opposingLevel) && opposingLevel < input.entryPrice))));
  if (isFinitePositive(input.entryPrice) && risk > 0) {
    const firstTarget = isFinitePositive(input.tp1)
      ? input.tp1
      : isLong ? input.entryPrice + risk : input.entryPrice - risk;
    if (isLong && isFinitePositive(input.resistance) && input.resistance > input.entryPrice) {
      if (input.resistance < firstTarget - 1e-9) structureRoomOk = false;
    }
    if (!isLong && isFinitePositive(input.support) && input.support < input.entryPrice) {
      if (input.support > firstTarget + 1e-9) structureRoomOk = false;
    }
  }
  const structureValid = input.structureAligned === true && structureRoomOk;

  const rrPoints =
    riskReward !== null && riskReward >= policy.minimumRiskReward
      ? riskReward >= 3.0 ? 15 : riskReward >= 2.5 ? 14 : 13
      : 0;
  const setupPoints =
    input.setupScore !== null && Number.isFinite(input.setupScore) && input.setupScore >= 60
      ? Math.max(1, Math.min(5, Math.round(input.setupScore / 20)))
      : 0;
  const components = {
    trend: trendAligned ? 20 : 0,
    structure: structureValid ? 15 : 0,
    volume: volumeAligned ? 15 : 0,
    volatility: volatilityValid ? 10 : 0,
    btcRegime: btcAligned ? 10 : 0,
    freshness: fresh ? 10 : 0,
    riskReward: rrPoints,
    setup: setupPoints,
  };
  const score = Object.values(components).reduce((sum, value) => sum + value, 0);
  const reasons: string[] = [];
  if (input.duplicate) reasons.push('DUPLICATE_SIGNAL');
  if (!fresh) reasons.push('STALE_ENTRY');
  if (!evidenceComplete) reasons.push('EVIDENCE_INCOMPLETE');
  if (input.supertrend !== expectedDirection || input.emaDirection !== expectedDirection) {
    reasons.push('MULTI_TIMEFRAME_TREND_UNVERIFIED');
  }
  if (!indicatorConfirmed) reasons.push('INDICATOR_CONFIRMATION_FAILED');
  if (!structureValid) reasons.push('MARKET_STRUCTURE_UNVERIFIED');
  if (!volumeAligned) reasons.push('VOLUME_OR_LIQUIDITY_WEAK');
  if (!volatilityValid) reasons.push('VOLATILITY_OR_STOP_DISTANCE_UNSAFE');
  if (!btcAligned) reasons.push('BTC_REGIME_CONFLICT');
  if (!targetsOrdered || riskReward === null || riskReward < policy.minimumRiskReward) {
    reasons.push('NET_RISK_REWARD_BELOW_MINIMUM');
  }
  if (input.approvedToday >= policy.maximumApprovedDaily) reasons.push('DAILY_SIGNAL_CAP_REACHED');
  const circuitBreaker = evaluateCircuitBreakerState({
    consecutiveLosses: input.consecutiveLosses,
    lastLossAtMs: input.lastLossAtMs,
    evaluatedAtMs: input.evaluatedAtMs,
    recoveryProbeActive: input.recoveryProbeActive,
    policy,
  });
  if (circuitBreaker.blocked) reasons.push('CONSECUTIVE_LOSS_CIRCUIT_BREAKER');
  if (score < policy.minimumScore) reasons.push('QUALITY_SCORE_BELOW_MINIMUM');
  return {
    approved: reasons.length === 0,
    status: !evidenceComplete ? 'WAIT' : reasons.length === 0 ? 'APPROVE' : 'REJECT',
    evidenceComplete,
    score,
    riskReward,
    tp1RiskReward,
    tp2RiskReward,
    tp3RiskReward,
    evaluatedTarget: 'TP3',
    reasons,
    components,
    circuitBreakerState: circuitBreaker.state,
    riskMultiplier: circuitBreaker.blocked ? 0 : circuitBreaker.riskMultiplier,
  };
}

export type PostAiRevalidationInput = {
  timeframe: string;
  side: 'LONG' | 'SHORT';
  generatedAtMs: number;
  revalidatedAtMs: number;
  entryPrice: number | null;
  currentPrice?: number | null;
  stopLoss: number | null;
  tp1?: number | null;
  atr?: number | null;
  entryZoneLow?: number | null;
  entryZoneHigh?: number | null;
  guardianAllowed: boolean;
  duplicateSignal: boolean;
};

export type PostAiRevalidationResult = {
  passed: boolean;
  checkedAt: string;
  reasons: string[];
  currentPrice: number | null;
  ageMs: number | null;
};

/**
 * Revalidates signal freshness, current market price, and entry eligibility
 * after SmartExit AI Hub verification returns so stale or invalidated signals
 * fail closed before persistence/execution.
 */
export function validatePostAiRevalidation(input: PostAiRevalidationInput): PostAiRevalidationResult {
  const reasons: string[] = [];
  if (!input.guardianAllowed) reasons.push('POST_AI_GUARDIAN_BLOCKED');
  if (input.duplicateSignal) reasons.push('POST_AI_DUPLICATE_SIGNAL');

  const interval = timeframeMs(input.timeframe);
  const ageMs = Number.isFinite(input.revalidatedAtMs) && Number.isFinite(input.generatedAtMs)
    ? input.revalidatedAtMs - input.generatedAtMs
    : Number.NaN;
  const fresh = interval !== null && Number.isFinite(ageMs) && ageMs >= 0 &&
    ageMs <= Math.max(interval * 1.5, 5 * 60_000);
  if (!fresh) reasons.push('POST_AI_STALE_ENTRY');

  const currentPrice = input.currentPrice !== undefined ? input.currentPrice : null;
  if (!isFinitePositive(input.entryPrice) || !isFinitePositive(input.stopLoss)) {
    reasons.push('POST_AI_PRICE_INVALIDATED');
  } else if (currentPrice !== null) {
    if (!isFinitePositive(currentPrice)) {
      reasons.push('POST_AI_PRICE_INVALIDATED');
    } else {
      const isLong = input.side === 'LONG';
      if (isLong ? currentPrice <= input.stopLoss : currentPrice >= input.stopLoss) {
        reasons.push('POST_AI_STOP_LOSS_BREACHED');
      }
      if (isFinitePositive(input.tp1) && (isLong ? currentPrice >= input.tp1 : currentPrice <= input.tp1)) {
        reasons.push('POST_AI_TP1_ALREADY_REACHED');
      }
      const hasZone = isFinitePositive(input.entryZoneLow) && isFinitePositive(input.entryZoneHigh) &&
        input.entryZoneHigh >= input.entryZoneLow;
      const zoneOk = hasZone
        ? currentPrice >= input.entryZoneLow! && currentPrice <= input.entryZoneHigh!
        : true;
      const maxDrift = Math.max(isFinitePositive(input.atr) ? input.atr : 0, input.entryPrice * 0.015);
      if (!zoneOk && Math.abs(currentPrice - input.entryPrice) > maxDrift) {
        reasons.push('POST_AI_ENTRY_DRIFT_EXCEEDED');
      } else if (!hasZone && Math.abs(currentPrice - input.entryPrice) > maxDrift) {
        reasons.push('POST_AI_ENTRY_DRIFT_EXCEEDED');
      }
    }
  }

  return {
    passed: reasons.length === 0,
    checkedAt: new Date(Number.isFinite(input.revalidatedAtMs) ? input.revalidatedAtMs : Date.now()).toISOString(),
    reasons,
    currentPrice: isFinitePositive(currentPrice) ? currentPrice : null,
    ageMs: Number.isFinite(ageMs) ? ageMs : null,
  };
}
