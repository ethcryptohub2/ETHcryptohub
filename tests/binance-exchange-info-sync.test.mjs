import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyExchangeInfoBody,
  classifyExchangeInfoFailure,
  fetchBinanceUsdtPerpetuals,
  formatExchangeInfoHttpFailure,
} from '../smartexit/apps/api/src/services/binance-futures-markets.ts';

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
