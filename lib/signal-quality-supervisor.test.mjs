import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateSignalQuality } from './signal-quality-supervisor.ts';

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
