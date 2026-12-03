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
