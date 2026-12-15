import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeHighRiskScalpingSetup } from '../lib/high-risk-scalping';

const baseSettings = {
  enabled: true,
  enabledTimeframes: ['5m', '15m'],
  minimumSetupScore: 70,
  minimumQuoteVolume: 5_000_000,
  minimumRelativeVolume: 1.2,
  validityMinutes: 45,
};

function buildTrendingCandles({ direction, now }) {
  const intervalMs = 15 * 60_000;
  const count = 80;
  const start = now - (count + 1) * intervalMs;
  const candles = [];
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    const openTime = start + i * intervalMs;
    const closeTime = openTime + intervalMs - 1;
    const isLast = i === count - 1;
    const dir = direction === 'LONG' ? 1 : -1;
    const delta = isLast ? dir * 1.1 : (i % 2 === 0 ? -dir * 0.25 : dir * 0.35);
    const open = price;
    const close = Math.max(10, price + delta);
    price = close;
    const high = Math.max(open, close) + 0.35;
    const low = Math.min(open, close) - 0.35;
    candles.push({
      openTime,
      closeTime,
      open,
      high,
      low,
      close,
      volume: isLast ? 5000 : 1000,
    });
  }
  return candles;
}

test('analyzeHighRiskScalpingSetup generates LONG and SHORT setups and fails closed on stale or unavailable BTC regime', () => {
  const now = Date.UTC(2026, 11, 15, 19, 0, 0);

  const longCandles = buildTrendingCandles({ direction: 'LONG', now });
  const longPrice = longCandles.at(-1).close;
  const longSetup = analyzeHighRiskScalpingSetup({
    symbol: 'BTCUSDT',
    timeframe: '15m',
    candles: longCandles,
    price: longPrice,
    quoteVolume24h: 100_000_000,
    btcDirection: 'BULLISH',
    settings: baseSettings,
    now,
  });
  assert.ok(longSetup, 'Expected a LONG High-Risk setup');
  assert.equal(longSetup.side, 'LONG');
  assert.ok(longSetup.stop < longSetup.entryPrice);
  assert.ok(longSetup.tp1 > longSetup.entryPrice);
  assert.ok(longSetup.tp3 > longSetup.tp2 && longSetup.tp2 > longSetup.tp1);

  const shortCandles = buildTrendingCandles({ direction: 'SHORT', now });
  const shortPrice = shortCandles.at(-1).close;
  const shortSetup = analyzeHighRiskScalpingSetup({
    symbol: 'ETHUSDT',
    timeframe: '15m',
    candles: shortCandles,
    price: shortPrice,
    quoteVolume24h: 80_000_000,
    btcDirection: 'BEARISH',
    settings: baseSettings,
    now,
  });
  assert.ok(shortSetup, 'Expected a SHORT High-Risk setup');
  assert.equal(shortSetup.side, 'SHORT');
  assert.ok(shortSetup.stop > shortSetup.entryPrice);
  assert.ok(shortSetup.tp1 < shortSetup.entryPrice);
  assert.ok(shortSetup.tp3 < shortSetup.tp2 && shortSetup.tp2 < shortSetup.tp1);

  const unavailableBtc = analyzeHighRiskScalpingSetup({
    symbol: 'BTCUSDT',
    timeframe: '15m',
    candles: longCandles,
    price: longPrice,
    quoteVolume24h: 100_000_000,
    btcDirection: 'UNAVAILABLE',
    settings: baseSettings,
    now,
  });
  assert.equal(unavailableBtc, null);

  const staleSetup = analyzeHighRiskScalpingSetup({
    symbol: 'BTCUSDT',
    timeframe: '15m',
    candles: longCandles,
    price: longPrice,
    quoteVolume24h: 100_000_000,
    btcDirection: 'BULLISH',
    settings: baseSettings,
    now: now + 60 * 60_000,
  });
  assert.equal(staleSetup, null);
});
