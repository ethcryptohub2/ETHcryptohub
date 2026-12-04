import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAgentRuntimeOverview,
  evaluateGlobalRuntimeGate,
  selectDueAdvisoryAgents,
} from './agent-runtime.ts';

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

test('evaluateGlobalRuntimeGate forces paidAllowed false when runtime max cost is 0.0000', () => {
  const gate = evaluateGlobalRuntimeGate({
    settings: { ...baseSettings, daily_spend_limit_usd: '0.2000' },
    providers: [paidProvider],
    env: {
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
      SMARTEXIT_AI_PAID_CALLS_AUTHORIZED: 'true',
      SMARTEXIT_AI_RUNTIME_MAX_COST_USD: '0.0000',
    },
  });
  assert.equal(gate.paidAllowed, false);
  assert.equal(gate.allowed, false);
});

test('selectDueAdvisoryAgents avoids quota-exhausted starvation and marks all newly exhausted agents', () => {
  const nowMs = Date.parse('2026-12-04T07:55:00.000Z');
  const agents = [13, 14, 15, 16, 17, 18].map((id) => ({
    ...sampleAgent,
    id,
    priority: id * 10,
    quota_daily: 5,
    last_run_at: '2026-12-04T01:09:00.000Z',
    last_status: id <= 16 ? 'QUOTA_EXHAUSTED' : 'SUCCESS',
  }));
  // Case 1: 13..16 exhausted, 17..18 still have quota -> 17..18 must be queued, not starved!
  const partial = selectDueAdvisoryAgents({
    agents,
    runsTodayByAgent: new Map([
      [13, 5],
      [14, 5],
      [15, 5],
      [16, 5],
      [17, 4],
      [18, 4],
    ]),
    nowMs,
    maxBatch: 4,
  });
  assert.deepEqual(partial.queued.map((a) => a.id), [17, 18]);
  assert.deepEqual(partial.newlyExhaustedIds, []);

  // Case 2: All 13..18 hit 5/5 -> 17..18 get flagged in newlyExhaustedIds and queued is empty!
  const allExhausted = selectDueAdvisoryAgents({
    agents,
    runsTodayByAgent: new Map(agents.map((a) => [a.id, 5])),
    nowMs,
    maxBatch: 4,
  });
  assert.deepEqual(allExhausted.queued, []);
  assert.deepEqual(allExhausted.newlyExhaustedIds, [17, 18]);

  // Case 3: New UTC day (runsToday = 0) -> agents become eligible again cleanly.
  const newUtcDay = selectDueAdvisoryAgents({
    agents,
    runsTodayByAgent: new Map(),
    nowMs: Date.parse('2026-12-05T00:05:00.000Z'),
    maxBatch: 4,
  });
  assert.deepEqual(newUtcDay.queued.map((a) => a.id), [13, 14, 15, 16]);
  assert.deepEqual(newUtcDay.newlyExhaustedIds, []);
});
