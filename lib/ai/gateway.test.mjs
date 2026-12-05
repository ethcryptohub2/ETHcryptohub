import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderFailure, createAiGateway } from './gateway.ts';

test('gateway fails over after a provider reports exhausted credits', async () => {
  let firstCalls = 0;
  let fallbackCalls = 0;
  const gateway = createAiGateway([
    {
      id: 'OPENAI',
      model: 'gpt-test',
      enabled: true,
      priority: 1,
      timeoutMs: 1000,
      cooldownMs: 1000,
      failuresBeforeOpen: 3,
      dailyRequestLimit: 1,
      dailyCostMicros: 10,
      monthlyCostMicros: 10,
      requestCostMicros: 1,
      request: async () => {
        firstCalls++;
        throw new ProviderFailure('CREDITS_EXHAUSTED', 60 * 60 * 1000, 402);
      },
    },
    {
      id: 'NARAROUTER',
      model: 'free-test',
      enabled: true,
      priority: 2,
      timeoutMs: 1000,
      cooldownMs: 1000,
      failuresBeforeOpen: 3,
      dailyRequestLimit: 1,
      dailyCostMicros: 10,
      monthlyCostMicros: 10,
      requestCostMicros: 1,
      request: async () => {
        fallbackCalls++;
        return '{"advisory":"ok"}';
      },
    },
  ], { enabled: () => true });

  const result = await gateway.analyze('advisory prompt', value => {
    assert.equal(typeof value, 'string');
    return value;
  });

  assert.equal(result.status, 'OK');
  assert.equal(result.provider, 'NARAROUTER');
  assert.deepEqual(result.attempts, [
    { provider: 'OPENAI', failure: 'CREDITS_EXHAUSTED' },
  ]);
  assert.equal(firstCalls, 1);
  assert.equal(fallbackCalls, 1);
});

test('gateway preserves long failure cooldowns when circuit opens and applies bounded exponential backoff', async () => {
  let clock = 1_000_000;
  let calls = 0;
  const gateway = createAiGateway([
    {
      id: 'GEMINI',
      configurationId: 2,
      model: 'gemini-2.5-flash-lite',
      enabled: true,
      priority: 1,
      timeoutMs: 1000,
      cooldownMs: 5000,
      failuresBeforeOpen: 1,
      dailyRequestLimit: 10,
      dailyCostMicros: 0,
      monthlyCostMicros: 0,
      requestCostMicros: 0,
      freeEligibilityVerified: true,
      request: async () => {
        calls += 1;
        if (calls === 1) {
          throw new ProviderFailure('REGIONAL_RESTRICTION', 6 * 60 * 60 * 1000, 400);
        }
        throw new ProviderFailure('NETWORK');
      },
    },
  ], { enabled: () => true, now: () => clock });

  await gateway.analyze('p1', (v) => v);
  const statusAfterRegion = gateway.status()[0];
  assert.equal(statusAfterRegion.blockedUntil, clock + 6 * 60 * 60 * 1000);

  // Within 6h regional block -> must not retry even though cooldownMs is 5000ms
  clock += 60_000;
  await gateway.analyze('p2', (v) => v);
  assert.equal(calls, 1);

  // After 6h -> fails with NETWORK (failures=2 -> 5000 * 2^(2-1) = 10_000ms)
  clock += 6 * 60 * 60 * 1000;
  await gateway.analyze('p3', (v) => v);
  assert.equal(calls, 2);
  assert.equal(gateway.status()[0].blockedUntil, clock + 10_000);
});

test('sharedStates shares circuit breaker & rate-limit state across gateways and rolls back denied durable reservations', async () => {
  let clock = 5_000_000;
  const sharedStates = new Map();
  let primaryCalls = 0;
  let secondaryCalls = 0;

  const providers = [
    {
      id: 'GROQ',
      configurationId: 4,
      model: 'qwen/qwen3.8-27b',
      enabled: true,
      priority: 1,
      timeoutMs: 1000,
      cooldownMs: 5000,
      failuresBeforeOpen: 3,
      dailyRequestLimit: 10,
      dailyCostMicros: 0,
      monthlyCostMicros: 0,
      requestCostMicros: 0,
      freeEligibilityVerified: true,
      request: async () => {
        primaryCalls += 1;
        throw new ProviderFailure('RATE_LIMIT', 30_000, 429);
      },
    },
    {
      id: 'OPENROUTER',
      configurationId: 5,
      model: 'google/gemma-4-31b-it:free',
      enabled: true,
      priority: 2,
      timeoutMs: 1000,
      cooldownMs: 5000,
      failuresBeforeOpen: 3,
      dailyRequestLimit: 10,
      dailyCostMicros: 0,
      monthlyCostMicros: 0,
      requestCostMicros: 0,
      freeEligibilityVerified: true,
      request: async () => {
        secondaryCalls += 1;
        return 'secondary-ok';
      },
    },
  ];

  // Agent 1 hits RATE_LIMIT on Groq and fails over to OpenRouter
  const gw1 = createAiGateway(providers, { enabled: () => true, now: () => clock, sharedStates });
  const r1 = await gw1.analyze('agent-1', (v) => v);
  assert.equal(r1.status, 'OK');
  assert.equal(r1.provider, 'OPENROUTER');
  assert.equal(primaryCalls, 1);
  assert.equal(secondaryCalls, 1);

  // Agent 2 in the same tick uses a fresh gateway with sharedStates -> skips rate-limited Groq completely!
  const gw2 = createAiGateway(providers, { enabled: () => true, now: () => clock, sharedStates });
  const r2 = await gw2.analyze('agent-2', (v) => v);
  assert.equal(r2.status, 'OK');
  assert.equal(r2.provider, 'OPENROUTER');
  assert.equal(primaryCalls, 1);
  assert.equal(secondaryCalls, 2);

  // Denied durable reservation rolls back in-memory dailyUsage counter
  const gw3 = createAiGateway([providers[1]], {
    enabled: () => true,
    now: () => clock,
    requireDurableBudget: true,
    reserveDurable: async () => false,
  });
  const r3 = await gw3.analyze('agent-3', (v) => v);
  assert.equal(r3.status, 'UNAVAILABLE');
  assert.equal(gw3.status()[0].dailyUsage.requests, 0);
});
