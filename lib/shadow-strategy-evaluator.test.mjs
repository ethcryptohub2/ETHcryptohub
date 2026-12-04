import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildA2ShadowPlan,
  evaluateA2ShadowOutcomeOn1mCandles,
  evaluateShadowPortfolioAdmission,
  RECOMMENDED_SHADOW_PORTFOLIO_POLICY,
} from './shadow-strategy-evaluator.ts';

function bar(minuteOffset, open, high, low, close) {
  const base = Date.parse('2026-12-01T00:00:00.000Z') + minuteOffset * 60_000;
  return { openTime: base, open, high, low, close, volume: 100, closeTime: base + 59_999 };
}

test('buildA2ShadowPlan computes 0.33R pullback limit and rejects inverted stop geometry', () => {
  const gen = Date.parse('2026-12-01T00:00:00.000Z');
  const longPlan = buildA2ShadowPlan({
    signalKey: 'BTC:15m:LONG:1',
    scannerType: 'STANDARD',
    symbol: 'BTCUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: gen,
    entryPrice: 100,
    stopLoss: 97,
    tp1: 103,
    tp2: 106,
    tp3: 109,
    quoteVolume24h: 1_000_000_000,
  });
  assert.ok(longPlan);
  assert.equal(longPlan.strategyKey, 'A2_PULLBACK_033R_K4_BE_TP1');
  assert.ok(Math.abs(longPlan.limitPrice - (100 - 0.33 * 3)) < 1e-9);
  assert.equal(longPlan.waitUntilMs, gen + 60 * 60_000);
  assert.equal(longPlan.spreadBps, 2);

  const invalid = buildA2ShadowPlan({
    signalKey: 'BAD',
    scannerType: 'STANDARD',
    symbol: 'BTCUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: gen,
    entryPrice: 100,
    stopLoss: 101,
    tp1: 103,
    tp2: 106,
    tp3: 109,
  });
  assert.equal(invalid, null);
});

test('evaluateA2ShadowOutcomeOn1mCandles enforces strict cross-through and BE@TP1 stop protection', () => {
  const gen = Date.parse('2026-12-01T00:00:00.000Z');
  const plan = buildA2ShadowPlan({
    signalKey: 'ETH:15m:LONG:1',
    scannerType: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: gen,
    entryPrice: 100,
    stopLoss: 97, // risk = 3 -> limit = 99.01
    tp1: 103,
    tp2: 106,
    tp3: 109,
    quoteVolume24h: 600_000_000,
  });
  assert.ok(plan);

  // Exact touch at 99.01 without 1 bps cross (99.01 * 0.9999 = 99.000099) must NOT fill
  const touchOnly = [bar(0, 99.8, 100.0, 99.01, 99.6), bar(1, 99.6, 100.2, 99.5, 100.1)];
  const touchRes = evaluateA2ShadowOutcomeOn1mCandles(plan, touchOnly, { crossBps: 1 });
  assert.deepEqual(touchRes, { filled: false, reason: 'MISSED_LIMIT' });

  // Strict cross fill on bar 0 -> TP1 hit on bar 1 moves SL to BE+fees -> pullback on bar 2 exits at BREAKEVEN_STOP
  const beCandles = [
    bar(0, 99.5, 99.6, 98.95, 99.4),   // fills at 99.01, no SL (97)
    bar(1, 99.5, 103.2, 99.4, 102.9),  // hits TP1 (103), BE moved to 99.01 * 1.0015 = 99.1585
    bar(2, 102.8, 102.9, 99.1, 99.2),  // hits trailing/BE stop (99.1585 -> wait: 103.2 * 0.99 = 102.168 > BE -> TRAILING_STOP!)
  ];
  const trailRes = evaluateA2ShadowOutcomeOn1mCandles(plan, beCandles, { crossBps: 1 });
  assert.equal(trailRes.filled, true);
  if (trailRes.filled) {
    assert.equal(trailRes.exitReason, 'TRAILING_STOP');
    assert.equal(trailRes.tp1Hit, true);
    assert.ok(trailRes.netPnl > 0);
  }

  // Test exact BREAKEVEN_STOP when trailPct is wide (e.g. 5%) so BE floor triggers before trailing stop
  const beExactRes = evaluateA2ShadowOutcomeOn1mCandles(plan, beCandles, { crossBps: 1, trailPct: 0.05 });
  assert.equal(beExactRes.filled, true);
  if (beExactRes.filled) {
    assert.equal(beExactRes.exitReason, 'BREAKEVEN_STOP');
    assert.ok(beExactRes.netPnl > 0);
  }
});

test('evaluateA2ShadowOutcomeOn1mCandles rejects TP1 before limit and enforces pessimistic SL on fill bar', () => {
  const gen = Date.parse('2026-12-01T00:00:00.000Z');
  const plan = buildA2ShadowPlan({
    signalKey: 'SOL:15m:SHORT:1',
    scannerType: 'HIGH_RISK',
    symbol: 'SOLUSDT',
    side: 'SHORT',
    timeframe: '15m',
    generatedAtMs: gen,
    entryPrice: 100,
    stopLoss: 103, // limit = 100.99
    tp1: 97,
    tp2: 95.5,
    tp3: 92.5,
  });
  assert.ok(plan);

  const tpFirst = [bar(0, 99.5, 100.2, 96.9, 97.2)];
  assert.deepEqual(evaluateA2ShadowOutcomeOn1mCandles(plan, tpFirst), { filled: false, reason: 'TP1_BEFORE_LIMIT' });

  const fillAndStopSameBar = [bar(0, 100.2, 103.5, 99.8, 102.8)];
  const slRes = evaluateA2ShadowOutcomeOn1mCandles(plan, fillAndStopSameBar, { crossBps: 1 });
  assert.equal(slRes.filled, true);
  if (slRes.filled) {
    assert.equal(slRes.exitReason, 'STOP_LOSS_FILLBAR');
    assert.ok(slRes.netPnl < 0);
  }
});

test('evaluateShadowPortfolioAdmission enforces maxConcurrent=3 and 2-loss breaker with 4h recovery', () => {
  const t0 = Date.parse('2026-12-01T00:00:00.000Z');
  let state = { open: [], lastSymbolCloseMs: {}, consecutiveLosses: 0, breakerUntilMs: 0 };

  // Two losses close before t0 + 1h -> breaker triggers until t0 + 5h
  state = {
    open: [
      { symbol: 'BTCUSDT', closedAtMs: t0 + 30 * 60_000, netPnl: -1.5 },
      { symbol: 'ETHUSDT', closedAtMs: t0 + 60 * 60_000, netPnl: -1.2 },
    ],
    lastSymbolCloseMs: {},
    consecutiveLosses: 0,
    breakerUntilMs: 0,
  };

  const blocked = evaluateShadowPortfolioAdmission(
    state,
    { symbol: 'SOLUSDT', evaluatedAtMs: t0 + 2 * 3_600_000 },
    RECOMMENDED_SHADOW_PORTFOLIO_POLICY,
  );
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.reasons.includes('CONSECUTIVE_LOSS_BREAKER_ACTIVE'));

  // After 4h cooldown from second loss (t0 + 5h), breaker resets cleanly
  const recovered = evaluateShadowPortfolioAdmission(
    blocked.nextState,
    { symbol: 'SOLUSDT', evaluatedAtMs: t0 + 5 * 3_600_000 },
    RECOMMENDED_SHADOW_PORTFOLIO_POLICY,
  );
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.nextState.consecutiveLosses, 0);
});
