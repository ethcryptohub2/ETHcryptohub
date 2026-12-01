import test from 'node:test';
import assert from 'node:assert/strict';
import { createAiGateway } from './ai/gateway.ts';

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

test('durable budget required without reservation blocks dispatch', async () => {
  let calls = 0;
  const gateway = createAiGateway([
    provider({ request: async () => ++calls }),
  ], {
    enabled: () => true,
    requireDurableBudget: true,
  });

  const result = await gateway.analyze('fixture', x => x);
  assert.equal(result.status, 'UNAVAILABLE');
  assert.equal(calls, 0);
});

test('denied durable reservation blocks provider call', async () => {
  let calls = 0;
  const gateway = createAiGateway([
    provider({ request: async () => ++calls }),
  ], {
    enabled: () => true,
    reserveDurable: async () => false,
  });

  await gateway.analyze('fixture', x => x);
  assert.equal(calls, 0);
});

test('reservation failure fails closed', async () => {
  let calls = 0;
  const gateway = createAiGateway([
    provider({ request: async () => ++calls }),
  ], {
    enabled: () => true,
    reserveDurable: async () => {
      throw new Error('fixture database unavailable');
    },
  });

  await gateway.analyze('fixture', x => x);
  assert.equal(calls, 0);
});

test('reservation happens before provider dispatch', async () => {
  const events = [];

  const gateway = createAiGateway([
    provider({
      request: async () => {
        events.push('dispatch');
        return 'OK';
      },
    }),
  ], {
    enabled: () => true,
    reserveDurable: async () => {
      events.push('reserve');
      return true;
    },
  });

  const result = await gateway.analyze('fixture', x => x);
  assert.equal(result.status, 'OK');
  assert.equal(result.configurationId, 101);
  assert.deepEqual(events, ['reserve', 'dispatch']);
});

test('disable during reservation prevents dispatch', async () => {
  let enabled = true;
  let calls = 0;

  const gateway = createAiGateway([
    provider({ request: async () => ++calls }),
  ], {
    enabled: () => enabled,
    reserveDurable: async () => {
      enabled = false;
      return true;
    },
  });

  const result = await gateway.analyze('fixture', x => x);
  assert.equal(result.status, 'DISABLED');
  assert.equal(calls, 0);
});

test('budget denied provider falls back to next configuration', async () => {
  const calls = [];

  const gateway = createAiGateway([
    provider({
      request: async () => {
        calls.push(101);
        return 'FIRST';
      },
    }),
    provider({
      configurationId: 102,
      priority: 2,
      request: async () => {
        calls.push(102);
        return 'SECOND';
      },
    }),
  ], {
    enabled: () => true,
    reserveDurable: async p => p.configurationId === 102,
  });

  const result = await gateway.analyze('fixture', x => x);
  assert.equal(result.status, 'OK');
  assert.equal(result.configurationId, 102);
  assert.deepEqual(calls, [102]);
});

test('concurrent call cannot bypass pending reservation', async () => {
  let release;
  let calls = 0;
  let reservations = 0;

  const gateway = createAiGateway([
    provider({ request: async () => ++calls }),
  ], {
    enabled: () => true,
    reserveDurable: async () => {
      reservations++;
      return new Promise(resolve => {
        release = resolve;
      });
    },
  });

  const first = gateway.analyze('fixture', x => x);
  const second = await gateway.analyze('fixture', x => x);

  assert.equal(second.status, 'UNAVAILABLE');
  assert.equal(reservations, 1);

  release(true);
  await first;
  assert.equal(calls, 1);
});

test('same provider type has independent configuration status', async () => {
  const gateway = createAiGateway([
    provider(),
    provider({ configurationId: 102, priority: 2 }),
  ], { enabled: () => true });

  const result = await gateway.analyze('fixture', x => x);

  assert.equal(result.status, 'OK');

  const status = gateway.status();

  assert.equal(status[0].configurationId, 101);
  assert.equal(status[1].configurationId, 102);
  assert.equal(status[0].dailyUsage.requests, 1);
  assert.equal(status[1].dailyUsage, undefined);
});