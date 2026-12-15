import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyExchangeInfoFailure, fetchBinanceUsdtPerpetuals } from '../smartexit/apps/api/src/services/binance-futures-markets.ts';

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
    return new Response('forbidden', { status: 403 });
  };
  await assert.rejects(
    () => fetchBinanceUsdtPerpetuals(request),
    /HTTP 403.*left unchanged/,
  );
  assert.equal(calls, 1);
});
