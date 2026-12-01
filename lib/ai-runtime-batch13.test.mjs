import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBudgetedAdvisoryRuntime,
} from './ai/runtime-admission.ts';
import {
  createAiGateway,
  ProviderFailure,
} from './ai/gateway.ts';

function provider(overrides = {}) {
  return {
    id: 'OPENAI',
    configurationId: 101,
    model: 'fixture',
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

test('runtime requires a persistent configuration identity', () => {
  for (const configurationId of [undefined, 0, -1, NaN]) {
    assert.throws(() => createBudgetedAdvisoryRuntime([
      provider({ configurationId }),
    ], {
      enabled: () => true,
      reserve: async () => true,
    }));
  }
});

test('runtime rejects unpriced requests', () => {
  assert.throws(() => createBudgetedAdvisoryRuntime([
    provider({ requestCostMicros: 0 }),
  ], {
    enabled: () => true,
    reserve: async () => true,
  }));
});

test('disabled runtime performs no reservation or dispatch', async () => {
  let calls = 0;
  let reservations = 0;

  const runtime = createBudgetedAdvisoryRuntime([
    provider({ request: async () => ++calls }),
  ], {
    enabled: () => false,
    reserve: async () => {
      reservations++;
      return true;
    },
  });

  const result = await runtime.analyze('fixture', x => x);

  assert.equal(result.status, 'DISABLED');
  assert.equal(calls, 0);
  assert.equal(reservations, 0);
});

test('runtime reserves correct database configuration before dispatch', async () => {
  const events = [];

  const runtime = createBudgetedAdvisoryRuntime([
    provider({
      request: async () => {
        events.push('dispatch');
        return 'OK';
      },
    }),
  ], {
    enabled: () => true,
    reserve: async id => {
      events.push(id);
      return true;
    },
  });

  const result = await runtime.analyze('fixture', x => x);

  assert.equal(result.status, 'OK');
  assert.deepEqual(events, [101, 'dispatch']);
});

test('runtime budget denial fails over by configuration identity', async () => {
  const events = [];

  const runtime = createBudgetedAdvisoryRuntime([
    provider(),
    provider({
      configurationId: 102,
      priority: 2,
      request: async () => 'SECOND',
    }),
  ], {
    enabled: () => true,
    reserve: async id => {
      events.push(id);
      return id === 102;
    },
  });

  const result = await runtime.analyze('fixture', x => x);

  assert.equal(result.status, 'OK');
  assert.equal(result.configurationId, 102);
  assert.equal(result.value, 'SECOND');
  assert.deepEqual(events, [101, 102]);
});

test('runtime database failure never dispatches', async () => {
  let calls = 0;

  const runtime = createBudgetedAdvisoryRuntime([
    provider({ request: async () => ++calls }),
  ], {
    enabled: () => true,
    reserve: async () => {
      throw new Error('Database unavailable');
    },
  });

  const result = await runtime.analyze('fixture', x => x);

  assert.equal(result.status, 'UNAVAILABLE');
  assert.equal(calls, 0);
});

test('disable during failed provider request returns disabled', async () => {
  let enabled = true;

  const gateway = createAiGateway([
    provider({
      request: async () => {
        enabled = false;
        throw new ProviderFailure('NETWORK');
      },
    }),
  ], { enabled: () => enabled });

  const result = await gateway.analyze('fixture', x => x);

  assert.equal(result.status, 'DISABLED');
});

test('disable during validation discards provider output', async () => {
  let enabled = true;

  const gateway = createAiGateway([
    provider(),
  ], { enabled: () => enabled });

  const result = await gateway.analyze('fixture', value => {
    enabled = false;
    return value;
  });

  assert.equal(result.status, 'DISABLED');
});

test('invalid failure clock fails closed', async () => {
  let clock = 1000;
  let calls = 0;

  const gateway = createAiGateway([
    provider({
      request: async () => {
        clock = NaN;
        throw new ProviderFailure('RATE_LIMIT');
      },
    }),
    provider({
      configurationId: 102,
      priority: 2,
      request: async () => ++calls,
    }),
  ], {
    enabled: () => true,
    now: () => clock,
  });

  const result = await gateway.analyze('fixture', x => x);

  assert.equal(result.status, 'UNAVAILABLE');
  assert.equal(calls, 0);
});