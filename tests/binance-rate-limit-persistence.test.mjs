import test from 'node:test';
import assert from 'node:assert/strict';
import { binanceRateLimiter, fetchBinanceRest } from '../lib/binance-rate-limit.ts';

test('BinanceRateLimitCoordinator persists and hydrates active 418 cooldown across simulated restarts', async () => {
  binanceRateLimiter.reset();
  let persistedRecord = null;
  const now = Date.now();

  binanceRateLimiter.registerPersistence({
    load: async () => persistedRecord,
    save: async (status) => {
      persistedRecord = status;
    },
  });

  binanceRateLimiter.trip(418, '300', 'IP banned until 1795932271334', now);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(persistedRecord);
  assert.equal(persistedRecord.state, 'OPEN');
  assert.equal(persistedRecord.statusCode, 418);

  // Simulate process restart by resetting in-memory state and creating a fresh hydration check
  const saved = { ...persistedRecord };
  binanceRateLimiter.reset();
  assert.equal(binanceRateLimiter.getStatus(now).state, 'CLOSED');

  // Re-register persistence and hydrate
  binanceRateLimiter.registerPersistence({
    load: async () => saved,
    save: async (status) => {
      persistedRecord = status;
    },
  });
  const hydrated = await binanceRateLimiter.hydrate(now + 1000);
  assert.equal(hydrated.state, 'OPEN');
  assert.equal(hydrated.statusCode, 418);
  assert.equal(hydrated.cooldownUntil, saved.cooldownUntil);

  persistedRecord = null;
  binanceRateLimiter.reset();
});

test('expired persisted cooldown recovers automatically without a circuit reset', async () => {
  binanceRateLimiter.reset();
  const now = Date.now();
  let fetchCalls = 0;
  const expiredRecord = {
    state: 'OPEN',
    statusCode: 418,
    cooldownUntil: now - 1,
    consecutiveTrips: 1,
  };
  binanceRateLimiter.registerPersistence({
    load: async () => expiredRecord,
    save: async () => {},
  });

  const recovered = await binanceRateLimiter.hydrate(now);
  assert.equal(recovered.state, 'CLOSED');

  const response = await fetchBinanceRest(
    async () => {
      fetchCalls += 1;
      return new Response('[]', { status: 200 });
    },
    'https://fapi.binance.com/fapi/v1/exchangeInfo',
    { weight: 1, now: now + 1 },
  );
  assert.equal(response.status, 200);
  assert.equal(fetchCalls, 1);
  binanceRateLimiter.reset();
});

test('failed cooldown hydration retries and blocks REST requests until state is verified', async () => {
  binanceRateLimiter.reset();
  const cooldownUntil = Date.now() + 60_000;
  let loads = 0;
  let fetchCalls = 0;
  const activeRecord = {
    state: 'OPEN',
    statusCode: 418,
    cooldownUntil,
    consecutiveTrips: 1,
  };

  binanceRateLimiter.registerPersistence({
    load: async () => {
      loads += 1;
      if (loads === 1) throw new Error('test persistence read failure');
      return activeRecord;
    },
    save: async () => {},
  });

  await assert.rejects(
    () => fetchBinanceRest(async () => {
      fetchCalls += 1;
      return new Response('[]', { status: 200 });
    }, 'https://fapi.binance.com/fapi/v1/klines', { weight: 2 }),
    /test persistence read failure/,
  );
  assert.equal(fetchCalls, 0);

  await assert.rejects(
    () => fetchBinanceRest(async () => {
      fetchCalls += 1;
      return new Response('[]', { status: 200 });
    }, 'https://fapi.binance.com/fapi/v1/klines', { weight: 2 }),
    (err) => err instanceof Error && err.name === 'BinanceCooldownError' && err.statusCode === 418,
  );
  assert.equal(loads, 2);
  assert.equal(fetchCalls, 0);
  binanceRateLimiter.reset();
});

test('persisted open circuit with unknown expiry remains fail-closed', async () => {
  binanceRateLimiter.reset();
  let fetchCalls = 0;
  binanceRateLimiter.registerPersistence({
    load: async () => ({ state: 'OPEN', statusCode: 418, cooldownUntil: null }),
    save: async () => {},
  });

  await assert.rejects(
    () => fetchBinanceRest(async () => {
      fetchCalls += 1;
      return new Response('[]', { status: 200 });
    }, 'https://fapi.binance.com/fapi/v1/klines', { weight: 2 }),
    (err) => err instanceof Error && err.name === 'BinanceCooldownError' &&
      /expiry could not be verified/.test(err.message),
  );
  assert.equal(fetchCalls, 0);
  binanceRateLimiter.reset();
});
