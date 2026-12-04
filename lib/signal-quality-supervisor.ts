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
  setupScore: number | null;
  quoteVolume24h: number | null;
  relativeVolume: number | null;
  atr: number | null;
  supertrend: 'BULLISH' | 'BEARISH' | 'UNAVAILABLE';
  emaDirection: 'BULLISH' | 'BEARISH' | 'MIXED' | 'UNAVAILABLE';
  btcRegime: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'UNAVAILABLE';
  structureAligned: boolean | null;
  structureReversalConfirmed?: boolean | null;
  duplicate: boolean;
  approvedToday: number;
  consecutiveLosses: number;
};

export type SignalQualityPolicy = {
  minimumScore: number;
  minimumRiskReward: number;
  maximumApprovedDaily: number;
  maximumConsecutiveLosses: number;
  minimumQuoteVolume: number;
};

export type SignalQualityDecision = {
  approved: boolean;
  score: number;
  riskReward: number | null;
  reasons: string[];
  components: Record<string, number>;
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
  let normalized = symbol.trim().toUpperCase().replace(/[-_.]?PERP$/, '').replace(/:USDT$/, '');
  normalized = normalized.replace(/[^A-Z0-9]/g, '');
  return normalized.length > 4 && normalized.endsWith('USDT')
    ? normalized.slice(0, -4)
    : normalized;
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
  minimumScore: 85,
  minimumRiskReward: 2,
  maximumApprovedDaily: 5,
  maximumConsecutiveLosses: 2,
  minimumQuoteVolume: 5_000_000,
};

function directionForSide(side: 'LONG' | 'SHORT') {
  return side === 'LONG' ? 'BULLISH' : 'BEARISH';
}

function timeframeMs(timeframe: string) {
  const match = /^(\d+)(m|h)$/.exec(timeframe);
  if (!match) return null;
  return Number(match[1]) * (match[2] === 'h' ? 3_600_000 : 60_000);
}

export function evaluateSignalQuality(
  input: SignalQualityInput,
  policy: SignalQualityPolicy = DEFAULT_SIGNAL_QUALITY_POLICY,
): SignalQualityDecision {
  const expectedDirection = directionForSide(input.side);
  let riskReward: number | null = null;
  let riskPercent = Number.POSITIVE_INFINITY;
  if (
    typeof input.entryPrice === 'number' && Number.isFinite(input.entryPrice) &&
    typeof input.stopLoss === 'number' && Number.isFinite(input.stopLoss) &&
    typeof input.tp3 === 'number' && Number.isFinite(input.tp3)
  ) {
    const risk = input.side === 'LONG'
      ? input.entryPrice - input.stopLoss
      : input.stopLoss - input.entryPrice;
    const reward = input.side === 'LONG'
      ? input.tp3 - input.entryPrice
      : input.entryPrice - input.tp3;
    riskReward = risk > 0 && reward > 0 ? reward / risk : null;
    riskPercent = input.entryPrice > 0 ? risk / input.entryPrice * 100 : Number.POSITIVE_INFINITY;
  }
  const interval = timeframeMs(input.timeframe);
  const age = input.evaluatedAtMs - input.generatedAtMs;
  const fresh = interval !== null && Number.isFinite(age) && age >= 0 &&
    age <= Math.max(interval * 1.5, 5 * 60_000);
  const trendAligned = input.supertrend === expectedDirection && input.emaDirection === expectedDirection;
  const btcAligned = input.btcRegime === 'NEUTRAL' || input.btcRegime === expectedDirection;
  const volumeAligned = input.quoteVolume24h !== null && Number.isFinite(input.quoteVolume24h) &&
    input.quoteVolume24h >= policy.minimumQuoteVolume && input.relativeVolume !== null &&
    Number.isFinite(input.relativeVolume) && input.relativeVolume >= 1.2;
  const volatilityValid = input.atr !== null && Number.isFinite(input.atr) &&
    input.atr > 0 && riskPercent >= 0.75 - 1e-9 && riskPercent <= 4 + 1e-9;
  const components = {
    trend: trendAligned ? 20 : 0,
    structure: input.structureAligned === true ? 15 : 0,
    volume: volumeAligned ? 15 : 0,
    volatility: volatilityValid ? 10 : 0,
    btcRegime: btcAligned ? 10 : 0,
    freshness: fresh ? 10 : 0,
    riskReward: riskReward !== null && riskReward >= policy.minimumRiskReward ? 15 : 0,
    setup: input.setupScore !== null && Number.isFinite(input.setupScore) && input.setupScore >= 85 ? 5 : 0,
  };
  const score = Object.values(components).reduce((sum, value) => sum + value, 0);
  const reasons: string[] = [];
  if (input.duplicate) reasons.push('DUPLICATE_SIGNAL');
  if (!fresh) reasons.push('STALE_ENTRY');
  if (!trendAligned) reasons.push('MULTI_TIMEFRAME_TREND_UNVERIFIED');
  if (input.structureAligned !== true) reasons.push('MARKET_STRUCTURE_UNVERIFIED');
  if (!volumeAligned) reasons.push('VOLUME_OR_LIQUIDITY_WEAK');
  if (!volatilityValid) reasons.push('VOLATILITY_OR_STOP_DISTANCE_UNSAFE');
  if (!btcAligned) reasons.push('BTC_REGIME_CONFLICT');
  if (riskReward === null || riskReward < policy.minimumRiskReward) reasons.push('NET_RISK_REWARD_BELOW_MINIMUM');
  if (input.approvedToday >= policy.maximumApprovedDaily) reasons.push('DAILY_SIGNAL_CAP_REACHED');
  if (input.consecutiveLosses >= policy.maximumConsecutiveLosses) reasons.push('CONSECUTIVE_LOSS_CIRCUIT_BREAKER');
  if (score < policy.minimumScore) reasons.push('QUALITY_SCORE_BELOW_MINIMUM');
  return {
    approved: reasons.length === 0,
    score,
    riskReward,
    reasons,
    components,
  };
}
