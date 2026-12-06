import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchExchangeRestClosedUsdmKlines,
  HISTORICAL_DATA_LICENSING_POLICY,
} from './historical-market-data.ts';
import {
  parseHistoricalKlines,
  reconstructHistoricalMarketEvidence,
} from './historical-market-evidence.ts';

const intervalMs = 15 * 60_000;

function candles(count, startTime, basePrice = 100) {
  return Array.from({ length: count }, (_, index) => {
    const close = basePrice + index * 0.03 + Math.sin(index / 5) * 1.5;
    const openTime = startTime + index * intervalMs;
    return {
      openTime,
      open: close - 0.1,
      high: close + 0.8,
      low: close - 0.8,
      close,
      volume: 100 + (index % 17),
      quoteVolume: (100 + (index % 17)) * close,
      closeTime: openTime + intervalMs - 1,
    };
  });
}

function reconstruct(overrides = {}) {
  const symbolCandles = candles(430, 1_800_000_000_000);
  const btcCandles = candles(430, 1_800_000_000_000, 60_000);
  const signalCandle = symbolCandles[419];
  return reconstructHistoricalMarketEvidence({
    scannerType: 'STANDARD',
    timeframe: '15m',
    side: 'LONG',
    signalTimeMs: signalCandle.closeTime,
    entryPrice: signalCandle.close,
    symbolCandles,
    btcCandles,
    ...overrides,
  });
}

test('parses only valid, closed USD-M candle rows', () => {
  const openTime = 1_800_000_000_000;
  const validRow = [openTime, '100', '102', '99', '101', '10', openTime + intervalMs - 1, '1010'];
  assert.equal(parseHistoricalKlines([validRow], '15m')?.length, 1);
  assert.equal(parseHistoricalKlines([[...validRow.slice(0, 6), openTime + intervalMs, ...validRow.slice(7)]], '15m'), null);
});

test('reconstructs complete evidence without using candles after the signal', () => {
  const result = reconstruct();
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.source, 'BINANCE_USDM_CLOSED_KLINES');
  assert.equal(result.indicatorSnapshot.observedAt, new Date(1_800_000_000_000 + 419 * intervalMs + intervalMs - 1).toISOString());
  assert.equal(result.indicatorSnapshot.context.source, 'BINANCE_USDM_CLOSED_KLINES');
  assert.equal(typeof result.indicatorSnapshot.context.rsi, 'number');
  assert.equal(typeof result.indicatorSnapshot.context.macdHistogram, 'number');
  assert.equal(typeof result.indicatorSnapshot.context.adx, 'number');
  assert.equal(typeof result.volumeSnapshot.quoteVolume24h, 'number');

  const alteredFuture = candles(430, 1_800_000_000_000);
  for (const candle of alteredFuture.slice(420)) {
    candle.close = 1_000_000;
    candle.high = 1_000_001;
    candle.low = 999_999;
  }
  const withFutureNoise = reconstruct({ symbolCandles: alteredFuture });
  assert.deepEqual(withFutureNoise, result);
});

test('fails closed on candle gaps and stale evidence', () => {
  const gapped = candles(430, 1_800_000_000_000);
  gapped.splice(250, 1);
  assert.deepEqual(reconstruct({ symbolCandles: gapped }).reason, 'CANDLE_GAP');

  const symbolCandles = candles(430, 1_800_000_000_000);
  const btcCandles = candles(430, 1_800_000_000_000, 60_000);
  assert.deepEqual(reconstruct({
    signalTimeMs: symbolCandles[419].closeTime + 1,
    symbolCandles,
    btcCandles,
  }).reason, 'INSUFFICIENT_CANDLES');
  assert.deepEqual(reconstruct({
    signalTimeMs: symbolCandles[419].closeTime + intervalMs * 2,
    symbolCandles: symbolCandles.slice(0, 420),
    btcCandles: btcCandles.slice(0, 420),
  }).reason, 'INSUFFICIENT_CANDLES');
});

test('uses the High-Risk scanner indicator window and breakout direction', () => {
  const symbolCandles = candles(430, 1_800_000_000_000);
  const btcCandles = candles(430, 1_800_000_000_000, 60_000);
  const signalCandle = symbolCandles[419];
  const result = reconstructHistoricalMarketEvidence({
    scannerType: 'HIGH_RISK',
    timeframe: '15m',
    side: 'LONG',
    signalTimeMs: signalCandle.closeTime,
    entryPrice: signalCandle.close,
    symbolCandles,
    btcCandles,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.marketStructureSnapshot.source, 'BINANCE_USDM_CLOSED_KLINES');
    assert.equal(typeof result.marketStructureSnapshot.structureAligned, 'boolean');
    assert.equal(result.indicatorSnapshot.ema.ema200, null);
  }
});

test('licensing policy marks Binance Vision non-commercial and exchange REST fetches only closed candles', async () => {
  assert.equal(HISTORICAL_DATA_LICENSING_POLICY.binanceVision.license, 'CC BY-NC-SA 4.0');
  assert.equal(HISTORICAL_DATA_LICENSING_POLICY.binanceVision.commercialUsePermitted, false);
  assert.equal(HISTORICAL_DATA_LICENSING_POLICY.exchangeRestAndWebsocket.commercialUsePermitted, true);

  const t0 = 1_800_000_000_000;
  const closedRow = [t0, '100', '102', '99', '101', '10', t0 + intervalMs - 1, '1010'];
  const openRow = [t0 + intervalMs, '101', '103', '100', '102', '5', t0 + 2 * intervalMs - 1, '510'];
  const requestedUrls = [];
  const rows = await fetchExchangeRestClosedUsdmKlines(
    {
      symbol: 'BTCUSDT',
      timeframe: '15m',
      earliestSignalMs: t0 + intervalMs - 1,
      latestSignalMs: t0 + intervalMs - 1,
      lookbackBars: 1,
      nowMs: t0 + intervalMs + 5_000,
    },
    async (url) => {
      requestedUrls.push(String(url));
      return new Response(JSON.stringify([closedRow, openRow]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  );
  assert.equal(requestedUrls.length, 1);
  assert.ok(requestedUrls[0].startsWith('https://fapi.binance.com/fapi/v1/klines?'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].openTime, t0);
});
