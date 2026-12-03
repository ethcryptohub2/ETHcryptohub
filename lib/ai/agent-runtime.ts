import { pool, query } from '../db';
import { decryptApiKey } from './key-encryption';
import { buildRuntimeProvider, type RuntimeProviderRow } from './provider-runtime-factory';
import {
  createDatabaseBackedAdvisoryRuntime,
  externalAiEnabled,
  resolveRuntimeMaxCostRaw,
} from './database-runtime';
import type { Provider } from './gateway';
import { normalizeProviderId } from './provider-id';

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

type ExecutionMode = 'SINGLE_PROVIDER' | 'AUTOMATIC_FAILOVER' | 'MULTI_AI_CONSENSUS';

type SupervisorRow = {
  emergency_stop: boolean;
  external_calls_enabled: boolean;
  execution_mode: ExecutionMode;
  primary_provider_id: number | string | null;
  daily_request_limit: number;
  daily_token_limit: number;
  daily_spend_limit_usd: string;
  max_output_tokens: number;
  request_timeout_ms: number;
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

export type SchedulerTickResult = {
  ok: boolean;
  mode: 'LIVE_ADVISORY_RUNTIME' | 'PAUSED_FAIL_CLOSED' | 'BUSY';
  tickedAt: string;
  activeAgents: number;
  queuedAgents: number;
  executed: AgentRunSummary[];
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

async function persistSupervisorHeartbeat(payload: Record<string, unknown>) {
  try {
    await query(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ('ai_supervisor_heartbeat', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         updated_at = NOW()`,
      [JSON.stringify(payload)],
    );
  } catch (err) {
    console.error('[ai-supervisor-heartbeat]', err instanceof Error ? err.message : 'UNKNOWN');
  }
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
  mode: ExecutionMode,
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
  settings: SupervisorRow,
  providers: readonly Provider[],
  telemetry: Awaited<ReturnType<typeof collectAdvisoryTelemetry>>,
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
        AND status IN ('SUCCESS', 'CACHE_HIT')`,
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

async function loadRuntimeContext() {
  const [settingsRes, providerRowsRes, agentRowsRes] = await Promise.all([
    query<SupervisorRow>(
      `SELECT emergency_stop, external_calls_enabled, execution_mode,
              primary_provider_id, daily_request_limit, daily_token_limit,
              daily_spend_limit_usd, max_output_tokens, request_timeout_ms
         FROM public.ai_supervisor_settings
        WHERE singleton_id = TRUE`,
    ),
    query<RuntimeProviderRow>(
      `SELECT id, provider_type, api_base_url, api_key_encrypted, model_name, api_version,
              enabled, priority, timeout_ms, cooldown_ms, failures_before_open,
              daily_request_limit, daily_token_limit, is_free_tier,
              free_eligibility_verified, monthly_cost_limit_usd, max_output_tokens
         FROM public.ai_provider_configs
        WHERE enabled = TRUE
        ORDER BY priority ASC, id ASC
        LIMIT 10`,
    ),
    query<AgentRow>(
      `SELECT id, agent_name, agent_role, provider_id, priority, enabled,
              schedule_interval_seconds, quota_daily,
              last_run_at, last_heartbeat_at, last_status, last_error
         FROM public.ai_advisory_agents
        ORDER BY priority ASC, id ASC`,
    ),
  ]);

  const settings = settingsRes.rows[0] ?? null;
  const rawCost = resolveRuntimeMaxCostRaw();
  const providers: Provider[] = [];

  for (const row of providerRowsRes.rows) {
    const encrypted = (row as RuntimeProviderRow & { api_key_encrypted?: string }).api_key_encrypted ?? '';
    try {
      const apiKey = encrypted ? decryptApiKey(encrypted) : '';
      const built = buildRuntimeProvider(row, apiKey, rawCost, {
        enabled: externalAiEnabled,
        maxOutputTokens: settings?.max_output_tokens,
        timeoutMs: settings?.request_timeout_ms,
      });
      if (built) providers.push(built);
    } catch {
      // Skip invalid or un-decryptable provider cleanly
    }
  }

  return {
    settings,
    providers,
    agents: agentRowsRes.rows,
  };
}

export async function runAdvisoryAgentsTick(options: {
  mode?: 'DUE' | 'SWEEP_ALL' | 'SINGLE';
  agentId?: number;
  limit?: number;
} = {}): Promise<SchedulerTickResult> {
  const tickedAt = new Date().toISOString();
  if (tickInFlight) {
    return {
      ok: false,
      mode: 'BUSY',
      tickedAt,
      activeAgents: 0,
      queuedAgents: 0,
      executed: [],
      reason: 'An agent scheduler cycle is already running.',
    };
  }

  tickInFlight = true;
  try {
    const { settings, providers, agents } = await loadRuntimeContext();
    const activeAgents = agents.filter((a) => a.enabled).length;

    if (!externalAiEnabled() || !settings || settings.emergency_stop || !settings.external_calls_enabled) {
      const reason = !externalAiEnabled()
        ? 'SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED is not true.'
        : !settings
          ? 'Global AI supervisor settings unavailable.'
          : settings.emergency_stop
            ? 'Emergency Stop is active.'
            : 'External provider calls are disabled in Global AI Controls.';
      await persistSupervisorHeartbeat({
        lastTickAt: tickedAt,
        mode: 'PAUSED_FAIL_CLOSED',
        activeAgents,
        queuedAgents: 0,
        executedCount: 0,
        reason,
      });
      return {
        ok: false,
        mode: 'PAUSED_FAIL_CLOSED',
        tickedAt,
        activeAgents,
        queuedAgents: 0,
        executed: [],
        reason,
      };
    }

    // Touch heartbeat for all enabled agents when supervisor runtime is active
    await query(
      `UPDATE public.ai_advisory_agents
          SET last_heartbeat_at = NOW()
        WHERE enabled = TRUE`,
    );

    const mode = options.mode ?? 'DUE';
    const nowMs = Date.now();
    const maxBatch = Math.max(1, Math.min(options.limit ?? 13, 13));

    let queued: AgentRow[];
    if (mode === 'SINGLE' && options.agentId) {
      queued = agents.filter((a) => a.id === options.agentId);
    } else if (mode === 'SWEEP_ALL') {
      queued = agents.filter((a) => a.enabled).slice(0, maxBatch);
    } else {
      queued = agents
        .filter((a) => {
          if (!a.enabled) return false;
          if (!a.last_run_at) return true;
          const lastMs = a.last_run_at instanceof Date
            ? a.last_run_at.getTime()
            : Date.parse(String(a.last_run_at));
          if (!Number.isFinite(lastMs)) return true;
          return nowMs - lastMs >= a.schedule_interval_seconds * 1000;
        })
        .slice(0, maxBatch);
    }

    const telemetry = queued.length > 0 ? await collectAdvisoryTelemetry() : null;
    const executed: AgentRunSummary[] = [];

    for (const agent of queued) {
      const result = await executeSingleAgent(agent, settings, providers, telemetry!);
      executed.push(result);
    }

    await persistSupervisorHeartbeat({
      lastTickAt: tickedAt,
      mode: 'LIVE_ADVISORY_RUNTIME',
      activeAgents,
      queuedAgents: queued.length,
      executedCount: executed.length,
      successCount: executed.filter((e) => e.status === 'SUCCESS').length,
      providerCount: providers.length,
    });

    return {
      ok: true,
      mode: 'LIVE_ADVISORY_RUNTIME',
      tickedAt,
      activeAgents,
      queuedAgents: queued.length,
      executed,
    };
  } finally {
    tickInFlight = false;
  }
}
