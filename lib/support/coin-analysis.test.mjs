import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractRequestedSymbol,
  hasFreshCoinMarketPrice,
  isCoinAnalysisRequest,
  isFreshCoinMarketObservation,
  latestFreshCoinMarketCandle,
} from './coin-analysis.ts';

const known = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT']);

test('extracts pair, slash pair, and aliases', () => {
  assert.equal(extractRequestedSymbol('Analyze BTCUSDT please', known), 'BTCUSDT');
  assert.equal(extractRequestedSymbol('ETH/USDT trend?', known), 'ETHUSDT');
  assert.equal(extractRequestedSymbol('solana ka price kya hai', known), 'SOLUSDT');
  assert.equal(extractRequestedSymbol('How do I open the scanner page?', known), null);
});

test('coin analysis vs general support', () => {
  assert.equal(isCoinAnalysisRequest('Analyze BTCUSDT', 'BTCUSDT'), true);
  assert.equal(isCoinAnalysisRequest('BTCUSDT', 'BTCUSDT'), true);
  assert.equal(isCoinAnalysisRequest('How do I reset my password?', null), false);
  assert.equal(isCoinAnalysisRequest('Mera scanner status check karna hai bhai', null), false);
});

test('scanner price evidence is usable only with a fresh, ordered candle and saved snapshot', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  const candleCloseAt = new Date(now - 15 * 60_000).toISOString();
  const snapshotSavedAt = new Date(now - 60_000).toISOString();
  assert.equal(hasFreshCoinMarketPrice({
    timeframe: '15m',
    price: 100,
    candleCloseAt,
    snapshotSavedAt,
  }, now), true);

  for (const input of [
    { timeframe: '15m', price: 100, candleCloseAt: new Date(now - 16 * 60_000 - 1).toISOString(), snapshotSavedAt },
    { timeframe: '15m', price: 100, candleCloseAt: new Date(now + 1).toISOString(), snapshotSavedAt },
    { timeframe: '15m', price: 100, candleCloseAt: null, snapshotSavedAt },
    { timeframe: '15m', price: 100, candleCloseAt, snapshotSavedAt: new Date(now - 20 * 60_000).toISOString() },
    { timeframe: '15m', price: 0, candleCloseAt, snapshotSavedAt },
  ]) {
    assert.equal(hasFreshCoinMarketPrice(input, now), false);
  }
});

test('on-demand 15m data rejects stale or future candle closes', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  assert.equal(isFreshCoinMarketObservation('15m', now - 16 * 60_000, now), true);
  assert.equal(isFreshCoinMarketObservation('15m', now - 16 * 60_000 - 1, now), false);
  assert.equal(isFreshCoinMarketObservation('15m', now + 1, now), false);
  assert.equal(isFreshCoinMarketObservation('1d', now, now), false);
});

test('selects only the latest valid, fresh closed candle', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  const candles = [
    { closeTime: now - 60_000, close: 10 },
    { closeTime: now - 30_000, close: 0 },
    { closeTime: now + 1, close: 12 },
    { closeTime: now - 17 * 60_000, close: 8 },
  ];

  assert.equal(latestFreshCoinMarketCandle(candles, '15m', now), candles[0]);
});
