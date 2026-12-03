import test from 'node:test';
import assert from 'node:assert/strict';
import { computeAgentRuntimeOverview, evaluateGlobalRuntimeGate } from './agent-runtime.ts';

const baseSettings = {
  emergency_stop: false,
  external_calls_enabled: true,
  execution_mode: 'AUTOMATIC_FAILOVER',
  primary_provider_id: null,
  daily_request_limit: 50,
  daily_token_limit: 5000,
  daily_spend_limit_usd: '0.0000',
  max_output_tokens: 256,
  request_timeout_ms: 15000,
};

const freeVerifiedProvider = {
  id: 9,
  provider_type: 'OLLAMA',
  api_base_url: 'http://localhost:11434',
  model_name: 'llama3.2',
  api_version: '',
  enabled: true,
  priority: 1,
  timeout_ms: 10000,
  cooldown_ms: 5000,
  failures_before_open: 3,
  daily_request_limit: 100,
  daily_token_limit: 5000,
  is_free_tier: true,
  free_eligibility_verified: true,
  monthly_cost_limit_usd: '0.00',
  max_output_tokens: 256,
};

const paidProvider = {
  ...freeVerifiedProvider,
  id: 1,
  provider_type: 'OPENAI',
  api_base_url: 'https://api.openai.com/v1',
  model_name: 'gpt-4.1-mini',
  is_free_tier: false,
  free_eligibility_verified: false,
  monthly_cost_limit_usd: '10.00',
};

const sampleAgent = {
  id: 16,
  agent_name: 'Signal Quality Supervisor',
  agent_role: 'STRATEGY_PERFORMANCE',
  provider_id: null,
  priority: 40,
  enabled: true,
  schedule_interval_seconds: 900,
  quota_daily: 20,
  last_run_at: null,
  last_heartbeat_at: null,
  last_status: null,
  last_error: null,
};

test('evaluateGlobalRuntimeGate fails closed under emergency stop or $0 unauthorized spend', () => {
  const gatedEmergency = evaluateGlobalRuntimeGate({
    settings: { ...baseSettings, emergency_stop: true },
    providers: [freeVerifiedProvider],
    env: { SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true', SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true' },
  });
  assert.equal(gatedEmergency.allowed, false);

  const gatedPaidZero = evaluateGlobalRuntimeGate({
    settings: baseSettings,
    providers: [paidProvider],
    env: {
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
      SMARTEXIT_AI_PAID_CALLS_AUTHORIZED: 'false',
    },
  });
  assert.equal(gatedPaidZero.allowed, false);
});

test('computeAgentRuntimeOverview connects enabled agents with verified zero-cost provider and tracks quota exhaustion', () => {
  const connected = computeAgentRuntimeOverview({
    settings: baseSettings,
    providers: [freeVerifiedProvider],
    agents: [sampleAgent],
    runsTodayByAgent: new Map([[16, 2]]),
    env: {
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
    },
  });
  assert.equal(connected.mode, 'AI_CONNECTED');
  assert.equal(connected.runtimeConnected, true);
  assert.equal(connected.agents[0]?.runtimeStatus, 'CONNECTED');
  assert.equal(connected.agents[0]?.runsToday, 2);

  const exhausted = computeAgentRuntimeOverview({
    settings: baseSettings,
    providers: [freeVerifiedProvider],
    agents: [sampleAgent],
    runsTodayByAgent: new Map([[16, 20]]),
    env: {
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
    },
  });
  assert.equal(exhausted.agents[0]?.runtimeStatus, 'QUOTA_EXHAUSTED');
});
