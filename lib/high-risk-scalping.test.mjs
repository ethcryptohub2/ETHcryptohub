import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeHighRiskScalpingSetup, defaultHighRiskScalpingSettings } from './high-risk-scalping.ts';
import { evaluateSignalQuality } from './signal-quality-supervisor.ts';

test('high-risk scanner fails closed when BTC regime evidence is unavailable', () => {
  const setup = analyzeHighRiskScalpingSetup({
    symbol: 'ETHUSDT',
    timeframe: '5m',
    candles: [{
      openTime: 0,
      high: 101,
      low: 99,
      close: 100,
      volume: 10,
      closeTime: 1_000,
    }],
    price: 100,
    quoteVolume24h: 50_000_000,
    btcDirection: 'UNAVAILABLE',
    settings: defaultHighRiskScalpingSettings(),
    now: 2_000,
  });

  assert.equal(setup, null);
});

test('high-risk 3R TP3 achieves net R:R >= 2.0 at the 0.75% minimum stop floor', () => {
  const entry = 100;
  const risk = entry * 0.0075;
  const decision = evaluateSignalQuality({
    scannerType: 'HIGH_RISK',
    symbol: 'ETHUSDT',
    side: 'LONG',
    timeframe: '15m',
    generatedAtMs: 1_000,
    evaluatedAtMs: 2_000,
    entryPrice: entry,
    stopLoss: entry - risk,
    tp1: entry + risk,
    tp2: entry + risk * 1.5,
    tp3: entry + risk * 3,
    setupScore: 100,
    quoteVolume24h: 25_000_000,
    relativeVolume: 2.0,
    atr: risk / 1.5,
    supertrend: 'BULLISH',
    emaDirection: 'BULLISH',
    btcRegime: 'BULLISH',
    structureAligned: true,
    rsi: 64,
    macdLine: 0.4,
    macdSignal: 0.2,
    macdHistogram: 0.2,
    adx: 24,
    vwap: 99.5,
    ema9: 99.8,
    ema20: 99.2,
    duplicate: false,
    approvedToday: 0,
    consecutiveLosses: 0,
  });
  assert.equal(decision.approved, true);
  assert.ok((decision.riskReward ?? 0) >= 2.0);
});
