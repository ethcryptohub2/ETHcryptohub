import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchHubCandlesWithBackup, resolveMarketDataHubConfig } from './market-data-hub-client.ts';
import { sharedCandleCache } from './candle-cache.ts';

function closedCandleRows(timeframeMs, count, now = Date.now()) {
  const latestOpen = Math.floor(now / timeframeMs) * timeframeMs - timeframeMs;
  return Array.from({ length: count }, (_, index) => {
    const openTime = latestOpen - index * timeframeMs;
    return [String(openTime), '100', '110', '90', '105', '12', '1260', '1260'];
  }).reverse();
}

function hubCandles(symbol, timeframe, count, now = Date.now()) {
  const timeframeMs = timeframe === '15m' ? 900_000 : 60_000;
  return closedCandleRows(timeframeMs, count, now).map((row) => {
    const openTime = Number(row[0]);
    return {
      symbol,
      timeframe,
      provider: 'BYBIT',
      openTime,
      closeTime: openTime + timeframeMs - 1,
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      isClosed: true,
      sourceTimestamp: now,
    };
  });
}

test('resolves Market Data Hub from the shared AI Gateway configuration', () => {
  assert.deepEqual(
    resolveMarketDataHubConfig({
      AI_GATEWAY_URL: 'https://smartexit-ai-hub.vercel.app/',
      AI_GATEWAY_API_KEY: 'test-key',
    }),
    {
      primaryBaseUrl: 'https://smartexit-ai-hub.vercel.app',
      backupBaseUrl: undefined,
      apiKey: 'test-key',
    },
  );
});

test('fetchHubCandlesWithBackup fails over to backup gateway and populates sharedCandleCache', async () => {
  sharedCandleCache.clear();
  const now = Date.now();
  const mockFetch = async (input) => {
    const url = String(input);
    if (url.includes('primary.example')) {
      return new Response('unavailable', { status: 503 });
    }
    if (url.includes('backup.example')) {
      return new Response(
        JSON.stringify({
          ok: true,
          provider: 'BYBIT',
          fromCache: false,
          crossValidated: true,
          deviationPct: 0.05,
          candles: hubCandles('ETHUSDT', '15m', 100, now),
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const res = await fetchHubCandlesWithBackup('ETHUSDT', '15m', 100, {
    primaryBaseUrl: 'https://primary.example',
    backupBaseUrl: 'https://backup.example',
    apiKey: 'seh_test_key',
    fetchImpl: mockFetch,
  });

  assert.ok(res);
  assert.equal(res.source, 'HUB_BACKUP');
  assert.equal(res.provider, 'BYBIT');
  assert.equal(res.crossValidated, true);
  assert.equal(res.candles.length, 100);
  assert.equal(sharedCandleCache.assess('BYBIT_PUBLIC', 'ETHUSDT', '15m', now, false, 1).candles.length, 100);
  assert.equal(sharedCandleCache.assess('BINANCE', 'ETHUSDT', '15m', now, false, 1).candles.length, 0);
});

test('forceRefresh bypasses a stale-but-cache-valid series and concurrent reads share one request', async () => {
  sharedCandleCache.clear();
  const now = Date.now();
  const cached = Array.from({ length: 210 }, (_, index) => {
    const openTime = now - 35 * 60_000 - (209 - index) * 15 * 60_000;
    return { openTime, closeTime: openTime + 15 * 60_000 - 1, high: 11, low: 9, close: 10, volume: 5 };
  });
  sharedCandleCache.setHistory('BINANCE', 'SOLUSDT', '15m', cached, now - 120_000);
  assert.equal(sharedCandleCache.assess('BINANCE', 'SOLUSDT', '15m', now, false, 1).status, 'VALID_CACHED');

  let requests = 0;
  const config = {
    primaryBaseUrl: 'https://primary.example',
    apiKey: 'seh_test_key',
    async fetchImpl() {
      requests += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(JSON.stringify({
        ok: true,
        provider: 'BYBIT',
        candles: hubCandles('SOLUSDT', '15m', 50, now),
      }), { status: 200 });
    },
  };

  const cachedResult = await fetchHubCandlesWithBackup('SOLUSDT', '15m', 50, config);
  assert.equal(cachedResult?.source, 'LOCAL_CACHE');
  assert.equal(requests, 0);

  const [first, second] = await Promise.all([
    fetchHubCandlesWithBackup('SOLUSDT', '15m', 50, config, { forceRefresh: true }),
    fetchHubCandlesWithBackup('SOLUSDT', '15m', 50, config, { forceRefresh: true }),
  ]);

  assert.equal(requests, 1);
  assert.equal(first?.source, 'HUB_PRIMARY');
  assert.equal(second?.source, 'HUB_PRIMARY');
  assert.equal(first?.candles.at(-1)?.close, 105);
});

test('alternative public provider fetches BTC directly from Bybit Linear', async () => {
  const { fetchAlternativePublicCandles } = await import('./market-data-hub-client.ts');
  sharedCandleCache.clear();
  const urls = [];
  const result = await fetchAlternativePublicCandles('BTCUSDT', '15m', 3, async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('/instruments-info')) {
      return Response.json({
        retCode: 0,
        result: {
          list: [{ symbol: 'BTCUSDT', status: 'Trading', contractType: 'LinearPerpetual', baseCoin: 'BTC', quoteCoin: 'USDT' }],
          nextPageCursor: '',
        },
      });
    }
    return Response.json({ retCode: 0, result: { list: closedCandleRows(900_000, 4) } });
  }, 1000);

  assert.equal(result?.provider, 'BYBIT_PUBLIC');
  assert.equal(result?.candles.length, 3);
  assert.ok(result.candles.every((candle) => candle.closeTime < Date.now()));
  assert.match(urls[1], /symbol=BTCUSDT/);
  assert.match(urls[1], /interval=15/);
});

test('alternative public provider falls through to OKX when Bybit lacks the instrument', async () => {
  const { fetchAlternativePublicCandles } = await import('./market-data-hub-client.ts');
  sharedCandleCache.clear();
  const urls = [];
  const result = await fetchAlternativePublicCandles('BTCUSDT', '15m', 3, async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('instruments-info')) {
      return Response.json({ retCode: 0, result: { list: [], nextPageCursor: '' } });
    }
    if (url.includes('api.bybit.com')) {
      return Response.json({ retCode: 0, result: { list: [], nextPageCursor: '' } });
    }
    if (url.includes('/public/instruments')) {
      return Response.json({
        code: '0',
        data: [{ instId: 'BTC-USDT-SWAP', state: 'live', settleCcy: 'USDT', ctValCcy: 'BTC', ctVal: '0.01' }],
      });
    }
    return Response.json({
      code: '0',
      data: closedCandleRows(900_000, 4).map((row) => [row[0], row[1], row[2], row[3], row[4], '12', '12', '1260', '1']),
    });
  }, 1000);

  assert.equal(result?.provider, 'OKX_PUBLIC');
  assert.equal(result?.candles.length, 3);
  assert.match(urls[2], /instId=BTC-USDT-SWAP/);
});

test('alternative instrument discovery applies verified unit aliases without generic numeric guesses', async () => {
  const { resolveAlternativeInstrument } = await import('./market-data/alternative-instruments.ts');
  const request = async () => Response.json({
    retCode: 0,
    result: {
      list: [{
        symbol: '10000SATSUSDT',
        status: 'Trading',
        contractType: 'LinearPerpetual',
        baseCoin: '10000SATS',
        quoteCoin: 'USDT',
      }],
      nextPageCursor: '',
    },
  });

  const mapped = await resolveAlternativeInstrument('BYBIT_PUBLIC', '1000SATSUSDT', request);
  assert.equal(mapped?.providerSymbol, '10000SATSUSDT');
  assert.equal(mapped?.priceMultiplier, 0.1);
  assert.equal(await resolveAlternativeInstrument('BYBIT_PUBLIC', '123SATSUSDT', request), null);
});

test('Market Data Hub rejects open candles and never caches them as Binance data', async () => {
  sharedCandleCache.clear();
  const diagnostics = [];
  const result = await fetchHubCandlesWithBackup('BTCUSDT', '15m', 3, {
    primaryBaseUrl: 'https://primary.example',
    apiKey: 'seh_test_key',
    async fetchImpl() {
      const candles = hubCandles('BTCUSDT', '15m', 3);
      candles.at(-1).isClosed = false;
      return Response.json({ ok: true, provider: 'BYBIT', candles });
    },
  }, {
    forceRefresh: true,
    onProviderDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });

  assert.equal(result, null);
  assert.equal(sharedCandleCache.assess('BINANCE', 'BTCUSDT', '15m').candles.length, 0);
  assert.ok(diagnostics.some(({ outcome }) => outcome === 'invalid_response'));
});

test('Market Data Hub timeout bounds the primary and backup gateways together', async () => {
  sharedCandleCache.clear();
  const requests = [];
  const startedAt = Date.now();
  const config = {
    primaryBaseUrl: 'https://primary-timeout.example',
    backupBaseUrl: 'https://backup-timeout.example',
    apiKey: 'seh_test_key',
    async fetchImpl(input) {
      requests.push(String(input));
      return new Promise(() => {});
    },
  };

  const result = await fetchHubCandlesWithBackup('DOGEUSDT', '15m', 10, config, {
    forceRefresh: true,
    timeoutMs: 180,
  });

  assert.equal(result, null);
  assert.equal(requests.length, 2);
  assert.ok(Date.now() - startedAt < 500);
});

test('alternative public provider timeout bounds all sequential providers together', async () => {
  const { fetchAlternativePublicCandles } = await import('./market-data-hub-client.ts');
  sharedCandleCache.clear();
  const requests = [];
  const startedAt = Date.now();
  const result = await fetchAlternativePublicCandles('UNLISTEDUSDT', '15m', 10, async (input) => {
    requests.push(String(input));
    return new Promise(() => {});
  }, 60);

  assert.equal(result, null);
  assert.ok(requests.length >= 1 && requests.length <= 3);
  assert.ok(Date.now() - startedAt < 500);
});
