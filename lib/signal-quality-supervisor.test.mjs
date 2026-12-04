import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateSignalGuardian,
  evaluateSignalQuality,
  normalizeSignalSymbol,
} from './signal-quality-supervisor.ts';

const baseline = {
  scannerType: 'STANDARD', symbol: 'BTCUSDT', side: 'LONG', timeframe: '15m',
  generatedAtMs: Date.UTC(2026, 11, 2, 0, 0), evaluatedAtMs: Date.UTC(2026, 11, 2, 0, 5),
  entryPrice: 100, stopLoss: 99, tp3: 102.2, setupScore: 90, quoteVolume24h: 50_000_000,
  relativeVolume: 1.8, atr: 1, supertrend: 'BULLISH', emaDirection: 'BULLISH', btcRegime: 'BULLISH',
  structureAligned: true, duplicate: false, approvedToday: 0, consecutiveLosses: 0,
};

test('approves a fresh aligned signal with net risk/reward above two', () => {
  const decision = evaluateSignalQuality(baseline);
  assert.equal(decision.approved, true);
  assert.equal(decision.score, 100);
  assert.ok(decision.riskReward >= 2);
});

test('rejects stale duplicate weak signals with stable audit reasons', () => {
  const decision = evaluateSignalQuality({
    ...baseline,
    duplicate: true,
    evaluatedAtMs: baseline.generatedAtMs + 60 * 60_000,
    relativeVolume: 0.8,
  });
  assert.equal(decision.approved, false);
  assert.ok(decision.reasons.includes('DUPLICATE_SIGNAL'));
  assert.ok(decision.reasons.includes('STALE_ENTRY'));
  assert.ok(decision.reasons.includes('VOLUME_OR_LIQUIDITY_WEAK'));
});

test('rejects the daily cap and consecutive-loss circuit breaker independently of AI', () => {
  const decision = evaluateSignalQuality({ ...baseline, approvedToday: 5, consecutiveLosses: 2 });
  assert.equal(decision.approved, false);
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
  assert.ok(decision.reasons.includes('STALE_ENTRY'));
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
    structureAligned: true,
    duplicate: false,
    approvedToday: 0,
    consecutiveLosses: 0,
  };
  const decision = evaluateSignalQuality(baselineInput);
  assert.equal(decision.approved, true);
  assert.ok(!decision.reasons.includes('VOLATILITY_OR_STOP_DISTANCE_UNSAFE'));
});
