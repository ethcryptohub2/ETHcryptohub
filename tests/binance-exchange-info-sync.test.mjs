import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyExchangeInfoBody,
  classifyExchangeInfoFailure,
  fetchBinanceUsdtPerpetuals,
  formatExchangeInfoHttpFailure,
  getBinanceCatalogCacheStatus,
  clearBinanceCatalogCache,
} from '../smartexit/apps/api/src/services/binance-futures-markets.ts';
import { binanceRateLimiter, fetchBinanceRest } from '../lib/binance-rate-limit.ts';

test('exchangeInfo retries a provider failure and keeps the original error', async () => {
  let calls = 0;
  const request = async () => {
    calls += 1;
    const error = new Error('Binance request timed out.');
    error.name = 'TimeoutError';
    throw error;
  };
  await assert.rejects(
    () => fetchBinanceUsdtPerpetuals(request),
    (error) => {
      assert.equal(error.name, 'BinanceMarketDataError');
      assert.match(error.message, /TimeoutError: Binance request timed out/);
      return true;
    },
  );
  assert.equal(calls, 3);
});

test('concurrent exchangeInfo refresh requests are deduplicated via single-flight', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const request = async () => {
    calls += 1;
    await gate;
    return Response.json({
      symbols: [
        { symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', baseAsset: 'BTC', quoteAsset: 'USDT' },
      ],
    });
  };
  const first = fetchBinanceUsdtPerpetuals(request);
  const second = fetchBinanceUsdtPerpetuals(request);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
});

test('HTTP 403 trips access-block cooldown distinctly from 418 and 429 and catalog cache tracks staleness', async () => {
  binanceRateLimiter.reset();
  clearBinanceCatalogCache();
  assert.equal(getBinanceCatalogCacheStatus().isStale, true);

  let calls = 0;
  const res = await fetchBinanceRest(
    async () => {
      calls += 1;
      return new Response('<html>blocked</html>', { status: 403 });
    },
    'https://fapi.binance.com/fapi/v1/exchangeInfo',
    { weight: 1, tripOnAccessBlock: true, now: 1_000_000 },
  );
  assert.equal(res.status, 403);
  assert.equal(calls, 1);
  const status = binanceRateLimiter.getStatus(1_000_000);
  assert.equal(status.state, 'OPEN');
  assert.equal(status.statusCode, 403);
  assert.ok(status.cooldownUntil >= 1_000_000 + 120_000);
  binanceRateLimiter.reset();
});

test('durable catalog freshness reads Neon scanner_sync_state across isolates and flags stale catalog', async () => {
  const { getDurableCatalogFreshness } = await import('../lib/scanner-coins.ts');
  const now = Date.UTC(2026, 11, 15, 21, 0, 0);
  const fresh = await getDurableCatalogFreshness(15 * 60_000, now, async () => ({
    rows: [{
      last_success_at: new Date(now - 5 * 60_000).toISOString(),
      last_attempt_at: new Date(now - 5 * 60_000).toISOString(),
      exchange_status: 'OK',
    }],
  }));
  assert.equal(fresh.isStale, false);
  assert.equal(fresh.ageMs, 5 * 60_000);
  assert.equal(fresh.exchangeStatus, 'OK');

  const stale = await getDurableCatalogFreshness(15 * 60_000, now, async () => ({
    rows: [{
      last_success_at: new Date(now - 60 * 60_000).toISOString(),
      last_attempt_at: new Date(now - 2 * 60_000).toISOString(),
      exchange_status: 'ERROR',
    }],
  }));
  assert.equal(stale.isStale, true);
  assert.equal(stale.exchangeStatus, 'ERROR');
});

test('exchangeInfo stops immediately on a Binance cooldown', async () => {
  let calls = 0;
  const request = async () => {
    calls += 1;
    const error = new Error('Binance request budget is cooling down.');
    error.name = 'BinanceCooldownError';
    throw error;
  };
  await assert.rejects(
    () => fetchBinanceUsdtPerpetuals(request),
    /cooling down/,
  );
  assert.equal(calls, 1);
});

test('exchangeInfo classifies an HTTP block without inventing symbols', async () => {
  let calls = 0;
  const request = async () => {
    calls += 1;
    return new Response('<html>restricted</html>', { status: 451 });
  };
  await assert.rejects(
    () => fetchBinanceUsdtPerpetuals(request),
    /HTTP 451/,
  );
  assert.equal(calls, 1);
  assert.match(classifyExchangeInfoFailure(new Error('socket hang up')), /socket hang up/);
});

test('exchangeInfo does not retry an HTTP 403 block or invent symbols', async () => {
  let calls = 0;
  const request = async () => {
    calls += 1;
    return new Response('<html>Attention Required Cloudflare error 1020</html>', {
      status: 403,
      headers: { server: 'cloudflare', 'cf-ray': 'abc123-BOM' },
    });
  };
  await assert.rejects(
    () => fetchBinanceUsdtPerpetuals(request),
    /HTTP 403 \(access_restricted, edge_block, server=cloudflare, cf-ray=abc123-BOM\)/,
  );
  assert.equal(calls, 1);
  assert.equal(classifyExchangeInfoBody('{"code":0,"msg":"Service unavailable from a restricted location."}'), 'restricted_location');
  const formatted = formatExchangeInfoHttpFailure({
    status: 403,
    server: 'nginx',
    cfRay: null,
    body: '{"code":0,"msg":"Service unavailable from a restricted location."}',
  });
  assert.match(formatted, /restricted_location/);
  assert.match(formatted, /left unchanged/);
  assert.doesNotMatch(formatted, /https?:\/\//);
});

test('exchangeInfo retries only a retryable HTTP failure', async () => {
  let calls = 0;
  const request = async () => {
    calls += 1;
    return new Response('upstream timeout', { status: 503, headers: { server: 'nginx' } });
  };
  await assert.rejects(
    () => fetchBinanceUsdtPerpetuals(request),
    /HTTP 503 \(retryable/,
  );
  assert.equal(calls, 3);
});

test('concurrent exchangeInfo refresh requests are deduplicated via single-flight', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const request = async () => {
    calls += 1;
    await gate;
    return Response.json({
      symbols: [
        { symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', baseAsset: 'BTC', quoteAsset: 'USDT' },
      ],
    });
  };
  const first = fetchBinanceUsdtPerpetuals(request);
  const second = fetchBinanceUsdtPerpetuals(request);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
});

test('HTTP 403 trips access-block cooldown distinctly from 418 and 429 and catalog cache tracks staleness', async () => {
  binanceRateLimiter.reset();
  clearBinanceCatalogCache();
  assert.equal(getBinanceCatalogCacheStatus().isStale, true);

  let calls = 0;
  const res = await fetchBinanceRest(
    async () => {
      calls += 1;
      return new Response('<html>blocked</html>', { status: 403 });
    },
    'https://fapi.binance.com/fapi/v1/exchangeInfo',
    { weight: 1, tripOnAccessBlock: true, now: 1_000_000 },
  );
  assert.equal(res.status, 403);
  assert.equal(calls, 1);
  const status = binanceRateLimiter.getStatus(1_000_000);
  assert.equal(status.state, 'OPEN');
  assert.equal(status.statusCode, 403);
  assert.ok(status.cooldownUntil >= 1_000_000 + 120_000);
  binanceRateLimiter.reset();
});

test('durable catalog freshness reads Neon scanner_sync_state across isolates and flags stale catalog', async () => {
  const { getDurableCatalogFreshness } = await import('../lib/scanner-coins.ts');
  const now = Date.UTC(2026, 11, 15, 21, 0, 0);
  const fresh = await getDurableCatalogFreshness(15 * 60_000, now, async () => ({
    rows: [{
      last_success_at: new Date(now - 5 * 60_000).toISOString(),
      last_attempt_at: new Date(now - 5 * 60_000).toISOString(),
      exchange_status: 'OK',
    }],
  }));
  assert.equal(fresh.isStale, false);
  assert.equal(fresh.ageMs, 5 * 60_000);
  assert.equal(fresh.exchangeStatus, 'OK');

  const stale = await getDurableCatalogFreshness(15 * 60_000, now, async () => ({
    rows: [{
      last_success_at: new Date(now - 60 * 60_000).toISOString(),
      last_attempt_at: new Date(now - 2 * 60_000).toISOString(),
      exchange_status: 'ERROR',
    }],
  }));
  assert.equal(stale.isStale, true);
  assert.equal(stale.exchangeStatus, 'ERROR');
});
