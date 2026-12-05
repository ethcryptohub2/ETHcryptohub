import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAgentRuntimeOverview,
  evaluateGlobalRuntimeGate,
  acquireSupervisorDispatchLease,
  persistSupervisorHeartbeat,
  releaseSupervisorDispatchLease,
  resolveSupervisorRuntimeIdentity,
  runAdvisoryAgents,
  selectDueAdvisoryAgents,
  shouldOverwriteSupervisorHeartbeat,
  SUPERVISOR_HEARTBEAT_LEASE_TTL_MS,
} from './agent-runtime.ts';
import { startAiAgentWorker } from '../../workers/ai-agent-worker.ts';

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

test('selectDueAdvisoryAgents defers failed agents with bounded exponential backoff', () => {
  const nowMs = Date.parse('2026-12-04T07:55:00.000Z');
  const agents = [11, 12, 13].map((id) => ({
    ...sampleAgent,
    id,
    priority: id,
    schedule_interval_seconds: 60,
    quota_daily: 20,
    last_run_at: '2026-12-04T07:54:00.000Z',
    last_status: 'FAILED',
  }));
  const backoffs = new Map([[11, 240_000], [12, 120_000], [13, 0]]);
  const deferred = selectDueAdvisoryAgents({
    agents,
    runsTodayByAgent: new Map(),
    nowMs,
    maxBatch: 3,
    failureBackoffByAgent: backoffs,
  });
  assert.deepEqual(deferred.queued.map((a) => a.id), [13]);

  const afterBackoff = selectDueAdvisoryAgents({
    agents,
    runsTodayByAgent: new Map(),
    nowMs: nowMs + 250_000,
    maxBatch: 3,
    failureBackoffByAgent: backoffs,
  });
  assert.deepEqual(afterBackoff.queued.map((a) => a.id), [11, 12, 13]);

  const unavailableDeferred = selectDueAdvisoryAgents({
    agents: [{ ...agents[0], last_status: 'UNAVAILABLE' }],
    runsTodayByAgent: new Map(),
    nowMs,
    maxBatch: 3,
    failureBackoffByAgent: backoffs,
  });
  assert.deepEqual(unavailableDeferred.queued, []);

  const forced = selectDueAdvisoryAgents({
    agents,
    runsTodayByAgent: new Map(),
    nowMs,
    maxBatch: 3,
    forceRun: true,
    failureBackoffByAgent: backoffs,
  });
  assert.deepEqual(forced.queued.map((a) => a.id), [11, 12, 13]);
});

test('resolveSupervisorRuntimeIdentity distinguishes Render, Vercel, and external runtime hosts', () => {
  const renderId = resolveSupervisorRuntimeIdentity(
    {
      RENDER: 'true',
      RENDER_SERVICE_ID: 'srv-dc3ute6q1p3s73cdssl0',
      RENDER_INSTANCE_ID: 'srv-dc3ute6q1p3s73cdssl0-abc',
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
    },
    { hostname: 'render-pod', pid: 42, instanceUuid: '11112222' },
  );
  assert.equal(renderId.hostId, 'render:srv-dc3ute6q1p3s73cdssl0');
  assert.equal(renderId.runtimePlatform, 'render');
  assert.equal(renderId.deploymentGateEnabled, true);
  assert.equal(renderId.workerInstanceId, 'render:srv-dc3ute6q1p3s73cdssl0:srv-dc3ute6q1p3s73cdssl0-abc:11112222');

  const northflankId = resolveSupervisorRuntimeIdentity(
    {},
    { hostname: 'smartexit-staging-b868d7999-g9tt4', pid: 3, instanceUuid: '33334444' },
  );
  assert.equal(northflankId.hostId, 'external:smartexit-staging-b868d7999-g9tt4');
  assert.equal(northflankId.runtimePlatform, 'external');
  assert.equal(northflankId.deploymentGateEnabled, false);
  assert.equal(northflankId.workerInstanceId, 'external:smartexit-staging-b868d7999-g9tt4:pid-3:33334444');

  const customId = resolveSupervisorRuntimeIdentity(
    { AI_SUPERVISOR_HOST_ID: 'custom-primary', VERSEL: '0', VERCEL: '1', VERCEL_REGION: 'iad1' },
    { hostname: 'vc-host', pid: 1, instanceUuid: 'aaaa' },
  );
  assert.equal(customId.hostId, 'custom-primary');
  assert.equal(customId.runtimePlatform, 'vercel');
});

test('shouldOverwriteSupervisorHeartbeat fences unconfigured secondary workers while allowing same-host and active transitions', () => {
  const nowMs = Date.parse('2026-12-04T11:15:00.000Z');
  const renderConnected = {
    lastTickAt: '2026-12-04T11:14:20.000Z',
    leaseExpiresAt: new Date(Date.parse('2026-12-04T11:14:20.000Z') + SUPERVISOR_HEARTBEAT_LEASE_TTL_MS).toISOString(),
    triggerSource: 'WORKER',
    mode: 'AI_CONNECTED',
    hostId: 'render:srv-dc3ute6q1p3s73cdssl0',
    runtimePlatform: 'render',
    hostname: 'render-host',
    workerInstanceId: 'render:srv-dc3ute6q1p3s73cdssl0:pid-1:abcd',
    deploymentGateEnabled: true,
    activeAgents: 13,
    queuedAgents: 1,
    executedCount: 1,
  };
  const northflankOffline = {
    lastTickAt: '2026-12-04T11:14:22.000Z',
    triggerSource: 'WORKER',
    mode: 'OFFLINE_CONFIGURATION',
    hostId: 'external:smartexit-staging-b868d7999-g9tt4',
    runtimePlatform: 'external',
    hostname: 'smartexit-staging-b868d7999-g9tt4',
    workerInstanceId: 'external:smartexit-staging-b868d7999-g9tt4:pid-3:efgh',
    deploymentGateEnabled: false,
    activeAgents: 13,
    queuedAgents: 0,
    executedCount: 0,
    reason: 'Deployment gate SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED is disabled.',
  };

  // 1. Fresh DB -> allow initial write even if offline.
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(null, northflankOffline, nowMs),
    { overwrite: true, reason: 'NO_EXISTING_HEARTBEAT' },
  );
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(null, { ...renderConnected, deploymentGateEnabled: false }, nowMs),
    { overwrite: false, reason: 'FENCED_UNCONFIGURED_AI_CONNECTED_HOST' },
  );

  // 2. Active Render AI_CONNECTED -> secondary unconfigured Northflank OFFLINE_CONFIGURATION is FENCED!
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, northflankOffline, nowMs),
    { overwrite: false, reason: 'FENCED_BY_ACTIVE_AI_CONNECTED_LEASE' },
  );

  // 3. Even after Render lease expires (e.g. Render idling), unconfigured secondary host still cannot clobber AI_CONNECTED!
  const afterLeaseExpiryMs = Date.parse(renderConnected.leaseExpiresAt) + 60_000;
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, northflankOffline, afterLeaseExpiryMs),
    { overwrite: false, reason: 'FENCED_UNCONFIGURED_SECONDARY_HOST' },
  );

  // 4. Legacy AI_CONNECTED row (without hostId/leaseExpiresAt) within TTL still fences secondary offline worker,
  //    and configured AI_CONNECTED host upgrades it cleanly.
  const legacyConnected = {
    lastTickAt: '2026-12-04T11:14:20.000Z',
    triggerSource: 'WORKER',
    mode: 'AI_CONNECTED',
  };
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(legacyConnected, northflankOffline, nowMs),
    { overwrite: false, reason: 'FENCED_BY_ACTIVE_AI_CONNECTED_LEASE' },
  );
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(legacyConnected, renderConnected, nowMs),
    { overwrite: true, reason: 'CLAIM_LEGACY_HEARTBEAT' },
  );

  // 5. Same configured host (Render) CAN transition AI_CONNECTED -> OFFLINE_CONFIGURATION (e.g. Emergency Stop).
  const renderOffline = {
    ...renderConnected,
    mode: 'OFFLINE_CONFIGURATION',
    executedCount: 0,
    queuedAgents: 0,
    reason: 'Emergency Stop is active in Global AI Controls.',
  };
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, renderOffline, nowMs),
    { overwrite: true, reason: 'ACTIVE_HOST_TRANSITIONED_OFFLINE' },
  );
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, {
      ...renderOffline,
      workerInstanceId: 'render:srv-dc3ute6q1p3s73cdssl0:pid-2:restart',
    }, nowMs),
    { overwrite: true, reason: 'ACTIVE_HOST_TRANSITIONED_OFFLINE' },
  );

  // 6. Configured secondary host (deploymentGateEnabled: true) is fenced while primary lease is fresh,
  //    but can take over offline state once lease expires.
  const configuredSecondaryOffline = {
    ...northflankOffline,
    deploymentGateEnabled: true,
    reason: 'Emergency Stop is active in Global AI Controls.',
  };
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, configuredSecondaryOffline, nowMs),
    { overwrite: false, reason: 'FENCED_BY_ACTIVE_AI_CONNECTED_LEASE' },
  );
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, configuredSecondaryOffline, afterLeaseExpiryMs),
    { overwrite: true, reason: 'EXPIRED_LEASE_OFFLINE_TAKEOVER' },
  );

  // 7. A second AI_CONNECTED host cannot replace a live lease, even after its own execution
  //    or when an Admin manually triggered the run.
  const secondaryConnectedIdle = {
    ...renderConnected,
    hostId: 'render:srv-backup',
    workerInstanceId: 'render:srv-backup:pid-2:backup',
    executedCount: 0,
  };
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, secondaryConnectedIdle, nowMs),
    { overwrite: false, reason: 'OTHER_HOST_LEASE_ACTIVE' },
  );
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, { ...secondaryConnectedIdle, executedCount: 2 }, nowMs),
    { overwrite: false, reason: 'OTHER_HOST_LEASE_ACTIVE' },
  );
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, {
      ...renderConnected,
      workerInstanceId: 'render:srv-dc3ute6q1p3s73cdssl0:pid-2:other',
      executedCount: 0,
    }, nowMs),
    { overwrite: false, reason: 'OTHER_HOST_LEASE_ACTIVE' },
  );
  assert.deepEqual(
    shouldOverwriteSupervisorHeartbeat(renderConnected, {
      ...secondaryConnectedIdle,
      triggerSource: 'ADMIN_MANUAL',
    }, nowMs),
    { overwrite: false, reason: 'OTHER_HOST_LEASE_ACTIVE' },
  );
});

test('runAdvisoryAgents fences secondary OFFLINE_CONFIGURATION writes while recording separated host heartbeats', async () => {
  const prevFreeAuth = process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED;
  process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED = 'true';
  try {
  let clockMs = Date.parse('2026-12-04T11:13:00.000Z');
  const appSettings = new Map();
  let dbSettings = { ...baseSettings };

  const statefulQuery = async (sql, values = []) => {
    if (sql.includes('FROM public.ai_supervisor_settings')) {
      return { rows: [dbSettings] };
    }
    if (sql.includes('FROM public.ai_provider_configs')) {
      return { rows: [freeVerifiedProvider] };
    }
    if (sql.includes('FROM public.ai_advisory_agents')) {
      return {
        rows: [
          {
            ...sampleAgent,
            last_run_at: new Date(clockMs - 60_000).toISOString(),
            last_status: 'SUCCESS',
          },
        ],
      };
    }
    if (sql.includes('FROM public.ai_advisory_agent_runs')) {
      return { rows: [{ agent_id: 16, cnt: 2 }] };
    }
    if (sql.includes('FROM public.ai_provider_usage')) {
      return { rows: [{ total_requests: 2 }] };
    }
    if (sql.includes('UPDATE public.ai_advisory_agents')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO public.app_settings') && values[0] === 'ai_supervisor_host_heartbeats') {
      const hostId = values[1];
      const payload = JSON.parse(values[2]);
      const current = appSettings.get('ai_supervisor_host_heartbeats') ?? {};
      appSettings.set('ai_supervisor_host_heartbeats', { ...current, [hostId]: payload });
      return { rows: [{ value_json: appSettings.get('ai_supervisor_host_heartbeats') }] };
    }
    if (sql.includes('INSERT INTO public.app_settings') && values[0] === 'ai_supervisor_heartbeat') {
      const incoming = JSON.parse(values[1]);
      const existing = appSettings.get('ai_supervisor_heartbeat') ?? null;
      const decision = shouldOverwriteSupervisorHeartbeat(existing, incoming, clockMs);
      if (!decision.overwrite) {
        return { rows: [] };
      }
      appSettings.set('ai_supervisor_heartbeat', incoming);
      return { rows: [{ value_json: incoming }] };
    }
    return { rows: [] };
  };

  // 1. Render (configured host) ticks and establishes active AI_CONNECTED lease.
  const renderRes = await runAdvisoryAgents({
    triggerSource: 'WORKER',
    env: {
      RENDER: 'true',
      RENDER_SERVICE_ID: 'srv-dc3ute6q1p3s73cdssl0',
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
    },
    hostname: 'render-srv',
    now: () => clockMs,
    queryFn: statefulQuery,
  });
  assert.equal(renderRes.ok, true);
  assert.equal(renderRes.mode, 'AI_CONNECTED');
  assert.equal(renderRes.heartbeatFenced, false);
  assert.equal(appSettings.get('ai_supervisor_heartbeat')?.mode, 'AI_CONNECTED');
  assert.equal(appSettings.get('ai_supervisor_heartbeat')?.hostId, 'render:srv-dc3ute6q1p3s73cdssl0');

  // 2. Northflank (unconfigured secondary host) ticks 5s later -> fenced!
  clockMs += 5_000;
  const nfRes = await runAdvisoryAgents({
    triggerSource: 'WORKER',
    env: {},
    hostname: 'smartexit-staging-b868d7999-g9tt4',
    now: () => clockMs,
    queryFn: statefulQuery,
  });
  assert.equal(nfRes.ok, false);
  assert.equal(nfRes.mode, 'OFFLINE_CONFIGURATION');
  assert.equal(nfRes.heartbeatFenced, true);
  // Primary heartbeat MUST remain Render's AI_CONNECTED!
  assert.equal(appSettings.get('ai_supervisor_heartbeat')?.mode, 'AI_CONNECTED');
  assert.equal(appSettings.get('ai_supervisor_heartbeat')?.hostId, 'render:srv-dc3ute6q1p3s73cdssl0');
  // Separated host map MUST record both hosts cleanly!
  const hostMap = appSettings.get('ai_supervisor_host_heartbeats');
  assert.equal(hostMap['render:srv-dc3ute6q1p3s73cdssl0']?.mode, 'AI_CONNECTED');
  assert.equal(hostMap['external:smartexit-staging-b868d7999-g9tt4']?.mode, 'OFFLINE_CONFIGURATION');

  // 3. Admin enables Emergency Stop in DB -> Render (same host) updates primary heartbeat to OFFLINE_CONFIGURATION!
  clockMs += 5_000;
  dbSettings = { ...baseSettings, emergency_stop: true };
  const stopRes = await runAdvisoryAgents({
    triggerSource: 'WORKER',
    env: {
      RENDER: 'true',
      RENDER_SERVICE_ID: 'srv-dc3ute6q1p3s73cdssl0',
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
    },
    hostname: 'render-srv',
    now: () => clockMs,
    queryFn: statefulQuery,
  });
  assert.equal(stopRes.mode, 'OFFLINE_CONFIGURATION');
  assert.equal(stopRes.heartbeatFenced, false);
  assert.equal(appSettings.get('ai_supervisor_heartbeat')?.mode, 'OFFLINE_CONFIGURATION');
  assert.match(appSettings.get('ai_supervisor_heartbeat')?.reason ?? '', /Emergency Stop/);
  } finally {
    if (prevFreeAuth === undefined) delete process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED;
    else process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED = prevFreeAuth;
  }
});

test('persistSupervisorHeartbeat returns fenced=true when SQL conditional upsert yields 0 rows', async () => {
  const payload = {
    lastTickAt: '2026-12-04T11:15:00.000Z',
    triggerSource: 'WORKER',
    mode: 'OFFLINE_CONFIGURATION',
    hostId: 'external:nf-pod',
    runtimePlatform: 'external',
    hostname: 'nf-pod',
    workerInstanceId: 'external:nf-pod:pid-3:1234',
    deploymentGateEnabled: false,
    activeAgents: 13,
    queuedAgents: 0,
    executedCount: 0,
    reason: 'Deployment gate SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED is disabled.',
  };
  const queries = [];
  const res = await persistSupervisorHeartbeat(payload, {
    queryFn: async (sql, values) => {
      queries.push({ sql, values });
      return { rows: [] };
    },
  });
  assert.deepEqual(res, { updated: false, fenced: true });
  assert.equal(queries.length, 2);
  assert.equal(queries[0].values[0], 'ai_supervisor_host_heartbeats');
  assert.equal(queries[1].values[0], 'ai_supervisor_heartbeat');
  assert.equal(queries[1].values[2], SUPERVISOR_HEARTBEAT_LEASE_TTL_MS);
  assert.match(queries[1].sql, /deploymentGateEnabled/);
  assert.doesNotMatch(queries[1].sql, /executedCount.*>\s*0|ADMIN_MANUAL/);
});

test('supervisor dispatch lease serializes cross-host claims and releases only its owner', async () => {
  const leases = new Map();
  const queryFn = async (sql, values) => {
    const [key, hostId, workerInstanceId, triggerSource, ttlMs] = values;
    if (sql.includes('INSERT INTO public.app_settings')) {
      const current = leases.get(key);
      if (current && current.expiresAt > Date.now()) return { rows: [] };
      leases.set(key, {
        hostId,
        workerInstanceId,
        triggerSource,
        expiresAt: Date.now() + ttlMs,
      });
      return { rows: [{ key }] };
    }
    if (sql.includes('DELETE FROM public.app_settings')) {
      const ownerId = values[1];
      if (leases.get(key)?.workerInstanceId !== ownerId) return { rows: [] };
      leases.delete(key);
      return { rows: [{ key }] };
    }
    throw new Error('Unexpected query');
  };
  const leaseInput = {
    hostId: 'render:staging',
    triggerSource: 'WORKER',
    ttlMs: SUPERVISOR_HEARTBEAT_LEASE_TTL_MS,
  };
  const [first, second] = await Promise.all([
    acquireSupervisorDispatchLease({ ...leaseInput, workerInstanceId: 'worker-a' }, { queryFn }),
    acquireSupervisorDispatchLease({ ...leaseInput, workerInstanceId: 'worker-b' }, { queryFn }),
  ]);
  assert.deepEqual([first, second], [true, false]);
  assert.equal(await releaseSupervisorDispatchLease('worker-b', { queryFn }), false);
  assert.equal(await releaseSupervisorDispatchLease('worker-a', { queryFn }), true);
  assert.equal(await acquireSupervisorDispatchLease(
    { ...leaseInput, workerInstanceId: 'worker-b' },
    { queryFn },
  ), true);
});

test('startAiAgentWorker skips recurring polling on unconfigured hosts and prevents overlap / recovers on errors when enabled', async () => {
  // 1. Unconfigured host: runs single startup check and does NOT poll repeatedly.
  let unconfiguredCalls = 0;
  const unconfiguredWorker = startAiAgentWorker({
    env: {},
    startupDelayMs: 5,
    tickIntervalMs: 10,
    registerSignals: false,
    runAdvisoryFn: async () => {
      unconfiguredCalls += 1;
      return {
        ok: false,
        status: 403,
        gated: true,
        mode: 'OFFLINE_CONFIGURATION',
        tickedAt: new Date().toISOString(),
        activeAgents: 13,
        queuedAgents: 0,
        executed: [],
      };
    },
  });
  assert.equal(unconfiguredWorker.polling, false);
  await new Promise((r) => setTimeout(r, 45));
  unconfiguredWorker.stop();
  assert.equal(unconfiguredCalls, 1);

  // 2. Configured host: recovers after error and runs multiple non-overlapping ticks until stop().
  let configuredCalls = 0;
  const configuredWorker = startAiAgentWorker({
    env: {
      RENDER: 'true',
      RENDER_SERVICE_ID: 'srv-1',
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
    },
    startupDelayMs: 5,
    tickIntervalMs: 15,
    registerSignals: false,
    runAdvisoryFn: async () => {
      configuredCalls += 1;
      if (configuredCalls === 1) {
        throw new Error('transient DB hiccup');
      }
      return {
        ok: true,
        status: 200,
        gated: false,
        mode: 'AI_CONNECTED',
        tickedAt: new Date().toISOString(),
        activeAgents: 13,
        queuedAgents: 0,
        executed: [],
      };
    },
  });
  assert.equal(configuredWorker.polling, true);
  assert.equal(configuredWorker.hostId, 'render:srv-1');
  await new Promise((r) => setTimeout(r, 70));
  configuredWorker.stop();
  const countAtStop = configuredCalls;
  assert.ok(countAtStop >= 2, `expected >= 2 ticks after error recovery, got ${countAtStop}`);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(configuredCalls, countAtStop);
});

test('runAdvisoryAgents claims and settles durable queue tasks across quota deferral and disabled states', async () => {
  const prevFreeAuth = process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED;
  process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED = 'true';
  try {
    const queries = [];
    const clockMs = Date.parse('2026-12-05T08:00:00.000Z');
    const exhaustedAgent = {
      ...sampleAgent,
      id: 16,
      quota_daily: 3,
      last_run_at: '2026-12-05T04:00:00.000Z',
      last_status: 'SUCCESS',
    };
    const mockQuery = async (sql, values = []) => {
      const s = String(sql);
      queries.push({ sql: s, values });
      if (s.includes('FROM public.ai_supervisor_settings')) {
        return { rows: [baseSettings] };
      }
      if (s.includes('FROM public.ai_provider_configs')) {
        return { rows: [freeVerifiedProvider] };
      }
      if (s.includes('FROM public.ai_advisory_agents')) {
        return { rows: [exhaustedAgent] };
      }
      if (s.includes('FROM public.ai_advisory_agent_runs')) {
        return { rows: [{ agent_id: 16, cnt: 3 }] };
      }
      if (s.includes('FROM public.ai_provider_usage')) {
        return { rows: [{ total_requests: 3 }] };
      }
      if (s.includes('INSERT INTO public.ai_advisory_tasks')) {
        return { rows: [{ id: 101 }], rowCount: 1 };
      }
      if (s.includes('FROM public.ai_advisory_tasks') && s.includes('COUNT(*)')) {
        return { rows: [{ count: 1 }] };
      }
      return { rows: [], rowCount: 1 };
    };

    const res = await runAdvisoryAgents({
      triggerSource: 'WORKER',
      env: {
        RENDER: 'true',
        RENDER_SERVICE_ID: 'srv-dc3ute6q1p3s73cdssl0',
        SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
        SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
      },
      hostname: 'render-srv',
      now: () => clockMs,
      queryFn: mockQuery,
    });
    assert.equal(res.ok, true);
    assert.equal(res.queuedAgents, 0);
    const deferredSql = queries.find((q) =>
      q.sql.includes('UPDATE public.ai_advisory_tasks') &&
      q.sql.includes("status='deferred'"),
    );
    assert.ok(deferredSql, 'exhausted agent tasks should be deferred until UTC midnight');
    assert.equal(deferredSql.values[1], '2026-12-06T00:00:00.000Z');
  } finally {
    if (prevFreeAuth === undefined) delete process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED;
    else process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED = prevFreeAuth;
  }
});
