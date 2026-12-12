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
  assert.equal(recovered.state, 'HALF_OPEN');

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
  assert.equal(binanceRateLimiter.getStatus().state, 'CLOSED');
  binanceRateLimiter.reset();
});

test('only one request may probe an expired persisted cooldown at a time', async () => {
  binanceRateLimiter.reset();
  const now = Date.now();
  let probeClaimed = false;
  let savedProbeToken = null;
  binanceRateLimiter.registerPersistence({
    load: async () => ({
      state: 'OPEN',
      statusCode: 418,
      cooldownUntil: now - 1,
      consecutiveTrips: 1,
    }),
    save: async (_status, expectedProbeToken) => {
      savedProbeToken = expectedProbeToken ?? null;
    },
    claimHalfOpenProbe: async () => {
      if (probeClaimed) return null;
      probeClaimed = true;
      return 'probe-owner';
    },
  });

  let finishRequest;
  const first = fetchBinanceRest(
    () => new Promise((resolve) => {
      finishRequest = () => resolve(new Response('[]', { status: 200 }));
    }),
    'https://fapi.binance.com/fapi/v1/klines',
    { weight: 1, timeoutMs: 1_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));

  await assert.rejects(
    () => fetchBinanceRest(async () => new Response('[]', { status: 200 }), 'https://fapi.binance.com/fapi/v1/klines', { weight: 1 }),
    (err) => err instanceof Error && err.name === 'BinanceCooldownError',
  );

  finishRequest();
  assert.equal((await first).status, 200);
  assert.equal(binanceRateLimiter.getStatus().state, 'CLOSED');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(savedProbeToken, 'probe-owner');
  binanceRateLimiter.reset();
});

test('a timed-out cooldown recovery probe stays blocked and reopens the circuit', async () => {
  binanceRateLimiter.reset();
  const now = Date.now();
  binanceRateLimiter.registerPersistence({
    load: async () => ({
      state: 'OPEN',
      statusCode: 418,
      cooldownUntil: now - 1,
      consecutiveTrips: 1,
    }),
    save: async () => {},
    claimHalfOpenProbe: async () => 'timeout-probe',
  });

  const startedAt = Date.now();
  await assert.rejects(
    () => fetchBinanceRest(() => new Promise(() => {}), 'https://fapi.binance.com/fapi/v1/klines', {
      weight: 1,
      timeoutMs: 20,
    }),
    (err) => err instanceof Error && err.name === 'TimeoutError',
  );
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(binanceRateLimiter.getStatus().state, 'OPEN');
  assert.ok(binanceRateLimiter.getStatus().cooldownUntil > Date.now());
  binanceRateLimiter.reset();
});

test('late successful responses cannot clear a newer Binance ban', async () => {
  binanceRateLimiter.reset();
  binanceRateLimiter.registerPersistence({
    load: async () => ({ state: 'CLOSED' }),
    save: async () => {},
  });
  let finishRequest;
  const pending = fetchBinanceRest(
    () => new Promise((resolve) => {
      finishRequest = () => resolve(new Response('[]', { status: 200 }));
    }),
    'https://fapi.binance.com/fapi/v1/klines',
    { weight: 1, timeoutMs: 1_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  binanceRateLimiter.trip(418, '60', 'provider cooldown');
  finishRequest();

  await assert.rejects(pending, /Late Binance response discarded/);
  assert.equal(binanceRateLimiter.getStatus().state, 'OPEN');
  binanceRateLimiter.reset();
});

test('stale hydration cannot overwrite a cooldown tripped while reading persistence', async () => {
  binanceRateLimiter.reset();
  let resolveLoad;
  binanceRateLimiter.registerPersistence({
    load: () => new Promise((resolve) => {
      resolveLoad = resolve;
    }),
    save: async () => {},
  });

  const hydration = binanceRateLimiter.hydrate();
  binanceRateLimiter.trip(418, '60', 'provider cooldown');
  resolveLoad({ state: 'CLOSED' });

  assert.equal((await hydration).state, 'OPEN');
  assert.equal(binanceRateLimiter.getStatus().state, 'OPEN');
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
