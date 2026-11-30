import test from 'node:test';
import assert from 'node:assert/strict';

import {
  selectAgentProviders,
} from './ai/agent-routing.ts';

import {
  createAdvisorySupervisor,
} from './ai/supervisor.ts';

const providers = [
  { configurationId: 1, enabled: true, priority: 1 },
  { configurationId: 2, enabled: true, priority: 2 },
  { configurationId: 3, enabled: false, priority: 3 },
];

const assignment = (id, role, provider, priority = 1, enabled = true) => ({
  id,
  agent_role: role,
  provider_id: provider,
  priority,
  enabled,
});

const event = {
  kind: 'TRADE',
  environment: 'DEMO',
  position: 'CLOSED',
  verifiedStop: false,
  trailingExit: true,
  recordedTp1: false,
  verifiedFill: false,
  verifiedFinancials: false,
};

test('agent only receives assigned providers', () => {
  const agents = [
    assignment(1, 'TRADE_GUARDIAN', '1'),
    assignment(2, 'FINANCIAL_AUDITOR', '2'),
  ];

  assert.deepEqual(
    selectAgentProviders('FINANCIAL_AUDITOR', agents, providers)
      .map(p => p.configurationId),
    [2],
  );
});

test('disabled agent cannot dispatch', () => {
  assert.deepEqual(
    selectAgentProviders('TRADE_GUARDIAN', [
      assignment(1, 'TRADE_GUARDIAN', 1, 1, false),
    ], providers),
    [],
  );
});

test('disabled provider cannot dispatch', () => {
  assert.deepEqual(
    selectAgentProviders('TRADE_GUARDIAN', [
      assignment(1, 'TRADE_GUARDIAN', 3),
    ], providers),
    [],
  );
});

test('invalid provider assignments fail closed', () => {
  const agents = [null, 0, -1, 'invalid', 1.5, 999]
    .map((id, i) => assignment(i + 1, 'SYSTEM_MONITOR', id));

  assert.deepEqual(
    selectAgentProviders('SYSTEM_MONITOR', agents, providers),
    [],
  );
});

test('agent priority controls provider failover order', () => {
  const agents = [
    assignment(1, 'TRADE_GUARDIAN', 1, 10),
    assignment(2, 'TRADE_GUARDIAN', 2, 1),
    assignment(3, 'TRADE_GUARDIAN', 2, 2),
  ];

  const selected = selectAgentProviders(
    'TRADE_GUARDIAN', agents, providers,
  );

  assert.deepEqual(selected.map(p => p.configurationId), [2, 1]);
  assert.deepEqual(selected.map(p => p.priority), [1, 2]);
});

test('missing assignments never fall back to unrelated providers', () => {
  assert.deepEqual(
    selectAgentProviders('SYSTEM_MONITOR', [], providers),
    [],
  );
});

test('role-specific gateways receive only their own findings', async () => {
  const calls = [];

  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => true,
    gatewayForRole: role => ({
      analyze: async (input, validate) => {
        const payload = JSON.parse(input);
        calls.push({ role, payload });

        assert.ok(payload.findings.every(f => f.role === role));

        return { status: 'OK', value: validate('Review required') };
      },
    }),
  });

  const result = await inspect(event);

  assert.equal(calls.length, 2);
  assert.equal(result.findings.length, 3);
  assert.match(result.explanation, /TRADE_GUARDIAN/);
  assert.match(result.explanation, /FINANCIAL_AUDITOR/);
});

test('no agent assignment preserves offline findings', async () => {
  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => true,
    gatewayForRole: () => undefined,
  });

  const result = await inspect(event);

  assert.equal(result.findings.length, 3);
  assert.equal(result.explanation, null);
});

test('global disable prevents role dispatch', async () => {
  let calls = 0;

  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => false,
    gatewayForRole: () => {
      calls++;
      throw new Error('Unexpected dispatch');
    },
  });

  const result = await inspect(event);

  assert.equal(calls, 0);
  assert.equal(result.explanation, null);
});

test('LIVE events cannot reach agent gateways', async () => {
  let calls = 0;

  const inspect = createAdvisorySupervisor({
    allowProviderCalls: () => true,
    gatewayForRole: () => {
      calls++;
      throw new Error('Unexpected dispatch');
    },
  });

  await inspect({ ...event, environment: 'LIVE' });

  assert.equal(calls, 0);
});