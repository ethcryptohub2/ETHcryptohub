import test from 'node:test';
import assert from 'node:assert/strict';
import { createAiGateway, ProviderFailure } from './ai/gateway.ts';

function provider(overrides = {}) {
  return {
    id: 'OPENAI',
    model: 'offline-fixture',
    enabled: true,
    priority: 1,
    timeoutMs: 100,
    cooldownMs: 1000,
    failuresBeforeOpen: 1,
    dailyRequestLimit: 10,
    dailyCostMicros: 100,
    monthlyCostMicros: 1000,
    requestCostMicros: 1,
    request: async () => 'OK',
    ...overrides,
  };
}

test('Batch7 disabled gateway makes zero provider calls', async () => {
  let calls = 0;
  const gateway = createAiGateway([
    provider({ request: async () => { calls++; return 'OK'; } }),
  ], { enabled: () => false });

  const result = await gateway.analyze('fixture', x => x);
  assert.equal(result.status, 'DISABLED');
  assert.equal(calls, 0);
});

test('Batch7 invalid clock fails closed', async () => {
  let calls = 0;
  const gateway = createAiGateway([
    provider({ request: async () => { calls++; return 'OK'; } }),
  ], { enabled: () => true, now: () => NaN });

  const result = await gateway.analyze('fixture', x => x);
  assert.equal(result.status, 'UNAVAILABLE');
  assert.equal(calls, 0);
});

test('Batch7 kill switch discards response after disable', async () => {
  let enabled = true;
  let validated = false;

  const gateway = createAiGateway([
    provider({
      request: async () => {
        enabled = false;
        return 'OK';
      },
    }),
  ], { enabled: () => enabled });

  const result = await gateway.analyze('fixture', x => {
    validated = true;
    return x;
  });

  assert.equal(result.status, 'DISABLED');
  assert.equal(validated, false);
});

test('Batch7 rate-limited provider fails over', async () => {
  const gateway = createAiGateway([
    provider({
      request: async () => {
        throw new ProviderFailure('RATE_LIMIT', 5000);
      },
    }),
    provider({
      id: 'GEMINI',
      priority: 2,
      request: async () => 'FALLBACK',
    }),
  ], { enabled: () => true });

  const result = await gateway.analyze('fixture', x => x);

  assert.equal(result.status, 'OK');
  assert.equal(result.provider, 'GEMINI');
  assert.equal(result.value, 'FALLBACK');
  assert.equal(result.attempts[0].failure, 'RATE_LIMIT');
});

test('Batch7 invalid response triggers validated fallback', async () => {
  const gateway = createAiGateway([
    provider({ request: async () => null }),
    provider({
      id: 'GROQ',
      priority: 2,
      request: async () => 'VALID',
    }),
  ], { enabled: () => true });

  const result = await gateway.analyze('fixture', value => {
    if (value !== 'VALID') throw new Error('Invalid');
    return value;
  });

  assert.equal(result.status, 'OK');
  assert.equal(result.provider, 'GROQ');
});

test('Batch7 exhausted budget blocks another request', async () => {
  let calls = 0;

  const gateway = createAiGateway([
    provider({
      dailyRequestLimit: 1,
      request: async () => { calls++; return 'OK'; },
    }),
  ], { enabled: () => true });

  assert.equal(
    (await gateway.analyze('fixture', x => x)).status, 'OK'
  );

  assert.equal(
    (await gateway.analyze('fixture', x => x)).status, 'UNAVAILABLE'
  );

  assert.equal(calls, 1);
});

test('Batch11 independent provider configurations', async () => {
  const gateway = createAiGateway([
    provider({
      configurationId: 101,
      request: async () => {
        throw new ProviderFailure('RATE_LIMIT', 5000);
      },
    }),
    provider({
      configurationId: 102,
      priority: 2,
      request: async () => 'SECOND_ACCOUNT',
    }),
  ], { enabled: () => true });

  const result = await gateway.analyze('fixture', x => x);

  assert.equal(result.status, 'OK');
  assert.equal(result.value, 'SECOND_ACCOUNT');

  const status = gateway.status();

  assert.equal(status[0].configurationId, 101);
  assert.equal(status[0].failures, 1);
  assert.equal(status[1].configurationId, 102);
  assert.equal(status[1].failures, 0);
});

test('Batch11 duplicate configuration rejected', () => {
  assert.throws(() => createAiGateway([
    provider({ configurationId: 101 }),
    provider({
      id: 'GEMINI',
      configurationId: 101,
    }),
  ], { enabled: () => true }));
});

test('Batch11 invalid configuration rejected', () => {
  for (const configurationId of [0, -1, 1.5, NaN]) {
    assert.throws(() => createAiGateway([
      provider({ configurationId }),
    ], { enabled: () => true }));
  }
});

test('Batch11 legacy provider status remains compatible', () => {
  const gateway = createAiGateway([
    provider({}),
  ], { enabled: () => true });

  const status = gateway.status();

  assert.equal(status[0].id, 'OPENAI');
  assert.equal(status[0].failures, 0);
});