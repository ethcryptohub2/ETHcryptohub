import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { PoolClient } from 'pg';
import * as db from '../db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;
import { decryptApiKey } from './key-encryption';
import { buildRuntimeProvider, type RuntimeProviderRow } from './provider-runtime-factory';
import {
  createDatabaseBackedAdvisoryRuntime,
  resolveRuntimeMaxCostRaw,
} from './database-runtime';
import type { GatewayProviderState, Provider } from './gateway';
import { normalizeProviderId } from './provider-id';
import {
  claimNextTask,
  computeTaskBackoffMs,
  countBacklog,
  enqueueAgentTask,
  expireStaleTasks,
  nextUtcMidnightIso,
  recoverAbandonedTasks,
  releaseDueDeferredTasks,
  settleAgentTasks,
  taskPriorityForRole,
  type AiTaskRow,
} from './task-queue';

export type AgentRow = {
  id: number;
  agent_name: string;
  agent_role: string;
  provider_id: number | string | null;
  priority: number;
  enabled: boolean;
  schedule_interval_seconds: number;
  quota_daily: number;
  last_run_at: Date | string | null;
  last_heartbeat_at: Date | string | null;
  last_status: string | null;
  last_error: string | null;
};

export type SupervisorControlRow = {
  emergency_stop: boolean;
  external_calls_enabled: boolean;
  execution_mode: 'SINGLE_PROVIDER' | 'AUTOMATIC_FAILOVER' | 'MULTI_AI_CONSENSUS';
  primary_provider_id: number | string | null;
  daily_request_limit: number;
  daily_token_limit: number;
  daily_spend_limit_usd: string;
  max_output_tokens: number;
  request_timeout_ms: number;
};

export type GlobalRuntimeGate = {
  allowed: boolean;
  reason: string;
  freeAllowed: boolean;
  paidAllowed: boolean;
};

export type AgentRuntimeOverview = {
  mode: 'AI_CONNECTED' | 'OFFLINE_CONFIGURATION';
  runtimeConnected: boolean;
  runtimeReason: string;
  agents: Array<{
    id: number;
    runsToday: number;
    runtimeStatus: 'CONNECTED' | 'QUOTA_EXHAUSTED' | 'DISABLED' | 'GATED' | 'NO_PROVIDER';
    runtimeReason: string;
  }>;
};

export type AgentRunSummary = {
  agentId: number;
  agentName: string;
  agentRole: string;
  status: 'SUCCESS' | 'FAILED' | 'SKIPPED_QUOTA' | 'SKIPPED_DISABLED' | 'UNAVAILABLE';
  providerId: number | null;
  providerType: string | null;
  modelName: string | null;
  responseMs: number;
  summary: string | null;
  error: string | null;
};

export type RunAdvisoryResult = {
  ok: boolean;
  status: number;
  gated: boolean;
  mode: 'AI_CONNECTED' | 'OFFLINE_CONFIGURATION' | 'BUSY';
  tickedAt: string;
  activeAgents: number;
  queuedAgents: number;
  executed: AgentRunSummary[];
  reason?: string;
  hostId?: string;
  heartbeatFenced?: boolean;
};

export const SUPERVISOR_HEARTBEAT_LEASE_TTL_MS = 180_000;
const SUPERVISOR_HEARTBEAT_KEY = 'ai_supervisor_heartbeat';
const SUPERVISOR_HOST_HEARTBEATS_KEY = 'ai_supervisor_host_heartbeats';
const SUPERVISOR_DISPATCH_LEASE_KEY = 'ai_supervisor_dispatch_lease';
const WORKER_PROCESS_INSTANCE_ID = randomUUID().slice(0, 8);

export type SupervisorRuntimeIdentity = {
  hostId: string;
  runtimePlatform: 'render' | 'vercel' | 'external';
  hostname: string;
  renderServiceId: string | null;
  renderInstanceId: string | null;
  workerInstanceId: string;
  deploymentGateEnabled: boolean;
};

export type SupervisorHeartbeatPayload = {
  lastTickAt: string;
  leaseExpiresAt?: string;
  triggerSource: 'ADMIN_MANUAL' | 'CRON' | 'WORKER';
  mode: 'AI_CONNECTED' | 'OFFLINE_CONFIGURATION';
  hostId: string;
  runtimePlatform: 'render' | 'vercel' | 'external';
  hostname: string;
  workerInstanceId: string;
  deploymentGateEnabled: boolean;
  activeAgents: number;
  queuedAgents: number;
  executedCount: number;
  successCount?: number;
  providerCount?: number;
  reason?: string;
};

let tickInFlight = false;

const AGENT_GUIDANCE: Record<string, string> = {
  'Market Scout': 'Scan recent DEMO market signal counts and freshness; summarize coverage gaps without trade execution.',
  'Market Structure Analyst': 'Review technical structure coverage on recent signals and flag missing evidence.',
  'Strategy Analyst': 'Evaluate reconciled DEMO trade win/loss sample sufficiency and risk-reward discipline.',
  'Signal Quality Supervisor': 'Assess signal quality approval status and stale-signal ratio in DEMO.',
  'Risk Guardian': 'Check unverified open DEMO stops and protection failures; highlight risk posture.',
  'Profit Protection': 'Review trailing stop / TP1 alignment on DEMO positions; advisory only.',
  'Financial Auditor': 'Audit closed vs reconciled DEMO trade counts and fee/P&L completeness.',
  'System Doctor': 'Assess worker heartbeat freshness, provider error rate, and runtime health.',
  'News Intelligence': 'Summarize readiness of market-sentiment inputs and signal freshness; advisory only.',
  'Social Media Agent': 'Review Square publishing queue health (queued/failed counts) without posting.',
  'Customer Support': 'Summarize overall platform health and incident notices for operators.',
  'Backtesting Analyst': 'Evaluate historical sample depth for backtesting qualification in DEMO.',
  'AI Supervisor': 'Synthesize overall advisory readiness across trades, signals, worker, and providers.',
};

function isProviderFreeVerified(provider: RuntimeProviderRow): boolean {
  return (
    provider.provider_type === 'OLLAMA' ||
    (provider.is_free_tier &&
      provider.free_eligibility_verified &&
      Number(provider.monthly_cost_limit_usd) === 0)
  );
}

function isProviderFundable(
  provider: RuntimeProviderRow,
  gate: { freeAllowed: boolean; paidAllowed: boolean },
): boolean {
  if (!provider.enabled || !provider.model_name.trim()) return false;
  if (provider.daily_request_limit < 1 || provider.daily_token_limit < provider.max_output_tokens) {
    return false;
  }
  if (isProviderFreeVerified(provider)) {
    return gate.freeAllowed;
  }
  return gate.paidAllowed && Number(provider.monthly_cost_limit_usd) > 0;
}

export function evaluateGlobalRuntimeGate(input: {
  settings: SupervisorControlRow | null;
  providers: readonly RuntimeProviderRow[];
  env?: Record<string, string | undefined>;
}): GlobalRuntimeGate {
  const env = input.env ?? process.env;
  const settings = input.settings;

  if (env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') {
    return {
      allowed: false,
      reason: 'Deployment gate SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED is disabled.',
      freeAllowed: false,
      paidAllowed: false,
    };
  }
  if (!settings) {
    return {
      allowed: false,
      reason: 'Global AI supervisor settings are unavailable.',
      freeAllowed: false,
      paidAllowed: false,
    };
  }
  if (settings.emergency_stop) {
    return {
      allowed: false,
      reason: 'Emergency Stop is active in Global AI Controls.',
      freeAllowed: false,
      paidAllowed: false,
    };
  }
  if (!settings.external_calls_enabled) {
    return {
      allowed: false,
      reason: 'External provider calls are disabled in Global AI Controls.',
      freeAllowed: false,
      paidAllowed: false,
    };
  }
  if (settings.daily_request_limit < 1 || settings.daily_token_limit < 1) {
    return {
      allowed: false,
      reason: 'Global daily request or token limit is 0.',
      freeAllowed: false,
      paidAllowed: false,
    };
  }

  const runtimeMaxCost = env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD?.trim() ?? '';
  const freeAllowed = env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true';
  const spendLimit = Number(settings.daily_spend_limit_usd);
  const paidAllowed =
    runtimeMaxCost !== '0.0000' &&
    env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true' &&
    Number.isFinite(spendLimit) &&
    spendLimit > 0;

  const eligible = input.providers.some((p) =>
    isProviderFundable(p, { freeAllowed, paidAllowed }),
  );

  if (!eligible) {
    return {
      allowed: false,
      reason: paidAllowed || freeAllowed
        ? 'No enabled provider meets model, quota, and spend cap requirements.'
        : 'Neither free-use nor paid-call authorization with positive spend limit permits dispatch.',
      freeAllowed,
      paidAllowed,
    };
  }

  return {
    allowed: true,
    reason: 'External AI advisory runtime connected.',
    freeAllowed,
    paidAllowed,
  };
}

export function computeAgentRuntimeOverview(input: {
  settings: SupervisorControlRow | null;
  providers: readonly RuntimeProviderRow[];
  agents: readonly AgentRow[];
  runsTodayByAgent: Map<number, number>;
  env?: Record<string, string | undefined>;
}): AgentRuntimeOverview {
  const gate = evaluateGlobalRuntimeGate({
    settings: input.settings,
    providers: input.providers,
    env: input.env,
  });

  const eligibleProviders = input.providers.filter((p) =>
    isProviderFundable(p, { freeAllowed: gate.freeAllowed, paidAllowed: gate.paidAllowed }),
  );
  const eligibleIds = new Set(eligibleProviders.map((p) => normalizeProviderId(p.id)));
  const failoverMode = input.settings?.execution_mode !== 'SINGLE_PROVIDER';

  const agents = input.agents.map((agent) => {
    const runsToday = input.runsTodayByAgent.get(agent.id) ?? 0;
    if (!agent.enabled) {
      return {
        id: agent.id,
        runsToday,
        runtimeStatus: 'DISABLED' as const,
        runtimeReason: 'Agent is disabled.',
      };
    }
    if (!gate.allowed) {
      return {
        id: agent.id,
        runsToday,
        runtimeStatus: 'GATED' as const,
        runtimeReason: gate.reason,
      };
    }
    if (agent.quota_daily <= 0 || runsToday >= agent.quota_daily) {
      return {
        id: agent.id,
        runsToday,
        runtimeStatus: 'QUOTA_EXHAUSTED' as const,
        runtimeReason: `Daily quota ${runsToday}/${agent.quota_daily} reached.`,
      };
    }

    let assignedEligible = false;
    if (agent.provider_id !== null && agent.provider_id !== undefined) {
      try {
        assignedEligible = eligibleIds.has(normalizeProviderId(agent.provider_id));
      } catch {
        assignedEligible = false;
      }
    }

    const hasRoutableProvider = assignedEligible || (failoverMode && eligibleIds.size > 0);
    if (!hasRoutableProvider) {
      return {
        id: agent.id,
        runsToday,
        runtimeStatus: 'NO_PROVIDER' as const,
        runtimeReason: 'Assigned provider is unavailable or disabled.',
      };
    }

    return {
      id: agent.id,
      runsToday,
      runtimeStatus: 'CONNECTED' as const,
      runtimeReason: assignedEligible ? 'Assigned provider active.' : 'Failover provider active.',
    };
  });

  return {
    mode: gate.allowed ? 'AI_CONNECTED' : 'OFFLINE_CONFIGURATION',
    runtimeConnected: gate.allowed,
    runtimeReason: gate.reason,
    agents,
  };
}

export function resolveSupervisorRuntimeIdentity(
  env: Record<string, string | undefined> = process.env,
  options: {
    hostname?: string;
    pid?: number;
    instanceUuid?: string;
  } = {},
): SupervisorRuntimeIdentity {
  const hostname = (options.hostname ?? os.hostname() ?? 'unknown-host').trim() || 'unknown-host';
  const pid = options.pid ?? process.pid;
  const instanceUuid = options.instanceUuid ?? WORKER_PROCESS_INSTANCE_ID;
  const renderServiceId = env.RENDER_SERVICE_ID?.trim() || null;
  const renderInstanceId = env.RENDER_INSTANCE_ID?.trim() || null;
  const isRender = env.RENDER === 'true' || Boolean(renderServiceId);
  const runtimePlatform: SupervisorRuntimeIdentity['runtimePlatform'] = isRender
    ? 'render'
    : env.VERCEL === '1'
      ? 'vercel'
      : 'external';
  const explicitHostId = env.AI_SUPERVISOR_HOST_ID?.trim();
  const hostId = explicitHostId
    || (renderServiceId
      ? `render:${renderServiceId}`
      : isRender
        ? `render:${hostname}`
        : env.VERCEL === '1'
          ? `vercel:${env.VERCEL_REGION?.trim() || hostname}`
          : `external:${hostname}`);
  const instanceToken = renderInstanceId ?? `pid-${pid}`;

  return {
    hostId,
    runtimePlatform,
    hostname,
    renderServiceId,
    renderInstanceId,
    workerInstanceId: `${hostId}:${instanceToken}:${instanceUuid}`,
    deploymentGateEnabled: env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
  };
}

export function shouldOverwriteSupervisorHeartbeat(
  existing: Partial<SupervisorHeartbeatPayload> | null | undefined,
  incoming: SupervisorHeartbeatPayload,
  nowMs = Date.now(),
): { overwrite: boolean; reason: string } {
  if (incoming.mode === 'AI_CONNECTED' && !incoming.deploymentGateEnabled) {
    return { overwrite: false, reason: 'FENCED_UNCONFIGURED_AI_CONNECTED_HOST' };
  }
  if (!existing || typeof existing !== 'object') {
    return { overwrite: true, reason: 'NO_EXISTING_HEARTBEAT' };
  }

  const sameHost = Boolean(existing.hostId && incoming.hostId && existing.hostId === incoming.hostId);
  const sameWorker = existing.workerInstanceId && incoming.workerInstanceId
    ? existing.workerInstanceId === incoming.workerInstanceId
    : sameHost;
  const leaseExpiresMs = typeof existing.leaseExpiresAt === 'string'
    ? Date.parse(existing.leaseExpiresAt)
    : Number.NaN;
  const lastTickMs = typeof existing.lastTickAt === 'string'
    ? Date.parse(existing.lastTickAt)
    : Number.NaN;
  const existingLeaseFresh = Number.isFinite(leaseExpiresMs)
    ? nowMs < leaseExpiresMs
    : Number.isFinite(lastTickMs)
      ? nowMs - lastTickMs < SUPERVISOR_HEARTBEAT_LEASE_TTL_MS
      : false;

  if (incoming.mode === 'AI_CONNECTED') {
    if (existing.mode !== 'AI_CONNECTED') {
      return { overwrite: true, reason: 'UPGRADE_TO_AI_CONNECTED' };
    }
    if (!existing.hostId) {
      return { overwrite: true, reason: 'CLAIM_LEGACY_HEARTBEAT' };
    }
    if (sameWorker) {
      return { overwrite: true, reason: 'SAME_WORKER_RENEWAL' };
    }
    if (!existingLeaseFresh) {
      return { overwrite: true, reason: 'EXPIRED_LEASE_TAKEOVER' };
    }
    return { overwrite: false, reason: 'OTHER_HOST_LEASE_ACTIVE' };
  }

  if (existing.mode !== 'AI_CONNECTED') {
    return { overwrite: true, reason: 'OFFLINE_UPDATE' };
  }
  if (sameHost) {
    return { overwrite: true, reason: 'ACTIVE_HOST_TRANSITIONED_OFFLINE' };
  }
  if (existingLeaseFresh) {
    return { overwrite: false, reason: 'FENCED_BY_ACTIVE_AI_CONNECTED_LEASE' };
  }
  if (!incoming.deploymentGateEnabled) {
    return { overwrite: false, reason: 'FENCED_UNCONFIGURED_SECONDARY_HOST' };
  }
  return { overwrite: true, reason: 'EXPIRED_LEASE_OFFLINE_TAKEOVER' };
}

export async function persistSupervisorHeartbeat(
  payload: SupervisorHeartbeatPayload,
  deps: { queryFn?: typeof query } = {},
): Promise<{ updated: boolean; fenced: boolean }> {
  const dbQuery = deps.queryFn ?? query;
  if (payload.mode === 'AI_CONNECTED' && !payload.deploymentGateEnabled) {
    return { updated: false, fenced: true };
  }
  try {
    const serialized = JSON.stringify(payload);
    // Record per-host heartbeat independently so secondary/fenced workers remain observable without clobbering primary state.
    try {
      await dbQuery(
        `INSERT INTO public.app_settings (key, value_json, updated_at)
         VALUES ($1, jsonb_build_object($2::text, $3::jsonb), NOW())
         ON CONFLICT (key) DO UPDATE SET
           value_json = (
             SELECT COALESCE(jsonb_object_agg(kv.key, kv.value), '{}'::jsonb)
               FROM jsonb_each(
                 CASE
                   WHEN jsonb_typeof(public.app_settings.value_json) = 'object'
                     THEN public.app_settings.value_json
                   ELSE '{}'::jsonb
                 END
               ) kv
              WHERE kv.key <> $2
                AND CASE
                      WHEN COALESCE(kv.value->>'lastTickAt', '') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                        THEN (kv.value->>'lastTickAt')::timestamptz > NOW() - INTERVAL '24 hours'
                      ELSE FALSE
                    END
           ) || jsonb_build_object($2::text, $3::jsonb),
           updated_at = NOW()`,
        [SUPERVISOR_HOST_HEARTBEATS_KEY, payload.hostId, serialized],
      );
    } catch (error) {
      console.error(
        '[ai-supervisor-host-heartbeat]',
        error instanceof Error ? error.message : 'UNKNOWN',
      );
    }

    const res = await dbQuery<{ value_json: unknown }>(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         updated_at = NOW()
       WHERE (
         EXCLUDED.value_json->>'mode' = 'AI_CONNECTED'
         AND COALESCE((EXCLUDED.value_json->>'deploymentGateEnabled')::boolean, false) = TRUE
         AND (
           COALESCE(public.app_settings.value_json->>'mode', '') <> 'AI_CONNECTED'
           OR NULLIF(public.app_settings.value_json->>'hostId', '') IS NULL
           OR (
             COALESCE(public.app_settings.value_json->>'workerInstanceId', '') <> ''
             AND public.app_settings.value_json->>'workerInstanceId' = EXCLUDED.value_json->>'workerInstanceId'
           )
           OR (
             COALESCE(public.app_settings.value_json->>'workerInstanceId', '') = ''
             AND public.app_settings.value_json->>'hostId' = EXCLUDED.value_json->>'hostId'
           )
           OR CASE
                WHEN COALESCE(public.app_settings.value_json->>'leaseExpiresAt', '') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                  THEN (public.app_settings.value_json->>'leaseExpiresAt')::timestamptz <= NOW()
                WHEN COALESCE(public.app_settings.value_json->>'lastTickAt', '') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                  THEN (public.app_settings.value_json->>'lastTickAt')::timestamptz + ($3::int * INTERVAL '1 millisecond') <= NOW()
                ELSE TRUE
              END
         )
       ) OR (
         EXCLUDED.value_json->>'mode' <> 'AI_CONNECTED'
         AND (
           COALESCE(public.app_settings.value_json->>'mode', '') <> 'AI_CONNECTED'
           OR (
             NULLIF(public.app_settings.value_json->>'hostId', '') IS NOT NULL
             AND public.app_settings.value_json->>'hostId' = EXCLUDED.value_json->>'hostId'
           )
           OR (
             COALESCE((EXCLUDED.value_json->>'deploymentGateEnabled')::boolean, false) = TRUE
             AND CASE
                   WHEN COALESCE(public.app_settings.value_json->>'leaseExpiresAt', '') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                     THEN (public.app_settings.value_json->>'leaseExpiresAt')::timestamptz <= NOW()
                   WHEN COALESCE(public.app_settings.value_json->>'lastTickAt', '') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                     THEN (public.app_settings.value_json->>'lastTickAt')::timestamptz + ($3::int * INTERVAL '1 millisecond') <= NOW()
                   ELSE TRUE
                 END
           )
         )
       )
       RETURNING value_json`,
      [SUPERVISOR_HEARTBEAT_KEY, serialized, SUPERVISOR_HEARTBEAT_LEASE_TTL_MS],
    );
    const updated = (res.rows?.length ?? 0) > 0;
    return { updated, fenced: !updated };
  } catch (err) {
    console.error('[ai-supervisor-heartbeat]', err instanceof Error ? err.message : 'UNKNOWN');
    return { updated: false, fenced: false };
  }
}

export async function acquireSupervisorDispatchLease(
  input: {
    hostId: string;
    workerInstanceId: string;
    triggerSource: 'ADMIN_MANUAL' | 'CRON' | 'WORKER';
    ttlMs: number;
  },
  deps: { queryFn?: typeof query } = {},
): Promise<boolean> {
  const dbQuery = deps.queryFn ?? query;
  const result = await dbQuery<{ key: string }>(
    `INSERT INTO public.app_settings (key, value_json, updated_at)
     VALUES (
       $1,
       jsonb_build_object(
         'hostId', $2::text,
         'workerInstanceId', $3::text,
         'triggerSource', $4::text,
         'leaseExpiresAt', NOW() + ($5::int * INTERVAL '1 millisecond')
       ),
       NOW()
     )
     ON CONFLICT (key) DO UPDATE SET
       value_json = EXCLUDED.value_json,
       updated_at = NOW()
     WHERE CASE
       WHEN COALESCE(public.app_settings.value_json->>'leaseExpiresAt', '') ~ '^\\d{4}-\\d{2}-\\d{2}T'
         THEN (public.app_settings.value_json->>'leaseExpiresAt')::timestamptz <= NOW()
       ELSE TRUE
     END
     RETURNING key`,
    [
      SUPERVISOR_DISPATCH_LEASE_KEY,
      input.hostId,
      input.workerInstanceId,
      input.triggerSource,
      input.ttlMs,
    ],
  );
  return (result.rows?.length ?? 0) > 0;
}

export async function releaseSupervisorDispatchLease(
  workerInstanceId: string,
  deps: { queryFn?: typeof query } = {},
): Promise<boolean> {
  const dbQuery = deps.queryFn ?? query;
  const result = await dbQuery<{ key: string }>(
    `DELETE FROM public.app_settings
      WHERE key = $1 AND value_json->>'workerInstanceId' = $2
      RETURNING key`,
    [SUPERVISOR_DISPATCH_LEASE_KEY, workerInstanceId],
  );
  return (result.rows?.length ?? 0) > 0;
}

async function collectAdvisoryTelemetry() {
  const [tradeRes, workerRes, signalRes, squareRes, usageRes] = await Promise.all([
    query<{
      closed_count: number;
      reconciled_count: number;
      active_unprotected: number;
    }>(`
      SELECT
        COUNT(*) FILTER (WHERE execution_status = 'CLOSED')::int AS closed_count,
        COUNT(*) FILTER (WHERE execution_status = 'CLOSED' AND reconciliation_status = 'RECONCILED' AND net_realized_pnl IS NOT NULL)::int AS reconciled_count,
        COUNT(*) FILTER (
          WHERE closed_at IS NULL
            AND execution_status IN ('OPEN', 'PROTECTED', 'PROTECTION_FAILED')
            AND (sl_order_id IS NULL OR protection_status IS NULL OR protection_status NOT IN ('PROTECTED', 'TRAILING'))
        )::int AS active_unprotected
      FROM public.trade_executions
      WHERE environment = 'DEMO' AND exchange = 'BINANCE'
    `).catch(() => ({ rows: [{ closed_count: 0, reconciled_count: 0, active_unprotected: 0 }] })),
    query<{ heartbeat: string | null }>(`
      SELECT value_json->>'heartbeatAt' AS heartbeat
      FROM public.app_settings WHERE key = 'demo_worker_lease'
    `).catch(() => ({ rows: [{ heartbeat: null }] })),
    query<{ total_recent: number; stale_recent: number }>(`
      WITH recent AS (
        SELECT status, expires_at, entry_expires_at
        FROM public.market_signals
        ORDER BY generated_at DESC, id DESC LIMIT 100
      )
      SELECT
        COUNT(*)::int AS total_recent,
        COUNT(*) FILTER (WHERE COALESCE(entry_expires_at, expires_at) < NOW() OR status IN ('EXPIRED','MISSED','AMBIGUOUS','ENTRY_INVALIDATED'))::int AS stale_recent
      FROM recent
    `).catch(() => ({ rows: [{ total_recent: 0, stale_recent: 0 }] })),
    query<{ queued: number; failed: number }>(`
      WITH recent AS (
        SELECT status FROM public.square_post_queue ORDER BY created_at DESC, id DESC LIMIT 100
      )
      SELECT
        COUNT(*)::int AS queued,
        COUNT(*) FILTER (WHERE status IN ('FAILED', 'UNKNOWN_SUBMISSION_OUTCOME'))::int AS failed
      FROM recent
    `).catch(() => ({ rows: [{ queued: 0, failed: 0 }] })),
    query<{ reqs_today: number; ok_today: number; failed_today: number }>(`
      SELECT
        COALESCE(SUM(requests_total), 0)::int AS reqs_today,
        COALESCE(SUM(requests_ok), 0)::int AS ok_today,
        COALESCE(SUM(requests_failed), 0)::int AS failed_today
      FROM public.ai_provider_usage
      WHERE period_hour >= date_trunc('day', NOW(), 'UTC')
    `).catch(() => ({ rows: [{ reqs_today: 0, ok_today: 0, failed_today: 0 }] })),
  ]);

  const t = tradeRes.rows[0] ?? { closed_count: 0, reconciled_count: 0, active_unprotected: 0 };
  const s = signalRes.rows[0] ?? { total_recent: 0, stale_recent: 0 };
  const q = squareRes.rows[0] ?? { queued: 0, failed: 0 };
  const u = usageRes.rows[0] ?? { reqs_today: 0, ok_today: 0, failed_today: 0 };
  const heartbeat = workerRes.rows[0]?.heartbeat ?? null;

  return {
    environment: 'DEMO',
    advisoryOnly: true,
    noTradingAuthority: true,
    demoTrades: {
      closed: t.closed_count,
      reconciled: t.reconciled_count,
      activeUnprotected: t.active_unprotected,
    },
    signals: {
      recentSample: s.total_recent,
      staleCount: s.stale_recent,
    },
    squareQueue: {
      recent: q.queued,
      failed: q.failed,
    },
    workerHeartbeatAt: heartbeat,
    aiUsageToday: u,
  };
}

function buildOrderedProvidersForAgent(
  agent: AgentRow,
  primaryProviderId: number | null,
  mode: SupervisorControlRow['execution_mode'],
  providers: readonly Provider[],
): Provider[] {
  const ordered: Provider[] = [];
  const seen = new Set<number>();

  const pushIfValid = (id: number | null) => {
    if (id === null) return;
    const match = providers.find((p) => p.configurationId === id);
    if (match && match.configurationId !== undefined && !seen.has(match.configurationId)) {
      seen.add(match.configurationId);
      ordered.push({ ...match, priority: ordered.length + 1 });
    }
  };

  let assignedId: number | null = null;
  if (agent.provider_id !== null && agent.provider_id !== undefined) {
    try {
      assignedId = normalizeProviderId(agent.provider_id);
    } catch {
      assignedId = null;
    }
  }

  pushIfValid(assignedId);
  pushIfValid(primaryProviderId);

  if (mode !== 'SINGLE_PROVIDER') {
    for (const p of providers) {
      if (p.configurationId !== undefined && !seen.has(p.configurationId)) {
        seen.add(p.configurationId);
        ordered.push({ ...p, priority: ordered.length + 1 });
      }
    }
  }

  return ordered;
}

async function executeSingleAgent(
  agent: AgentRow,
  settings: SupervisorControlRow,
  providers: readonly Provider[],
  telemetry: Awaited<ReturnType<typeof collectAdvisoryTelemetry>>,
  sharedStates?: Map<string, GatewayProviderState>,
): Promise<AgentRunSummary> {
  const startedAtMs = Date.now();
  if (!agent.enabled) {
    return {
      agentId: agent.id,
      agentName: agent.agent_name,
      agentRole: agent.agent_role,
      status: 'SKIPPED_DISABLED',
      providerId: null,
      providerType: null,
      modelName: null,
      responseMs: 0,
      summary: null,
      error: 'Agent is disabled.',
    };
  }

  const runsTodayRes = await query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM public.ai_advisory_agent_runs
      WHERE agent_id = $1
        AND started_at >= date_trunc('day', NOW(), 'UTC')
        AND status IN ('OK', 'SUCCESS', 'CACHE_HIT')`,
    [agent.id],
  );
  const runsToday = runsTodayRes.rows[0]?.count ?? 0;
  if (agent.quota_daily <= 0 || runsToday >= agent.quota_daily) {
    await query(
      `UPDATE public.ai_advisory_agents
          SET last_heartbeat_at = NOW(),
              last_status = 'QUOTA_EXHAUSTED',
              last_error = 'Daily advisory quota reached.'
        WHERE id = $1`,
      [agent.id],
    );
    return {
      agentId: agent.id,
      agentName: agent.agent_name,
      agentRole: agent.agent_role,
      status: 'SKIPPED_QUOTA',
      providerId: null,
      providerType: null,
      modelName: null,
      responseMs: 0,
      summary: null,
      error: 'Daily advisory quota reached.',
    };
  }

  const primaryId = settings.primary_provider_id !== null && settings.primary_provider_id !== undefined
    ? Number(settings.primary_provider_id)
    : null;
  const candidateProviders = buildOrderedProvidersForAgent(
    agent,
    primaryId,
    settings.execution_mode,
    providers,
  );

  if (!candidateProviders.length) {
    const err = 'No enabled, funded runtime provider available.';
    await query(
      `UPDATE public.ai_advisory_agents
          SET last_heartbeat_at = NOW(),
              last_status = 'UNAVAILABLE',
              last_error = $2
        WHERE id = $1`,
      [agent.id, err],
    );
    return {
      agentId: agent.id,
      agentName: agent.agent_name,
      agentRole: agent.agent_role,
      status: 'UNAVAILABLE',
      providerId: null,
      providerType: null,
      modelName: null,
      responseMs: 0,
      summary: null,
      error: err,
    };
  }

  const guidance = AGENT_GUIDANCE[agent.agent_name] ?? `Provide concise advisory status for role ${agent.agent_role}.`;
  const prompt = JSON.stringify({
    agent: agent.agent_name,
    role: agent.agent_role,
    instruction: `${guidance} Respond in 1-2 concise plain-text sentences (max 300 chars). Advisory only; no trading orders.`,
    telemetry,
  });

  const runtime = createDatabaseBackedAdvisoryRuntime(candidateProviders, {
    agentRole: agent.agent_role,
    executionMode: settings.execution_mode,
    dailySpendLimitUsd: settings.daily_spend_limit_usd,
    sharedStates,
  });

  let selectedProviderId: number | null = null;
  let selectedProviderType: string | null = null;
  let selectedModel: string | null = null;
  let summary: string | null = null;
  let errorMsg: string | null = null;
  let status: AgentRunSummary['status'] = 'FAILED';

  try {
    const analysis = await runtime.analyze(prompt, (raw) => {
      if (typeof raw !== 'string' || !raw.trim()) {
        throw new Error('Empty advisory response');
      }
      return raw.replace(/\s+/g, ' ').trim().slice(0, 500);
    });

    if (analysis.status === 'OK') {
      status = 'SUCCESS';
      selectedProviderId = analysis.configurationId ?? null;
      selectedProviderType = analysis.provider;
      selectedModel = analysis.model;
      summary = analysis.value;
    } else {
      status = 'UNAVAILABLE';
      const attemptSummary = analysis.attempts
        .map((a) => `${a.provider}:${a.failure}`)
        .join(', ');
      errorMsg = (attemptSummary || analysis.status).slice(0, 180);
    }
  } catch (err) {
    status = 'FAILED';
    errorMsg = (err instanceof Error ? err.message : 'Agent execution error').slice(0, 180);
  }

  const responseMs = Math.max(0, Date.now() - startedAtMs);

  const db = await pool().connect();
  try {
    await db.query(
      `INSERT INTO public.ai_advisory_agent_runs
         (agent_id, provider_id, status, model_name, response_ms, sanitized_error, started_at, completed_at, payload)
       VALUES ($1, $2, $3, $4, $5, $6, NOW() - ($5::int * INTERVAL '1 millisecond'), NOW(), $7::jsonb)`,
      [
        agent.id,
        selectedProviderId,
        status,
        selectedModel,
        responseMs,
        errorMsg,
        JSON.stringify({
          agentRole: agent.agent_role,
          providerType: selectedProviderType,
          summary: summary ?? undefined,
        }),
      ],
    );

    await db.query(
      `UPDATE public.ai_advisory_agents
          SET last_run_at = NOW(),
              last_heartbeat_at = NOW(),
              last_status = $2,
              last_error = $3
        WHERE id = $1`,
      [agent.id, status, errorMsg],
    );
  } finally {
    db.release();
  }

  return {
    agentId: agent.id,
    agentName: agent.agent_name,
    agentRole: agent.agent_role,
    status,
    providerId: selectedProviderId,
    providerType: selectedProviderType,
    modelName: selectedModel,
    responseMs,
    summary,
    error: errorMsg,
  };
}

export function selectDueAdvisoryAgents(input: {
  agents: readonly AgentRow[];
  runsTodayByAgent: ReadonlyMap<number, number>;
  nowMs: number;
  maxBatch: number;
  agentId?: number | null;
  forceRun?: boolean;
  failureBackoffByAgent?: ReadonlyMap<number, number>;
}): {
  queued: AgentRow[];
  newlyExhaustedIds: number[];
} {
  const newlyExhaustedIds = input.agents
    .filter((agent) => {
      if (!agent.enabled) return false;
      const runsToday = input.runsTodayByAgent.get(agent.id) ?? 0;
      const exhausted = agent.quota_daily <= 0 || runsToday >= agent.quota_daily;
      return exhausted && agent.last_status !== 'QUOTA_EXHAUSTED';
    })
    .map((agent) => agent.id);

  if (input.agentId) {
    return {
      queued: input.agents.filter((a) => a.id === input.agentId),
      newlyExhaustedIds,
    };
  }

  const hasRemainingQuota = (agent: AgentRow) => {
    const runsToday = input.runsTodayByAgent.get(agent.id) ?? 0;
    return agent.quota_daily > 0 && runsToday < agent.quota_daily;
  };

  if (input.forceRun) {
    return {
      queued: input.agents
        .filter((a) => a.enabled && hasRemainingQuota(a))
        .slice(0, input.maxBatch),
      newlyExhaustedIds,
    };
  }

  const due = input.agents.filter((a) => {
    if (!a.enabled || !hasRemainingQuota(a)) return false;
    if (!a.last_run_at) return true;
    const lastMs = a.last_run_at instanceof Date
      ? a.last_run_at.getTime()
      : Date.parse(String(a.last_run_at));
    if (!Number.isFinite(lastMs)) return true;
    // Bounded exponential backoff for failed/unavailable agents: repeated failures
    // defer dispatch without a new queue or unbounded retries. Manual forceRun
    // bypasses this filter above.
    if (a.last_status === 'FAILED' || a.last_status === 'UNAVAILABLE') {
      const backoffMs = input.failureBackoffByAgent?.get(a.id) ?? 0;
      if (backoffMs > 0 && input.nowMs - lastMs < backoffMs) return false;
    }
    return input.nowMs - lastMs >= a.schedule_interval_seconds * 1000;
  });

  // Order oldest-run-first so higher-ID agents cannot be starved when maxBatch < due.length.
  due.sort((a, b) => {
    const aMs = a.last_run_at
      ? (a.last_run_at instanceof Date ? a.last_run_at.getTime() : Date.parse(String(a.last_run_at)))
      : 0;
    const bMs = b.last_run_at
      ? (b.last_run_at instanceof Date ? b.last_run_at.getTime() : Date.parse(String(b.last_run_at)))
      : 0;
    const safeA = Number.isFinite(aMs) ? aMs : 0;
    const safeB = Number.isFinite(bMs) ? bMs : 0;
    return safeA - safeB || a.priority - b.priority || a.id - b.id;
  });

  return {
    queued: due.slice(0, input.maxBatch),
    newlyExhaustedIds,
  };
}

export async function runAdvisoryAgents(options: {
  agentId?: number | null;
  triggerSource?: 'ADMIN_MANUAL' | 'CRON' | 'WORKER';
  forceRun?: boolean;
  limit?: number;
  env?: Record<string, string | undefined>;
  hostname?: string;
  now?: () => number;
  queryFn?: typeof query;
} = {}): Promise<RunAdvisoryResult> {
  const nowFn = options.now ?? Date.now;
  const nowMs = nowFn();
  const tickedAt = new Date(nowMs).toISOString();
  const env = options.env ?? process.env;
  const dbQuery = options.queryFn ?? query;
  const identity = resolveSupervisorRuntimeIdentity(env, { hostname: options.hostname });
  const triggerSource = options.triggerSource ?? 'ADMIN_MANUAL';

  if (tickInFlight) {
    return {
      ok: false,
      status: 409,
      gated: false,
      mode: 'BUSY',
      tickedAt,
      activeAgents: 0,
      queuedAgents: 0,
      executed: [],
      reason: 'An agent scheduler cycle is already running.',
      hostId: identity.hostId,
    };
  }

  tickInFlight = true;
  let dispatchLeaseAcquired = false;
  try {
    const [settingsRes, providerRowsRes, agentRowsRes, runsTodayRes, globalUsageRes, recentFailuresRes] = await Promise.all([
      dbQuery<SupervisorControlRow>(
        `SELECT emergency_stop, external_calls_enabled, execution_mode,
                primary_provider_id, daily_request_limit, daily_token_limit,
                daily_spend_limit_usd, max_output_tokens, request_timeout_ms
           FROM public.ai_supervisor_settings
          WHERE singleton_id = TRUE`,
      ),
      dbQuery<RuntimeProviderRow & { api_key_encrypted?: string }>(
        `SELECT id, provider_type, api_base_url, api_key_encrypted, model_name, api_version,
                enabled, priority, timeout_ms, cooldown_ms, failures_before_open,
                daily_request_limit, daily_token_limit, is_free_tier,
                free_eligibility_verified, monthly_cost_limit_usd, max_output_tokens
           FROM public.ai_provider_configs
          WHERE enabled = TRUE
          ORDER BY priority ASC, id ASC
          LIMIT 10`,
      ),
      dbQuery<AgentRow>(
        `SELECT id, agent_name, agent_role, provider_id, priority, enabled,
                schedule_interval_seconds, quota_daily,
                last_run_at, last_heartbeat_at, last_status, last_error
           FROM public.ai_advisory_agents
          ORDER BY priority ASC, id ASC`,
      ),
      dbQuery<{ agent_id: number; cnt: number }>(
        `SELECT agent_id, COUNT(*)::int AS cnt
           FROM public.ai_advisory_agent_runs
          WHERE started_at >= date_trunc('day', NOW(), 'UTC')
            AND status IN ('OK', 'SUCCESS', 'CACHE_HIT')
          GROUP BY agent_id`,
      ),
      dbQuery<{ total_requests: number }>(
        `SELECT COALESCE(SUM(requests_total), 0)::int AS total_requests
           FROM public.ai_provider_usage
          WHERE period_hour >= date_trunc('day', NOW(), 'UTC')`,
      ),
      dbQuery<{ agent_id: number; failures: number }>(
        `SELECT agent_id, COUNT(*)::int AS failures
           FROM (
             SELECT agent_id, status,
                    ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY started_at DESC, id DESC) AS rn
               FROM public.ai_advisory_agent_runs
              WHERE started_at >= NOW() - INTERVAL '6 hours'
           ) recent
          WHERE rn <= 5 AND status IN ('FAILED', 'UNAVAILABLE')
          GROUP BY agent_id`,
      ),
    ]);

    const settings = settingsRes.rows[0] ?? null;
    const agents = agentRowsRes.rows;
    const activeAgents = agents.filter((a) => a.enabled).length;

    const gate = evaluateGlobalRuntimeGate({
      settings,
      providers: providerRowsRes.rows,
      env,
    });

    if (!gate.allowed || !settings) {
      const hb = await persistSupervisorHeartbeat({
        lastTickAt: tickedAt,
        triggerSource,
        mode: 'OFFLINE_CONFIGURATION',
        hostId: identity.hostId,
        runtimePlatform: identity.runtimePlatform,
        hostname: identity.hostname,
        workerInstanceId: identity.workerInstanceId,
        deploymentGateEnabled: identity.deploymentGateEnabled,
        activeAgents,
        queuedAgents: 0,
        executedCount: 0,
        reason: gate.reason,
      }, { queryFn: dbQuery });
      return {
        ok: false,
        status: 403,
        gated: true,
        mode: 'OFFLINE_CONFIGURATION',
        tickedAt,
        activeAgents,
        queuedAgents: 0,
        executed: [],
        reason: gate.reason,
        hostId: identity.hostId,
        heartbeatFenced: hb.fenced,
      };
    }

    const rawCost = options.env
      ? (() => {
          const configured = env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD?.trim() ?? '';
          if (configured === '0.0000') return '0.0000';
          const spendLimit = Number(settings.daily_spend_limit_usd);
          const spendLimitAllowed = Number.isFinite(spendLimit) && spendLimit > 0;
          if (spendLimitAllowed && env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true') {
            if (configured) return configured;
            const testCap = env.SMARTEXIT_AI_TEST_MAX_COST_USD?.trim() ?? '';
            return testCap && testCap !== '0.0000' ? testCap : '0.0100';
          }
          return env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true' ? '0.0000' : '';
        })()
      : resolveRuntimeMaxCostRaw({
          dailySpendLimitUsd: settings.daily_spend_limit_usd,
        });
    const providers: Provider[] = [];
    for (const row of providerRowsRes.rows) {
      const encrypted = row.api_key_encrypted ?? '';
      try {
        const apiKey = encrypted ? decryptApiKey(encrypted) : '';
        const built = buildRuntimeProvider(row, apiKey, rawCost, {
          enabled: () => env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
          allowPaid: gate.paidAllowed,
          freeUseAuthorized: env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
          maxOutputTokens: settings.max_output_tokens,
          timeoutMs: settings.request_timeout_ms,
        });
        if (built) providers.push(built);
      } catch {
        // Skip invalid or un-decryptable provider cleanly
      }
    }

    if (!providers.length) {
      const reason = 'No runtime provider could be initialized.';
      const hb = await persistSupervisorHeartbeat({
        lastTickAt: tickedAt,
        triggerSource,
        mode: 'OFFLINE_CONFIGURATION',
        hostId: identity.hostId,
        runtimePlatform: identity.runtimePlatform,
        hostname: identity.hostname,
        workerInstanceId: identity.workerInstanceId,
        deploymentGateEnabled: identity.deploymentGateEnabled,
        activeAgents,
        queuedAgents: 0,
        executedCount: 0,
        reason,
      }, { queryFn: dbQuery });
      return {
        ok: false,
        status: 403,
        gated: true,
        mode: 'OFFLINE_CONFIGURATION',
        tickedAt,
        activeAgents,
        queuedAgents: 0,
        executed: [],
        reason,
        hostId: identity.hostId,
        heartbeatFenced: hb.fenced,
      };
    }

    await dbQuery(
      `UPDATE public.ai_advisory_agents
          SET last_heartbeat_at = NOW()
        WHERE enabled = TRUE`,
    );

    const selectionNowMs = nowFn();
    // Durable task queue (best-effort; migration may not be applied in every env).
    let queueState: { recovered: number; expired: number; released: number; enqueued: number; deduped: number; rejected: number; backlog: number } | null = null;
    const taskKeyForAgent = (agent: AgentRow, nowMsValue: number) => {
      const intervalSec = Math.max(60, agent.schedule_interval_seconds);
      const slotMs = Math.floor(nowMsValue / (intervalSec * 1000)) * intervalSec * 1000;
      return `agent:${agent.id}:slot:${new Date(slotMs).toISOString()}`;
    };
    try {
      const recovered = await recoverAbandonedTasks(dbQuery);
      const expired = await expireStaleTasks(dbQuery, new Date(nowFn()).toISOString());
      const released = await releaseDueDeferredTasks(dbQuery);
      let enqueued = 0;
      let deduped = 0;
      let rejected = 0;
      const marketEvidenceRoles = new Set(['MARKET_SENTIMENT', 'TECHNICAL_REVIEW', 'STRATEGY_ANALYST', 'STRATEGY_PERFORMANCE', 'RISK_ASSESSMENT', 'TRADE_GUARDIAN']);
      for (const agent of agents.filter((a) => a.enabled)) {
        const taskKey = taskKeyForAgent(agent, selectionNowMs);
        // Trading-intelligence tasks require fresh evidence metadata; non-market monitoring
        // tasks must not be discarded by market-evidence staleness.
        const lastRunMs = agent.last_run_at ? new Date(agent.last_run_at).getTime() : NaN;
        const maxAgeSec = Math.max(agent.schedule_interval_seconds * 2, 900);
        const freshEnough = Number.isFinite(lastRunMs) && (selectionNowMs - lastRunMs) <= maxAgeSec * 1000;
        // Market-intelligence tasks get evidence freshness metadata only when fresh.
        // Stale/missing market evidence is not enqueued as a fresh-execution task.
        const evidenceAt = marketEvidenceRoles.has(agent.agent_role)
          ? (freshEnough ? new Date(lastRunMs).toISOString() : null)
          : null;
        if (marketEvidenceRoles.has(agent.agent_role) && !freshEnough) {
          // Skip creating a "fresh analysis" task when market evidence is stale/missing.
          // Deterministic monitoring still runs via runtime telemetry; stale analysis is never executed as fresh.
          continue;
        }
        const result = await enqueueAgentTask(dbQuery, {
          taskKey,
          agentId: agent.id,
          agentRole: agent.agent_role,
          priority: taskPriorityForRole(agent.agent_role),
          triggerSource: options.triggerSource ?? 'WORKER',
          payload: { agentId: agent.id, agentName: agent.agent_name, slot: taskKey },
          evidenceAt,
          evidenceMaxAgeSeconds: Math.max(agent.schedule_interval_seconds * 2, 900),
          maxAttempts: 5,
        });
        if (result.rejected) rejected += 1;
        else if (result.deduped) deduped += 1;
        else if (result.id) enqueued += 1;
      }
      const backlog = await countBacklog(dbQuery);
      queueState = { recovered, expired, released, enqueued, deduped, rejected, backlog };
    } catch {
      // Keep existing runtime behavior when queue table is unavailable.
      queueState = null;
    }

    // selectionNowMs declared above (queue uses same tick time).
    const maxBatch = Math.max(1, Math.min(options.limit ?? 13, 13));
    const forceRun = options.forceRun === true;
    const runsTodayByAgent = new Map(runsTodayRes.rows.map((r) => [r.agent_id, r.cnt]));
    const failureBackoffByAgent = new Map(recentFailuresRes.rows.map((r) => [
      r.agent_id,
      Math.min(15 * 60_000, 60_000 * 2 ** Math.max(0, r.failures - 1)),
    ]));
    const selection = selectDueAdvisoryAgents({
      agents,
      runsTodayByAgent,
      nowMs: selectionNowMs,
      maxBatch,
      agentId: options.agentId,
      forceRun,
      failureBackoffByAgent,
    });

    if (selection.newlyExhaustedIds.length > 0) {
      await dbQuery(
        `UPDATE public.ai_advisory_agents
            SET last_heartbeat_at = NOW(),
                last_status = 'QUOTA_EXHAUSTED',
                last_error = 'Daily advisory quota reached.'
          WHERE id = ANY($1::int[])`,
        [selection.newlyExhaustedIds],
      );
      if (queueState) {
        try {
          const nextReset = new Date(Date.UTC(new Date(selectionNowMs).getUTCFullYear(), new Date(selectionNowMs).getUTCMonth(), new Date(selectionNowMs).getUTCDate() + 1)).toISOString();
          await dbQuery(
            `UPDATE public.ai_advisory_tasks
                SET status='deferred', updated_at=NOW(), run_after=$2::timestamptz,
                    lease_owner=NULL, lease_expires_at=NULL,
                    last_error='Daily advisory quota reached; deferred until UTC quota reset.'
              WHERE agent_id = ANY($1::int[]) AND status IN ('pending','running','deferred')`,
            [selection.newlyExhaustedIds, nextReset],
          );
        } catch { /* best-effort */ }
      }
    }

    if (options.agentId && !selection.queued.length) {
      return {
        ok: false,
        status: 404,
        gated: false,
        mode: 'AI_CONNECTED',
        tickedAt,
        activeAgents,
        queuedAgents: 0,
        executed: [],
        reason: 'Agent not found.',
        hostId: identity.hostId,
      };
    }

    const totalRequestsToday = globalUsageRes.rows[0]?.total_requests ?? 0;
    const globalQuotaExhausted =
      totalRequestsToday >= settings.daily_request_limit ||
      (totalRequestsToday + 1) * settings.max_output_tokens > settings.daily_token_limit;

    if (!options.agentId && globalQuotaExhausted) {
      const reason = 'Global daily request or token quota reached for today UTC.';
      const leaseExpiresAt = new Date(nowFn() + SUPERVISOR_HEARTBEAT_LEASE_TTL_MS).toISOString();
      const hb = await persistSupervisorHeartbeat({
        lastTickAt: tickedAt,
        leaseExpiresAt,
        triggerSource,
        mode: 'AI_CONNECTED',
        hostId: identity.hostId,
        runtimePlatform: identity.runtimePlatform,
        hostname: identity.hostname,
        workerInstanceId: identity.workerInstanceId,
        deploymentGateEnabled: identity.deploymentGateEnabled,
        activeAgents,
        queuedAgents: 0,
        executedCount: 0,
        successCount: 0,
        providerCount: providers.length,
        reason,
      }, { queryFn: dbQuery });
      return {
        ok: true,
        status: 200,
        gated: false,
        mode: 'AI_CONNECTED',
        tickedAt,
        activeAgents,
        queuedAgents: 0,
        executed: [],
        reason,
        hostId: identity.hostId,
        heartbeatFenced: hb.fenced,
      };
    }

    const dispatchLeaseTtlMs = Math.max(
      SUPERVISOR_HEARTBEAT_LEASE_TTL_MS,
      Math.min(30 * 60_000, settings.request_timeout_ms * maxBatch + 60_000),
    );
    if (selection.queued.length > 0) {
      dispatchLeaseAcquired = await acquireSupervisorDispatchLease({
        hostId: identity.hostId,
        workerInstanceId: identity.workerInstanceId,
        triggerSource,
        ttlMs: dispatchLeaseTtlMs,
      }, { queryFn: dbQuery });
    }
    if (selection.queued.length > 0 && !dispatchLeaseAcquired) {
      const hb = await persistSupervisorHeartbeat({
        lastTickAt: tickedAt,
        leaseExpiresAt: new Date(nowFn() + SUPERVISOR_HEARTBEAT_LEASE_TTL_MS).toISOString(),
        triggerSource,
        mode: 'AI_CONNECTED',
        hostId: identity.hostId,
        runtimePlatform: identity.runtimePlatform,
        hostname: identity.hostname,
        workerInstanceId: identity.workerInstanceId,
        deploymentGateEnabled: identity.deploymentGateEnabled,
        activeAgents,
        queuedAgents: 0,
        executedCount: 0,
        reason: 'Another AI scheduler host holds the active dispatch lease.',
      }, { queryFn: dbQuery });
      return {
        ok: false,
        status: 409,
        gated: false,
        mode: 'BUSY',
        tickedAt,
        activeAgents,
        queuedAgents: 0,
        executed: [],
        reason: 'Another AI scheduler host holds the active dispatch lease.',
        hostId: identity.hostId,
        heartbeatFenced: hb.fenced,
      };
    }

    const queued = selection.queued;

    // Durable queue-driven execution: atomically claim pending tasks for eligible
    // agents under this worker's lease. Agents without a claimable task still run
    // via the legacy slot-key path so coverage is preserved.
    const claimedByAgent = new Map<number, AiTaskRow[]>();
    if (queueState && queued.length > 0) {
      try {
        const eligibleIds = queued.map((a) => a.id);
        let guard = 0;
        while (claimedByAgent.size < queued.length && guard < queued.length * 4) {
          guard += 1;
          const task = await claimNextTask(dbQuery, {
            owner: identity.workerInstanceId,
            agentIds: eligibleIds,
          });
          if (!task) break;
          const list = claimedByAgent.get(task.agent_id) ?? [];
          list.push(task);
          claimedByAgent.set(task.agent_id, list);
        }
      } catch {
        claimedByAgent.clear();
      }
    }

    const telemetry = queued.length > 0 ? await collectAdvisoryTelemetry() : null;
    const sharedStates = new Map<string, GatewayProviderState>();
    const executed: AgentRunSummary[] = [];

    for (const agent of queued) {
      const result = await executeSingleAgent(agent, settings, providers, telemetry!, sharedStates);
      executed.push(result);
      const claimedTasks = claimedByAgent.get(agent.id) ?? [];
      // Best-effort durable queue state update (idempotent by slot key / lease owner).
      if (queueState && claimedTasks.length > 0) {
        try {
          const maxAttemptsSeen = claimedTasks.reduce((m, t) => Math.max(m, t.attempts), 1);
          const outcome =
            result.status === 'SUCCESS' ? 'success'
            : result.status === 'SKIPPED_DISABLED' ? 'disabled'
            : result.status === 'SKIPPED_QUOTA' ? 'quota'
            : 'failure';
          await settleAgentTasks(dbQuery, {
            agentId: agent.id,
            owner: identity.workerInstanceId,
            claimedTasks,
            outcome,
            error: result.error,
            backoffMs: computeTaskBackoffMs(maxAttemptsSeen),
            nextResetIso: nextUtcMidnightIso(selectionNowMs),
          });
        } catch {
          // Queue update is best-effort; core run record is authoritative.
        }
      } else if (queueState) {
        const taskKey = taskKeyForAgent(agent, selectionNowMs);
        try {
          if (result.status === 'SUCCESS') {
            await dbQuery(
              `UPDATE public.ai_advisory_tasks
                  SET status='completed', completed_at=NOW(), updated_at=NOW(), lease_owner=NULL, lease_expires_at=NULL, last_error=NULL
                WHERE task_key=$1 AND status IN ('pending','running','deferred')`,
              [taskKey],
            );
          } else if (result.status === 'SKIPPED_QUOTA' || result.status === 'SKIPPED_DISABLED') {
            await dbQuery(
              `UPDATE public.ai_advisory_tasks
                  SET status='deferred', updated_at=NOW(), run_after=NOW() + INTERVAL '15 minutes',
                      lease_owner=NULL, lease_expires_at=NULL,
                      last_error=$2
                WHERE task_key=$1 AND status IN ('pending','running','deferred')`,
              [taskKey, result.error ?? result.status],
            );
          } else if (result.status === 'FAILED' || result.status === 'UNAVAILABLE') {
            await dbQuery(
              `UPDATE public.ai_advisory_tasks
                  SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'deferred' END,
                      updated_at=NOW(),
                      run_after = CASE WHEN attempts >= max_attempts THEN run_after ELSE NOW() + (LEAST(900, 60 * POWER(2, GREATEST(0, attempts-1))) * INTERVAL '1 second') END,
                      completed_at = CASE WHEN attempts >= max_attempts THEN NOW() ELSE completed_at END,
                      last_error=$2, lease_owner=NULL, lease_expires_at=NULL
                WHERE task_key=$1 AND status IN ('pending','running','deferred')`,
              [taskKey, result.error ?? result.status],
            );
          }
        } catch {
          // Queue update is best-effort; core run record is authoritative.
        }
      }
    }

    const successCount = executed.filter((e) => e.status === 'SUCCESS').length;
    const leaseExpiresAt = new Date(nowFn() + SUPERVISOR_HEARTBEAT_LEASE_TTL_MS).toISOString();
    const hb = await persistSupervisorHeartbeat({
      lastTickAt: tickedAt,
      leaseExpiresAt,
      triggerSource,
      mode: 'AI_CONNECTED',
      hostId: identity.hostId,
      runtimePlatform: identity.runtimePlatform,
      hostname: identity.hostname,
      workerInstanceId: identity.workerInstanceId,
      deploymentGateEnabled: identity.deploymentGateEnabled,
      activeAgents,
      queuedAgents: queued.length,
      executedCount: executed.length,
      successCount,
      providerCount: providers.length,
    }, { queryFn: dbQuery });

    const summaryReason = executed.length === 0
      ? 'Heartbeat updated; no agents due right now.'
      : executed.length === 1 && executed[0]?.summary
        ? `${executed[0].agentName} (${executed[0].providerType}/${executed[0].modelName}): ${executed[0].summary}`
        : `Executed ${executed.length} agent(s): ${successCount} succeeded.`;

    return {
      ok: true,
      status: 200,
      gated: false,
      mode: 'AI_CONNECTED',
      tickedAt,
      activeAgents,
      queuedAgents: queued.length,
      executed,
      reason: summaryReason,
      hostId: identity.hostId,
      heartbeatFenced: hb.fenced,
    };
  } finally {
    if (dispatchLeaseAcquired) {
      try {
        await releaseSupervisorDispatchLease(identity.workerInstanceId, { queryFn: dbQuery });
      } catch (error) {
        console.error(
          '[ai-supervisor-dispatch-lease]',
          error instanceof Error ? error.message : 'UNKNOWN',
        );
      }
    }
    tickInFlight = false;
  }
}

export async function getSignalQualitySupervisorAdvisory(client: PoolClient) {
  const res = await client.query<{
    agent_id: number;
    enabled: boolean;
    last_status: string | null;
    schedule_interval_seconds: number;
    run_id: string | null;
    run_status: string | null;
    model_name: string | null;
    completed_at: string | null;
    payload: Record<string, unknown> | null;
  }>(
    `SELECT a.id AS agent_id,
            a.enabled,
            a.last_status,
            a.schedule_interval_seconds,
            r.id::text AS run_id,
            r.status AS run_status,
            r.model_name,
            r.completed_at::text AS completed_at,
            r.payload
       FROM public.ai_advisory_agents a
       LEFT JOIN LATERAL (
         SELECT id, status, model_name, completed_at, payload
           FROM public.ai_advisory_agent_runs
          WHERE agent_id = a.id AND status IN ('OK', 'SUCCESS')
          ORDER BY completed_at DESC NULLS LAST, id DESC
          LIMIT 1
       ) r ON TRUE
      WHERE a.agent_name = 'Signal Quality Supervisor' OR a.agent_role = 'STRATEGY_PERFORMANCE'
      ORDER BY (a.agent_name = 'Signal Quality Supervisor') DESC, a.priority ASC, a.id ASC
      LIMIT 1`,
  ).catch(() => ({ rows: [] }));

  const row = res.rows[0];
  if (!row || !row.enabled) {
    return {
      status: 'UNVERIFIED' as const,
      reason: 'SIGNAL_QUALITY_SUPERVISOR_DISABLED',
      directOrderPermission: false as const,
    };
  }
  const completedMs = row.completed_at ? Date.parse(row.completed_at) : 0;
  const freshWindowMs = Math.max(row.schedule_interval_seconds * 2 * 1000, 1800_000);
  if (!row.run_id || !Number.isFinite(completedMs) || Date.now() - completedMs > freshWindowMs) {
    return {
      status: 'UNVERIFIED' as const,
      reason: row.last_status === 'GATED' ? 'AI_SPEND_OR_CONTROL_GATED' : 'NO_RECENT_ADVISORY_RUN',
      agentId: row.agent_id,
      directOrderPermission: false as const,
    };
  }

  return {
    status: 'ADVISORY_ATTACHED' as const,
    agentId: row.agent_id,
    runId: row.run_id,
    modelName: row.model_name,
    completedAt: row.completed_at,
    assessment: row.payload ?? {},
    directOrderPermission: false as const,
  };
}
