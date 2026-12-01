import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdvisorySupervisor } from './ai/supervisor.ts';

const event = {
  kind: 'TRADE',
  environment: 'DEMO',
  position: 'OPEN',
  verifiedStop: false,
  trailingExit: false,
  recordedTp1: false,
  verifiedFill: false,
  verifiedFinancials: false,
};

test('disabled supervisor never calls gateway', async () => {
  let calls = 0;

  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => false,
    gateway: {
      analyze: async () => {
        calls++;
        throw new Error('Unexpected call');
      },
    },
  });

  const result = await inspect(event);

  assert.equal(calls, 0);
  assert.equal(result.explanation, null);
  assert.ok(result.findings.length > 0);
});

test('permission revoked during request discards explanation', async () => {
  let enabled = true;

  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => enabled,
    gateway: {
      analyze: async () => {
        enabled = false;
        return {
          status: 'OK',
          value: 'Mock explanation',
        };
      },
    },
  });

  const result = await inspect(event);

  assert.equal(result.explanation, null);
  assert.ok(result.findings.length > 0);
});

test('LIVE supervisor never sends model requests', async () => {
  let calls = 0;

  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => true,
    gateway: {
      analyze: async () => {
        calls++;
        throw new Error('Unexpected call');
      },
    },
  });

  const result = await inspect({
    ...event,
    environment: 'LIVE',
  });

  assert.equal(calls, 0);
  assert.equal(result.explanation, null);
  assert.ok(result.findings.length > 0);
});