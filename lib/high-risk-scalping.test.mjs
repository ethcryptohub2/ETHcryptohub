import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeHighRiskScalpingSetup, defaultHighRiskScalpingSettings } from './high-risk-scalping.ts';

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
