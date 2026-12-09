import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchHubCandlesWithBackup } from './market-data-hub-client.ts';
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
