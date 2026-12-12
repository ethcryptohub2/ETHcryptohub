import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchHubCandlesWithBackup, resolveMarketDataHubConfig } from './market-data-hub-client.ts';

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
import { sharedCandleCache } from './candle-cache.ts';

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
          candles: [
            {
              symbol: 'ETHUSDT',
              timeframe: '15m',
              provider: 'BYBIT',
              openTime: now - 900_000,
              closeTime: now - 1,
              open: 3000,
              high: 3050,
              low: 2990,
              close: 3040,
              volume: 1200,
              isClosed: true,
              sourceTimestamp: now,
            },
          ],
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
  assert.equal(res.candles.length, 1);
  assert.equal(sharedCandleCache.assess('BINANCE', 'ETHUSDT', '15m', now, false, 1).candles.length, 1);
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
        candles: [{
          symbol: 'SOLUSDT',
          timeframe: '15m',
          openTime: now - 900_000,
          closeTime: now - 1,
          open: 10,
          high: 11,
          low: 9,
          close: 10.5,
          volume: 25,
          isClosed: true,
          sourceTimestamp: now,
        }],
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
  assert.equal(first?.candles.at(-1)?.close, 10.5);
});

test('alternative public provider fetches BTC directly from Bybit Linear', async () => {
  const { fetchAlternativePublicCandles } = await import('./market-data-hub-client.ts');
  sharedCandleCache.clear();
  const openTime = Math.floor(Date.now() / 900_000) * 900_000 - 900_000;
  const urls = [];
  const result = await fetchAlternativePublicCandles('BTCUSDT', '15m', 3, async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({
      result: { list: [[String(openTime), '100', '110', '90', '105', '12']] },
    }));
  }, 1000);

  assert.equal(result?.provider, 'BYBIT_PUBLIC');
  assert.equal(result?.candles.length, 1);
  assert.ok(result.candles.every((candle) => candle.closeTime < Date.now()));
  assert.match(urls[0], /symbol=BTCUSDT/);
  assert.match(urls[0], /interval=15/);
});

test('alternative public provider falls through to OKX when Bybit lacks the instrument', async () => {
  const { fetchAlternativePublicCandles } = await import('./market-data-hub-client.ts');
  sharedCandleCache.clear();
  const openTime = Math.floor(Date.now() / 900_000) * 900_000 - 900_000;
  const urls = [];
  const result = await fetchAlternativePublicCandles('BTCUSDT', '15m', 3, async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('api.bybit.com')) return new Response('not listed', { status: 404 });
    return new Response(JSON.stringify({
      data: [[String(openTime), '100', '110', '90', '105', '12', '0', '0', '1']],
    }));
  }, 1000);

  assert.equal(result?.provider, 'OKX_PUBLIC');
  assert.equal(result?.candles.length, 1);
  assert.match(urls[1], /instId=BTC-USDT-SWAP/);
});

test('Market Data Hub timeout bounds the primary and backup gateways together', async () => {
  sharedCandleCache.clear();
  const requests = [];
  const startedAt = Date.now();
  const config = {
    primaryBaseUrl: 'https://primary-timeout.example',
    backupBaseUrl: 'https://backup-timeout.example',
    apiKey: 'seh_test_key',
    async fetchImpl(input, { signal }) {
      requests.push(String(input));
      return new Promise((_, reject) => {
        if (signal.aborted) return reject(new Error('aborted'));
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  };

  const result = await fetchHubCandlesWithBackup('DOGEUSDT', '15m', 10, config, {
    forceRefresh: true,
    timeoutMs: 60,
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
  const result = await fetchAlternativePublicCandles('UNLISTEDUSDT', '15m', 10, async (input, { signal }) => {
    requests.push(String(input));
    return new Promise((_, reject) => {
      if (signal.aborted) return reject(new Error('aborted'));
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }, 60);

  assert.equal(result, null);
  assert.equal(requests.length, 3);
  assert.ok(Date.now() - startedAt < 500);
});
