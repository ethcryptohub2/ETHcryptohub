import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SIGNAL_QUALITY_POLICY,
  evaluateSignalQuality,
} from '../lib/signal-quality-supervisor';

function makeValidInput(overrides = {}) {
  const now = Date.now();
  return {
    symbol: 'BTCUSDT',
    scannerType: 'STANDARD',
    timeframe: '15m',
    side: 'LONG',
    entryPrice: 100,
    stopLoss: 98,
    tp1: 102,
    tp2: 104,
    tp3: 106,
    atr: 1.5,
    quoteVolume24h: 600_000_000,
    relativeVolume: 1.8,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    rsi: 60,
    macdLine: 0.8,
    macdSignal: 0.3,
    macdHistogram: 0.5,
    adx: 26,
    vwap: 99,
    ema9: 99.5,
    ema20: 99.0,
    ema50: 98.0,
    ema200: 96.0,
    support: 97,
    resistance: 105,
    btcRegime: 'BULLISH',
    structureAligned: true,
    setupScore: 95,
    generatedAtMs: now - 30_000,
    evaluatedAtMs: now,
    duplicate: false,
    approvedToday: 0,
    consecutiveLosses: 0,
    lastLossAtMs: null,
    recoveryProbeActive: false,
    ...overrides,
  };
}

test('Signal quality computes independent TP1/TP2/TP3 RR for LONG and SHORT and discriminates scores', () => {
  const strongLong = evaluateSignalQuality(makeValidInput({ setupScore: 100, tp3: 107 }), DEFAULT_SIGNAL_QUALITY_POLICY);
  assert.equal(strongLong.approved, true);
  assert.equal(strongLong.evaluatedTarget, 'TP3');
  assert.ok(strongLong.tp1RiskReward !== null && strongLong.tp1RiskReward < 1.1);
  assert.ok(strongLong.tp2RiskReward !== null && strongLong.tp2RiskReward > 1.7 && strongLong.tp2RiskReward < 2.1);
  assert.ok(strongLong.tp3RiskReward !== null && strongLong.tp3RiskReward >= 3.0);
  assert.equal(strongLong.score, 100);

  const moderateShort = evaluateSignalQuality(
    makeValidInput({
      side: 'SHORT',
      entryPrice: 100,
      stopLoss: 102,
      tp1: 98,
      tp2: 96,
      tp3: 95.4,
      supertrend: 'BEARISH',
      emaDirection: 'BEARISH',
      rsi: 40,
      macdLine: -0.8,
      macdSignal: -0.3,
      macdHistogram: -0.5,
      vwap: 101,
      ema9: 100.5,
      ema20: 101.0,
      ema50: 102.0,
      ema200: 104.0,
      support: 95,
      resistance: 103,
      btcRegime: 'BEARISH',
      setupScore: 80,
    }),
    DEFAULT_SIGNAL_QUALITY_POLICY,
  );
  assert.equal(moderateShort.approved, true);
  assert.ok(moderateShort.score >= 90 && moderateShort.score < 100, `Expected <100 discrimination, got ${moderateShort.score}`);
});

test('Missing BTC regime or invalid TP1 ordering fails closed', () => {
  const unknownBtc = evaluateSignalQuality(makeValidInput({ btcRegime: 'UNAVAILABLE' }), DEFAULT_SIGNAL_QUALITY_POLICY);
  assert.equal(unknownBtc.approved, false);
  assert.equal(unknownBtc.status, 'WAIT');
  assert.ok(unknownBtc.reasons.includes('EVIDENCE_INCOMPLETE'));

  const badTp1 = evaluateSignalQuality(makeValidInput({ tp1: 99 }), DEFAULT_SIGNAL_QUALITY_POLICY);
  assert.equal(badTp1.approved, false);
  assert.equal(badTp1.status, 'REJECT');
  assert.ok(badTp1.reasons.includes('NET_RISK_REWARD_BELOW_MINIMUM'));
});
