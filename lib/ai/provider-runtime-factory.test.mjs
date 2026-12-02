import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRuntimeProvider } from './provider-runtime-factory.ts';

const row = {
  id: 1,
  provider_type: 'OPENAI',
  api_base_url: 'https://api.openai.com/v1',
  model_name: 'gpt-4.1-mini',
  api_version: '',
  enabled: true,
  priority: 1,
  timeout_ms: 10000,
  cooldown_ms: 1000,
  failures_before_open: 3,
  daily_request_limit: 10,
  daily_token_limit: 256,
  is_free_tier: true,
  free_eligibility_verified: true,
  monthly_cost_limit_usd: '10',
  max_output_tokens: 32,
};

function withFreeUseAuthorization(value, run) {
  const previous = process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED;
  if (value === undefined) delete process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED;
  else process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED;
    else process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED = previous;
  }
}

function build(rowOverrides = {}) {
  return buildRuntimeProvider(
    { ...row, ...rowOverrides },
    'test-key-not-used',
    '0.0000',
    { enabled: () => true },
  );
}

test('zero-cost runtime rejects free-verified providers with a positive monthly cap', () => {
  const provider = withFreeUseAuthorization('true', () => build());
  assert.equal(provider, null);
});

test('zero-cost runtime accepts an owner-authorized free provider with a zero monthly cap', () => {
  const provider = withFreeUseAuthorization('true', () =>
    build({ monthly_cost_limit_usd: '0' }),
  );
  assert.ok(provider);
  assert.equal(provider.requestCostMicros, 0);
  assert.equal(provider.freeEligibilityVerified, true);
});

test('zero-cost runtime rejects free providers without server free-use authorization', () => {
  const provider = withFreeUseAuthorization(undefined, () =>
    build({ monthly_cost_limit_usd: '0' }),
  );
  assert.equal(provider, null);
});
