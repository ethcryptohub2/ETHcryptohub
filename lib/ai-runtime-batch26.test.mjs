import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeCostMicros } from './ai/runtime-cost.ts';
import { buildRuntimeProvider } from './ai/provider-runtime-factory.ts';

const row = {
  id: '12',
  provider_type: 'OPENAI',
  api_base_url: 'https://api.openai.com/v1',
  model_name: 'test-model',
  enabled: true,
  priority: 1,
  timeout_ms: 5000,
  cooldown_ms: 1000,
  failures_before_open: 3,
  daily_request_limit: 100,
  monthly_cost_limit_usd: '10.00',
};

const options = {
  enabled: () => true,
  fetcher: async () => {
    throw new Error('Unexpected network request');
  },
};

test('exact decimal cost conversion', () => {
  assert.equal(runtimeCostMicros('0.0001'), 100);
  assert.equal(runtimeCostMicros('1.2345'), 1234500);
});

test('invalid and zero costs rejected', () => {
  for (const raw of ['', '0.0000', '-1.0000', 'NaN', '0.00001']) {
    assert.equal(runtimeCostMicros(raw), null);
  }
});

test('disabled global switch blocks factory', () => {
  assert.equal(buildRuntimeProvider(row, 'fake-key', '0.0100', {
    ...options, enabled: () => false,
  }), null);
});

test('disabled provider rejected', () => {
  assert.equal(buildRuntimeProvider({
    ...row, enabled: false,
  }, 'fake-key', '0.0100', options), null);
});

test('provider identity and cost are normalized', () => {
  const p = buildRuntimeProvider(
    row, 'fake-key', '0.0100', options,
  );
  assert.equal(p.configurationId, 12);
  assert.equal(p.requestCostMicros, 10000);
  assert.equal(p.monthlyCostMicros, 10000000);
});

test('unsupported provider rejected', () => {
  assert.equal(buildRuntimeProvider({
    ...row, provider_type: 'CUSTOM',
  }, 'fake-key', '0.0100', options), null);
});

test('invalid endpoint rejected', () => {
  assert.equal(buildRuntimeProvider({
    ...row, api_base_url: 'https://example.com',
  }, 'fake-key', '0.0100', options), null);
});

test('insufficient monthly budget rejected', () => {
  assert.equal(buildRuntimeProvider({
    ...row, monthly_cost_limit_usd: '0.001',
  }, 'fake-key', '0.0100', options), null);
});

test('unsafe provider identity rejected', () => {
  assert.equal(buildRuntimeProvider({
    ...row, id: '9007199254740993',
  }, 'fake-key', '0.0100', options), null);
});

test('invalid timeout rejected', () => {
  assert.equal(buildRuntimeProvider({
    ...row, timeout_ms: 90000,
  }, 'fake-key', '0.0100', options), null);
});