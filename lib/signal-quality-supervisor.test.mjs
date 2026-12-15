import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateCircuitBreakerState,
  evaluateSignalGuardian,
  evaluateSignalQuality,
  normalizeSignalSymbol,
} from './signal-quality-supervisor.ts';

const baseline = {
  scannerType: 'STANDARD', symbol: 'BTCUSDT', side: 'LONG', timeframe: '15m',
  generatedAtMs: Date.UTC(2026, 11, 2, 0, 0), evaluatedAtMs: Date.UTC(2026, 11, 2, 0, 5),
  entryPrice: 100, stopLoss: 99, tp3: 102.6, setupScore: 90, quoteVolume24h: 50_000_000,
  relativeVolume: 1.8, atr: 1, supertrend: 'BULLISH', emaDirection: 'BULLISH', btcRegime: 'BULLISH',
  rsi: 58, macdLine: 0.4, macdSignal: 0.2, macdHistogram: 0.2, adx: 24, vwap: 99.5,
  ema9: 99.8, ema20: 99.2, ema50: 98.5, ema200: 97, support: 98, resistance: 104,
  structureAligned: true, duplicate: false, approvedToday: 0, consecutiveLosses: 0,
};

test('approves a fresh aligned signal with net risk/reward above two', () => {
  const decision = evaluateSignalQuality(baseline);
  assert.equal(decision.approved, true);
  assert.equal(decision.status, 'APPROVE');
  assert.equal(decision.evidenceComplete, true);
  assert.equal(decision.score, 98);
  assert.ok(decision.riskReward >= 2);
  assert.ok(decision.riskReward < 2.5);
});

test('rejects stale duplicate weak signals with stable audit reasons', () => {
  const decision = evaluateSignalQuality({
    ...baseline,
    duplicate: true,
    evaluatedAtMs: baseline.generatedAtMs + 60 * 60_000,
    relativeVolume: 0.8,
  });
  assert.equal(decision.approved, false);
  assert.equal(decision.status, 'WAIT');
  assert.ok(decision.reasons.includes('DUPLICATE_SIGNAL'));
  assert.ok(decision.reasons.includes('STALE_ENTRY'));
  assert.ok(decision.reasons.includes('VOLUME_OR_LIQUIDITY_WEAK'));
});

test('rejects the daily cap and consecutive-loss circuit breaker independently of AI', () => {
  const decision = evaluateSignalQuality({ ...baseline, approvedToday: 5, consecutiveLosses: 2 });
  assert.equal(decision.approved, false);
  assert.equal(decision.status, 'REJECT');
  assert.equal(decision.evidenceComplete, true);
  assert.ok(decision.reasons.includes('DAILY_SIGNAL_CAP_REACHED'));
  assert.ok(decision.reasons.includes('CONSECUTIVE_LOSS_CIRCUIT_BREAKER'));
});

test('fails closed when historical indicator, regime, liquidity, or price evidence is missing', () => {
  const decision = evaluateSignalQuality({
    ...baseline,
    stopLoss: null,
    tp3: null,
    setupScore: null,
    quoteVolume24h: null,
    relativeVolume: null,
    atr: null,
    supertrend: 'UNAVAILABLE',
    emaDirection: 'UNAVAILABLE',
    btcRegime: 'UNAVAILABLE',
    structureAligned: null,
  });
  assert.equal(decision.approved, false);
  assert.equal(decision.riskReward, null);
  assert.ok(decision.reasons.includes('MULTI_TIMEFRAME_TREND_UNVERIFIED'));
  assert.ok(decision.reasons.includes('MARKET_STRUCTURE_UNVERIFIED'));
  assert.ok(decision.reasons.includes('VOLUME_OR_LIQUIDITY_WEAK'));
  assert.ok(decision.reasons.includes('VOLATILITY_OR_STOP_DISTANCE_UNSAFE'));
  assert.ok(decision.reasons.includes('BTC_REGIME_CONFLICT'));
  assert.ok(decision.reasons.includes('NET_RISK_REWARD_BELOW_MINIMUM'));
});

test('does not treat a future-dated signal as fresh', () => {
  const decision = evaluateSignalQuality({
    ...baseline,
    generatedAtMs: baseline.evaluatedAtMs + 1,
  });
  assert.equal(decision.approved, false);
  assert.equal(decision.status, 'WAIT');
  assert.ok(decision.reasons.includes('STALE_ENTRY'));
});

test('missing required indicator or opposing structure evidence returns WAIT, never approval', () => {
  const missingIndicator = evaluateSignalQuality({ ...baseline, macdSignal: null });
  assert.equal(missingIndicator.approved, false);
  assert.equal(missingIndicator.status, 'WAIT');
  assert.ok(missingIndicator.reasons.includes('EVIDENCE_INCOMPLETE'));

  const missingAnchorStructure = evaluateSignalQuality({ ...baseline, support: null });
  assert.equal(missingAnchorStructure.approved, false);
  assert.equal(missingAnchorStructure.status, 'WAIT');
  assert.ok(missingAnchorStructure.reasons.includes('EVIDENCE_INCOMPLETE'));
  assert.ok(missingAnchorStructure.reasons.includes('MARKET_STRUCTURE_UNVERIFIED'));

  const breakoutNoOpposingPivot = evaluateSignalQuality({ ...baseline, resistance: null });
  assert.equal(breakoutNoOpposingPivot.approved, true);
  assert.equal(breakoutNoOpposingPivot.status, 'APPROVE');

  const invalidStructure = evaluateSignalQuality({ ...baseline, support: 101 });
  assert.equal(invalidStructure.approved, false);
  assert.equal(invalidStructure.status, 'WAIT');
  assert.ok(invalidStructure.reasons.includes('EVIDENCE_INCOMPLETE'));
});

test('normalizes USDT perpetual aliases without stripping asset-name suffixes', () => {
  assert.equal(normalizeSignalSymbol('btc/usdt:usdt'), 'BTC');
  assert.equal(normalizeSignalSymbol('BTC-USDT-PERP'), 'BTC');
  assert.equal(normalizeSignalSymbol('WBTCUSDT'), 'WBTC');
  assert.equal(normalizeSignalSymbol('WBTC'), 'WBTC');
  assert.equal(normalizeSignalSymbol('STETHUSDT'), 'STETH');
  assert.equal(normalizeSignalSymbol('WETHUSDT'), 'WETH');
  assert.equal(normalizeSignalSymbol('BTCUSDC'), 'BTCUSDC');
});

test('guardian blocks active symbols and applies the configured closure cooldown', () => {
  const closedAtMs = baseline.generatedAtMs;
  const base = {
    symbol: 'BTCUSDT',
    side: 'LONG',
    generatedAtMs: closedAtMs + 1,
    evaluatedAtMs: closedAtMs + 10 * 60_000,
    cooldownMinutes: 30,
    structureReversalConfirmed: true,
    activeSignal: null,
    lastClosedSignal: { id: 'closed-1', side: 'LONG', closedAtMs },
  };
  const active = evaluateSignalGuardian({ ...base, activeSignal: { id: 'active-1', side: 'SHORT' } });
  assert.equal(active.allowed, false);
  assert.ok(active.reasons.includes('ACTIVE_SYMBOL_SIGNAL_EXISTS'));
  const coolingDown = evaluateSignalGuardian(base);
  assert.equal(coolingDown.allowed, false);
  assert.ok(coolingDown.reasons.includes('SYMBOL_COOLDOWN_ACTIVE'));
  assert.equal(evaluateSignalGuardian({
    ...base,
    evaluatedAtMs: closedAtMs + 31 * 60_000,
  }).allowed, true);
});

test('guardian requires a fresh confirmed structure break before an opposite signal', () => {
  const closedAtMs = baseline.generatedAtMs;
  const base = {
    symbol: 'ETHUSDT',
    side: 'SHORT',
    generatedAtMs: closedAtMs + 31 * 60_000,
    evaluatedAtMs: closedAtMs + 31 * 60_000,
    cooldownMinutes: 30,
    structureReversalConfirmed: false,
    activeSignal: null,
    lastClosedSignal: { id: 'closed-2', side: 'LONG', closedAtMs },
  };
  const unconfirmed = evaluateSignalGuardian(base);
  assert.equal(unconfirmed.allowed, false);
  assert.ok(unconfirmed.reasons.includes('OPPOSITE_SIGNAL_REVERSAL_UNCONFIRMED'));
  assert.equal(evaluateSignalGuardian({
    ...base,
    structureReversalConfirmed: true,
  }).allowed, true);
  assert.equal(evaluateSignalGuardian({
    ...base,
    generatedAtMs: closedAtMs,
    structureReversalConfirmed: true,
  }).allowed, false);
});

test('guardian blocks when a prior terminal signal has no verified closure timestamp', () => {
  const decision = evaluateSignalGuardian({
    symbol: 'SOLUSDT',
    side: 'LONG',
    generatedAtMs: baseline.generatedAtMs + 60_000,
    evaluatedAtMs: baseline.evaluatedAtMs + 60_000,
    cooldownMinutes: 30,
    structureReversalConfirmed: true,
    activeSignal: null,
    lastClosedSignal: { id: 'closed-without-time', side: 'SHORT', closedAtMs: null },
  });
  assert.equal(decision.allowed, false);
  assert.ok(decision.reasons.includes('SIGNAL_CLOSURE_TIMESTAMP_UNVERIFIED'));
  assert.ok(decision.reasons.includes('SYMBOL_COOLDOWN_ACTIVE'));
  assert.ok(decision.reasons.includes('SIGNAL_GENERATED_AFTER_CLOSURE_UNVERIFIED'));
  assert.ok(decision.reasons.includes('OPPOSITE_SIGNAL_REVERSAL_UNCONFIRMED'));
});

test('quality evaluator tolerates binary floating-point 0.75% stop boundary', () => {
  const baselineInput = {
    scannerType: 'HIGH_RISK',
    symbol: 'BTCUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: 1_700_000_000_000,
    evaluatedAtMs: 1_700_000_060_000,
    entryPrice: 100,
    stopLoss: 100 * (1 - 0.0075),
    tp3: 102.5,
    setupScore: 90,
    quoteVolume24h: 10_000_000,
    relativeVolume: 1.8,
    atr: 0.4,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'BULLISH',
    rsi: 58,
    macdLine: 0.4,
    macdSignal: 0.2,
    macdHistogram: 0.2,
    adx: 24,
    vwap: 99.5,
    ema9: 99.8,
    ema20: 99.2,
    structureAligned: true,
    duplicate: false,
    approvedToday: 0,
    consecutiveLosses: 0,
  };
  const decision = evaluateSignalQuality(baselineInput);
  assert.equal(decision.approved, true);
  assert.ok(!decision.reasons.includes('VOLATILITY_OR_STOP_DISTANCE_UNSAFE'));
});

test('rejects marginal gross 2.2R signal when fees, spread, slippage, and funding push net R:R below 2.0', () => {
  const decision = evaluateSignalQuality({ ...baseline, tp3: 102.2 });
  assert.equal(decision.approved, false);
  assert.ok(decision.riskReward !== null && decision.riskReward < 2);
  assert.ok(decision.reasons.includes('NET_RISK_REWARD_BELOW_MINIMUM'));
});

test('rejects sub-ATR stops, extreme ATR volatility, and unsafe High-Risk stop distances', () => {
  const subAtr = evaluateSignalQuality({ ...baseline, atr: 1.5, stopLoss: 99, tp3: 103 });
  assert.equal(subAtr.approved, false);
  assert.ok(subAtr.reasons.includes('VOLATILITY_OR_STOP_DISTANCE_UNSAFE'));

  const hyperAtr = evaluateSignalQuality({ ...baseline, atr: 6, stopLoss: 94, tp3: 120 });
  assert.equal(hyperAtr.approved, false);
  assert.ok(hyperAtr.reasons.includes('VOLATILITY_OR_STOP_DISTANCE_UNSAFE'));

  const hrWideStop = evaluateSignalQuality({
    ...baseline,
    scannerType: 'HIGH_RISK',
    timeframe: '5m',
    stopLoss: 96.5,
    tp3: 110,
  });
  assert.equal(hrWideStop.approved, false);
  assert.ok(hrWideStop.reasons.includes('VOLATILITY_OR_STOP_DISTANCE_UNSAFE'));
});

test('enforces RSI exhaustion bounds, MACD, ADX, VWAP, EMA stack, and S/R room when supplied', () => {
  const validEnriched = evaluateSignalQuality({
    ...baseline,
    tp1: 101,
    tp2: 102,
    rsi: 58,
    macdLine: 0.4,
    macdSignal: 0.2,
    macdHistogram: 0.2,
    adx: 24,
    vwap: 99.5,
    ema9: 99.8,
    ema20: 99.2,
    ema50: 98.5,
    ema200: 97,
    support: 98.5,
    resistance: 102.5,
    priceChangePercent24h: 2.1,
  });
  assert.equal(validEnriched.approved, true);

  const overbought = evaluateSignalQuality({ ...baseline, rsi: 81 });
  assert.equal(overbought.approved, false);
  assert.ok(overbought.reasons.includes('INDICATOR_CONFIRMATION_FAILED'));

  const lowAdxChop = evaluateSignalQuality({ ...baseline, adx: 15 });
  assert.equal(lowAdxChop.approved, false);
  assert.ok(lowAdxChop.reasons.includes('INDICATOR_CONFIRMATION_FAILED'));

  const wrongVwap = evaluateSignalQuality({ ...baseline, vwap: 101 });
  assert.equal(wrongVwap.approved, false);
  assert.ok(wrongVwap.reasons.includes('INDICATOR_CONFIRMATION_FAILED'));

  const macdConflict = evaluateSignalQuality({ ...baseline, macdHistogram: -0.05 });
  assert.equal(macdConflict.approved, false);
  assert.ok(macdConflict.reasons.includes('INDICATOR_CONFIRMATION_FAILED'));

  const blockedByResistance = evaluateSignalQuality({
    ...baseline,
    tp1: 101,
    resistance: 100.4,
  });
  assert.equal(blockedByResistance.approved, false);
  assert.ok(blockedByResistance.reasons.includes('MARKET_STRUCTURE_UNVERIFIED'));
});

test('enforces $10M minimum quote volume and High-Risk 1.5x relative volume', () => {
  const lowLiq = evaluateSignalQuality({ ...baseline, quoteVolume24h: 6_000_000 });
  assert.equal(lowLiq.approved, false);
  assert.ok(lowLiq.reasons.includes('VOLUME_OR_LIQUIDITY_WEAK'));

  const hrLowRvol = evaluateSignalQuality({
    ...baseline,
    scannerType: 'HIGH_RISK',
    timeframe: '5m',
    relativeVolume: 1.3,
    tp3: 103,
  });
  assert.equal(hrLowRvol.approved, false);
  assert.ok(hrLowRvol.reasons.includes('VOLUME_OR_LIQUIDITY_WEAK'));
});

test('circuit breaker enforces cooldown, half-open single-probe recovery, and escalated cooldowns without deadlocking', () => {
  const lossAt = Date.UTC(2026, 11, 2, 0, 0);
  const twoHoursLater = lossAt + 120 * 60_000;
  const fourHoursLater = lossAt + 240 * 60_000;
  const eightHoursLater = lossAt + 480 * 60_000;

  // Missing lastLossAtMs fails closed
  const missingTs = evaluateCircuitBreakerState({
    consecutiveLosses: 2,
    lastLossAtMs: null,
    evaluatedAtMs: fourHoursLater,
  });
  assert.equal(missingTs.state, 'OPEN');
  assert.equal(missingTs.blocked, true);

  // Within 240m cooldown -> OPEN and blocked
  const inCooldown = evaluateSignalQuality({
    ...baseline,
    generatedAtMs: twoHoursLater,
    evaluatedAtMs: twoHoursLater + 60_000,
    consecutiveLosses: 2,
    lastLossAtMs: lossAt,
  });
  assert.equal(inCooldown.approved, false);
  assert.equal(inCooldown.circuitBreakerState, 'OPEN');
  assert.equal(inCooldown.riskMultiplier, 0);
  assert.ok(inCooldown.reasons.includes('CONSECUTIVE_LOSS_CIRCUIT_BREAKER'));

  // After 240m cooldown -> HALF_OPEN single probe with 0.5x risk
  const halfOpenProbe = evaluateSignalQuality({
    ...baseline,
    generatedAtMs: fourHoursLater,
    evaluatedAtMs: fourHoursLater + 60_000,
    consecutiveLosses: 2,
    lastLossAtMs: lossAt,
    recoveryProbeActive: false,
  });
  assert.equal(halfOpenProbe.approved, true);
  assert.equal(halfOpenProbe.circuitBreakerState, 'HALF_OPEN');
  assert.equal(halfOpenProbe.riskMultiplier, 0.5);

  // Second concurrent signal while recovery probe is active -> blocked
  const concurrentBlocked = evaluateSignalQuality({
    ...baseline,
    generatedAtMs: fourHoursLater,
    evaluatedAtMs: fourHoursLater + 120_000,
    consecutiveLosses: 2,
    lastLossAtMs: lossAt,
    recoveryProbeActive: true,
  });
  assert.equal(concurrentBlocked.approved, false);
  assert.equal(concurrentBlocked.circuitBreakerState, 'HALF_OPEN');
  assert.ok(concurrentBlocked.reasons.includes('CONSECUTIVE_LOSS_CIRCUIT_BREAKER'));

  // 3rd consecutive loss escalates cooldown from 240m to 480m
  const escalatedBlocked = evaluateCircuitBreakerState({
    consecutiveLosses: 3,
    lastLossAtMs: lossAt,
    evaluatedAtMs: fourHoursLater + 60_000,
  });
  assert.equal(escalatedBlocked.state, 'OPEN');
  assert.equal(escalatedBlocked.blocked, true);

  const escalatedRecovered = evaluateCircuitBreakerState({
    consecutiveLosses: 3,
    lastLossAtMs: lossAt,
    evaluatedAtMs: eightHoursLater,
  });
  assert.equal(escalatedRecovered.state, 'HALF_OPEN');
  assert.equal(escalatedRecovered.blocked, false);
  assert.equal(escalatedRecovered.riskMultiplier, 0.5);
});

test('rejects sub-fee TP1 targets and extreme 24h overextension chases', () => {
  const subFeeTp1 = evaluateSignalQuality({
    ...baseline,
    entryPrice: 100,
    stopLoss: 99.9, // 0.1% stop (also caught by volatility, so keep stop 1% and test tp1 < winCostBps? No, tp1 >= 0.8*risk means tp1 is >=0.8% if risk>=1%, unless stop is 0.1% — test both!)
    tp1: 100.1,
    tp3: 103,
  });
  assert.equal(subFeeTp1.approved, false);
  assert.ok(subFeeTp1.reasons.includes('NET_RISK_REWARD_BELOW_MINIMUM'));

  const extremeChase = evaluateSignalQuality({
    ...baseline,
    priceChangePercent24h: 42,
  });
  assert.equal(extremeChase.approved, false);
  assert.ok(extremeChase.reasons.includes('INDICATOR_CONFIRMATION_FAILED'));
});

test('approves Standard SHORT breakdown when resistance anchor exists and support pivot is null', () => {
  const shortBreakdown = evaluateSignalQuality({
    ...baseline,
    side: 'SHORT',
    entryPrice: 100,
    stopLoss: 101.5,
    tp1: 98.5,
    tp2: 97,
    tp3: 95.5,
    supertrend: 'BEARISH',
    emaDirection: 'BEARISH',
    btcRegime: 'BEARISH',
    rsi: 40,
    macdLine: -0.4,
    macdSignal: -0.2,
    macdHistogram: -0.2,
    vwap: 100.5,
    ema9: 99.5,
    ema20: 100.2,
    ema50: 101,
    ema200: 102,
    support: null,
    resistance: 102,
    priceChangePercent24h: -3.5,
  });
  assert.equal(shortBreakdown.approved, true);
  assert.equal(shortBreakdown.status, 'APPROVE');
});
