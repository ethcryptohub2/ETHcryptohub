import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRuntimeMaxCostRaw } from './database-runtime.ts';

function withEnv(overrides, run) {
  const keys = [
    'SMARTEXIT_AI_RUNTIME_MAX_COST_USD',
    'SMARTEXIT_AI_PAID_CALLS_AUTHORIZED',
    'SMARTEXIT_AI_FREE_USE_AUTHORIZED',
    'SMARTEXIT_AI_TEST_MAX_COST_USD',
  ];
  const prev = new Map(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) {
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return run();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('resolveRuntimeMaxCostRaw enforces explicit 0.0000 cap even if paid calls are authorized', () => {
  const raw = withEnv(
    {
      SMARTEXIT_AI_RUNTIME_MAX_COST_USD: '0.0000',
      SMARTEXIT_AI_PAID_CALLS_AUTHORIZED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
      SMARTEXIT_AI_TEST_MAX_COST_USD: '0.0100',
    },
    () => resolveRuntimeMaxCostRaw({ dailySpendLimitUsd: '0.2000' }),
  );
  assert.equal(raw, '0.0000');
});

test('resolveRuntimeMaxCostRaw drops to zero-cost or empty when dailySpendLimitUsd is $0', () => {
  const freeAuthorized = withEnv(
    {
      SMARTEXIT_AI_PAID_CALLS_AUTHORIZED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
      SMARTEXIT_AI_TEST_MAX_COST_USD: '0.0100',
    },
    () => resolveRuntimeMaxCostRaw({ dailySpendLimitUsd: '0.0000' }),
  );
  assert.equal(freeAuthorized, '0.0000');

  const noFreeAuth = withEnv(
    {
      SMARTEXIT_AI_PAID_CALLS_AUTHORIZED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'false',
      SMARTEXIT_AI_TEST_MAX_COST_USD: '0.0100',
    },
    () => resolveRuntimeMaxCostRaw({ dailySpendLimitUsd: 0 }),
  );
  assert.equal(noFreeAuth, '');
});

test('resolveRuntimeMaxCostRaw resolves paid cap only when both env and dailySpendLimitUsd allow paid calls', () => {
  const paidAllowed = withEnv(
    {
      SMARTEXIT_AI_PAID_CALLS_AUTHORIZED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
      SMARTEXIT_AI_TEST_MAX_COST_USD: '0.0100',
    },
    () => resolveRuntimeMaxCostRaw({ dailySpendLimitUsd: '0.2000' }),
  );
  assert.equal(paidAllowed, '0.0100');

  const paidNotAuthorized = withEnv(
    {
      SMARTEXIT_AI_RUNTIME_MAX_COST_USD: '0.0500',
      SMARTEXIT_AI_PAID_CALLS_AUTHORIZED: 'false',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
    },
    () => resolveRuntimeMaxCostRaw({ dailySpendLimitUsd: '0.2000' }),
  );
  assert.equal(paidNotAuthorized, '0.0000');
});
