import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSmartExitIntelligence,
  expectedMovePct3h,
  unverifiedConfidencePct,
} from './smart-exit-intelligence.ts';

function candles(start, closePrices) {
  const interval = 15 * 60_000;
  return closePrices.map((close, index) => ({
    openTime: start + index * interval,
    closeTime: start + (index + 1) * interval - 1,
    high: close * 1.01,
    low: close * 0.99,
    close,
    volume: 100 + index,
  }));
}

test('expected 3h move uses closed candles only', () => {
  const start = Date.UTC(2026, 11, 9, 0, 0, 0);
  const series = candles(start, Array.from({ length: 16 }, (_, i) => 100 + i));
  const now = series.at(-1).closeTime + 1;
  const move = expectedMovePct3h(series, now);
  assert.ok(move !== null && move > 0);
});

test('intelligence is labeled SmartExit, not Binance AI Signals', () => {
  const start = Date.UTC(2026, 11, 9, 0, 0, 0);
  const snapshot = buildSmartExitIntelligence([
    {
      key: 'BINANCE:BTCUSDT:15m',
      lastUpdatedAt: start + 16 * 15 * 60_000,
      source: 'REST_HISTORY',
      candles: candles(start, Array.from({ length: 16 }, (_, i) => 100 + i)),
    },
  ], start + 16 * 15 * 60_000);
  assert.equal(snapshot.officialBinanceAiSignalsApi, false);
  assert.equal(snapshot.source, 'SMARTEXIT_AI_INTELLIGENCE');
  assert.equal(snapshot.rows[0]?.symbol, 'BTCUSDT');
  assert.match(snapshot.disclaimer, /not an official Binance/i);
  assert.ok(unverifiedConfidencePct({ expectedMovePct3h: 2, quoteVolumeProxy: 10, volumeRank01: 1 }) > 0);
});
