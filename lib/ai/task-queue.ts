export type AiTaskStatus = 'pending' | 'running' | 'deferred' | 'completed' | 'failed' | 'expired';
export type AiTaskRow = {
  id: number;
  task_key: string;
  agent_id: number;
  agent_role: string;
  priority: number;
  status: AiTaskStatus;
  trigger_source: string;
  payload: Record<string, unknown>;
  evidence_at: string | null;
  evidence_max_age_seconds: number;
  run_after: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Q = <T extends Record<string, any> = Record<string, any>>(sql: string, values?: readonly unknown[]) => Promise<{ rows: T[]; rowCount?: number | null }>;

export const AI_TASK_MAX_BACKLOG = 500;
export const AI_TASK_MAX_ATTEMPTS = 5;
export const AI_TASK_LEASE_MS = 120_000;

export function taskPriorityForRole(role: string): number {
  // Lower number = higher priority. Fairness is preserved by created_at ordering
  // within the same priority band and by per-agent daily quotas in the runtime.
  switch (role) {
    case 'RISK_ASSESSMENT':
    case 'TRADE_GUARDIAN':
      return 10;
    case 'FINANCIAL_AUDITOR':
      return 20;
    case 'SYSTEM_MONITOR':
    case 'SYSTEM_HEALTH':
      return 30;
    case 'STRATEGY_PERFORMANCE':
    case 'STRATEGY_ANALYST':
    case 'TECHNICAL_REVIEW':
      return 40;
    case 'MARKET_SENTIMENT':
    case 'SQUARE_CONTENT':
      return 50;
    case 'CONSOLIDATED_REPORT':
      return 60;
    default:
      return 100;
  }
}

export function computeTaskBackoffMs(attempts: number): number {
  const n = Math.max(1, attempts);
  return Math.min(15 * 60_000, 60_000 * 2 ** Math.max(0, n - 1));
}

export function isTaskEvidenceFresh(evidenceAtMs: number | null, nowMs: number, maxAgeSeconds: number): boolean {
  if (evidenceAtMs === null || !Number.isFinite(evidenceAtMs)) return false;
  const ageMs = nowMs - evidenceAtMs;
  return ageMs >= 0 && ageMs <= Math.max(1, maxAgeSeconds) * 1000;
}

export const AI_TASK_MAX_PENDING_AGE_HOURS = 6;

export async function expireStaleTasks(query: Q, nowIso: string): Promise<number> {
  const res = await query(
    `UPDATE public.ai_advisory_tasks
        SET status = 'expired', updated_at = NOW(), completed_at = NOW(),
            last_error = COALESCE(last_error, 'Task expired before fresh execution.')
      WHERE status IN ('pending','deferred')
        AND (
          (evidence_at IS NOT NULL
            AND evidence_at < NOW() - (evidence_max_age_seconds * INTERVAL '1 second'))
          OR created_at < NOW() - ($1::int * INTERVAL '1 hour')
        )
      RETURNING id`,
    [AI_TASK_MAX_PENDING_AGE_HOURS],
  );
  void nowIso;
  return res.rowCount ?? res.rows.length;
}

export async function recoverAbandonedTasks(query: Q): Promise<number> {
  const res = await query(
    `UPDATE public.ai_advisory_tasks
        SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'pending' END,
            lease_owner = NULL, lease_expires_at = NULL, updated_at = NOW(),
            run_after = CASE WHEN attempts >= max_attempts THEN run_after ELSE NOW() END,
            last_error = COALESCE(last_error, 'Abandoned lease recovered.')
      WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < NOW()
      RETURNING id`,
  );
  return res.rowCount ?? res.rows.length;
}

export async function countBacklog(query: Q): Promise<number> {
  const res = await query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM public.ai_advisory_tasks WHERE status IN ('pending','running','deferred')`,
  );
  return res.rows[0]?.count ?? 0;
}

export async function enqueueAgentTask(query: Q, input: {
  taskKey: string;
  agentId: number;
  agentRole: string;
  priority?: number;
  triggerSource: string;
  payload?: Record<string, unknown>;
  evidenceAt?: string | null;
  evidenceMaxAgeSeconds?: number;
  maxAttempts?: number;
}): Promise<{ id: number | null; deduped: boolean; rejected: boolean }> {
  const backlog = await countBacklog(query);
  if (backlog >= AI_TASK_MAX_BACKLOG) return { id: null, deduped: false, rejected: true };
  const res = await query<{ id: number }>(
    `INSERT INTO public.ai_advisory_tasks
      (task_key, agent_id, agent_role, priority, status, trigger_source, payload, evidence_at, evidence_max_age_seconds, max_attempts)
     VALUES ($1,$2,$3,$4,'pending',$5,$6::jsonb,$7::timestamptz,$8,$9)
     ON CONFLICT (task_key) DO NOTHING
     RETURNING id`,
    [
      input.taskKey,
      input.agentId,
      input.agentRole,
      input.priority ?? taskPriorityForRole(input.agentRole),
      input.triggerSource,
      JSON.stringify(input.payload ?? {}),
      input.evidenceAt ?? null,
      Math.max(60, input.evidenceMaxAgeSeconds ?? 900),
      Math.max(1, input.maxAttempts ?? AI_TASK_MAX_ATTEMPTS),
    ],
  );
  if ((res.rowCount ?? res.rows.length) === 0) return { id: null, deduped: true, rejected: false };
  return { id: res.rows[0]?.id ?? null, deduped: false, rejected: false };
}

export async function claimNextTask(query: Q, input: {
  owner: string; leaseMs?: number; agentIds?: readonly number[];
}): Promise<AiTaskRow | null> {
  const leaseMs = Math.max(30_000, input.leaseMs ?? AI_TASK_LEASE_MS);
  const agentIds = input.agentIds && input.agentIds.length > 0 ? [...input.agentIds] : null;
  const res = await query<AiTaskRow>(
    `WITH next_task AS (
       SELECT id FROM public.ai_advisory_tasks
        WHERE status = 'pending'
          AND run_after <= NOW()
          AND attempts < max_attempts
          AND ($2::int[] IS NULL OR agent_id = ANY($2::int[]))
        ORDER BY priority ASC, created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE public.ai_advisory_tasks t
        SET status = 'running',
            lease_owner = $1,
            lease_expires_at = NOW() + ($3::int * INTERVAL '1 millisecond'),
            attempts = t.attempts + 1,
            started_at = COALESCE(t.started_at, NOW()),
            updated_at = NOW()
       FROM next_task
      WHERE t.id = next_task.id
      RETURNING t.*`,
    [input.owner, agentIds, leaseMs],
  );
  return res.rows[0] ?? null;
}

export async function completeTask(query: Q, input: { id: number; owner: string }): Promise<void> {
  await query(
    `UPDATE public.ai_advisory_tasks
        SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL,
            completed_at = NOW(), updated_at = NOW(), last_error = NULL
      WHERE id = $1 AND lease_owner = $2 AND status = 'running'`,
    [input.id, input.owner],
  );
}

export function nextUtcMidnightIso(fromMs: number = Date.now()): string {
  const d = new Date(fromMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

export async function releaseDueDeferredTasks(query: Q): Promise<number> {
  const res = await query(
    `UPDATE public.ai_advisory_tasks
        SET status = 'pending', updated_at = NOW(),
            last_error = COALESCE(last_error, 'Deferred task released after run_after.')
      WHERE status = 'deferred'
        AND run_after <= NOW()
        AND attempts < max_attempts
      RETURNING id`,
  );
  return res.rowCount ?? res.rows.length;
}

export type AgentTaskSettleOutcome = 'success' | 'disabled' | 'quota' | 'failure';

// Lease-fenced settlement of every open queue row for an agent after one execution.
// Claimed rows are settled by (id, lease_owner); sibling rows are aligned so stale
// pending work cannot bypass backoff or duplicate a completed run.
export async function settleAgentTasks(query: Q, input: {
  agentId: number;
  owner: string;
  claimedTasks: readonly Pick<AiTaskRow, 'id' | 'attempts' | 'max_attempts'>[];
  outcome: AgentTaskSettleOutcome;
  error?: string | null;
  backoffMs?: number;
  nextResetIso?: string;
}): Promise<void> {
  const { agentId, owner } = input;
  const errorText = (input.error ?? 'Agent execution failed.').slice(0, 300);

  if (input.outcome === 'success') {
    for (const task of input.claimedTasks) {
      await completeTask(query, { id: task.id, owner });
    }
    await query(
      `UPDATE public.ai_advisory_tasks
          SET status = 'expired', lease_owner = NULL, lease_expires_at = NULL,
              completed_at = NOW(), updated_at = NOW(),
              last_error = 'Superseded by completed advisory run.'
        WHERE agent_id = $1 AND status IN ('pending', 'deferred')`,
      [agentId],
    );
    return;
  }

  if (input.outcome === 'disabled') {
    await query(
      `UPDATE public.ai_advisory_tasks
          SET status = 'expired', lease_owner = NULL, lease_expires_at = NULL,
              completed_at = NOW(), updated_at = NOW(),
              last_error = 'Agent disabled; open tasks expired.'
        WHERE agent_id = $1
          AND (status IN ('pending', 'deferred')
               OR (status = 'running' AND lease_owner = $2))`,
      [agentId, owner],
    );
    return;
  }

  if (input.outcome === 'quota') {
    const resetIso = input.nextResetIso ?? nextUtcMidnightIso();
    await query(
      `UPDATE public.ai_advisory_tasks
          SET status = 'deferred', lease_owner = NULL, lease_expires_at = NULL,
              run_after = $2::timestamptz, updated_at = NOW(),
              last_error = 'Daily advisory quota reached; deferred until UTC quota reset.'
        WHERE agent_id = $1
          AND (status IN ('pending', 'deferred')
               OR (status = 'running' AND lease_owner = $2))`,
      [agentId, owner, resetIso],
    );
    return;
  }

  const backoffMs = Math.max(0, input.backoffMs ?? computeTaskBackoffMs(1));
  for (const task of input.claimedTasks) {
    await deferOrFailTask(query, {
      id: task.id,
      owner,
      error: errorText,
      retryable: true,
      attempts: task.attempts,
      maxAttempts: task.max_attempts,
    });
  }
  if (backoffMs > 0) {
    await query(
      `UPDATE public.ai_advisory_tasks
          SET run_after = GREATEST(run_after, NOW() + ($2::int * INTERVAL '1 millisecond')),
              updated_at = NOW()
        WHERE agent_id = $1 AND status = 'pending'`,
      [agentId, backoffMs],
    );
  }
}

export type AiTaskQueueMetrics = {
  byStatus: Record<AiTaskStatus, number>;
  backlog: number;
  oldestPendingAt: string | null;
  nextRetryAt: string | null;
  perAgentOpen: Array<{
    agentId: number;
    agentName: string | null;
    openCount: number;
    failedCount: number;
  }>;
  recentFailures: Array<{
    id: number;
    agentId: number;
    agentName: string | null;
    attempts: number;
    maxAttempts: number;
    lastError: string | null;
    updatedAt: string;
  }>;
};

export async function getTaskQueueMetrics(query: Q): Promise<AiTaskQueueMetrics> {
  const empty: AiTaskQueueMetrics = {
    byStatus: { pending: 0, running: 0, deferred: 0, completed: 0, failed: 0, expired: 0 },
    backlog: 0,
    oldestPendingAt: null,
    nextRetryAt: null,
    perAgentOpen: [],
    recentFailures: [],
  };
  try {
    const [statusRes, timingRes, perAgentRes, failuresRes] = await Promise.all([
      query<{ status: AiTaskStatus; c: number }>(
        `SELECT status, COUNT(*)::int AS c FROM public.ai_advisory_tasks GROUP BY status`,
      ),
      query<{ oldest_pending_at: string | null; next_retry_at: string | null }>(
        `SELECT
           (SELECT created_at::text FROM public.ai_advisory_tasks
             WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1) AS oldest_pending_at,
           (SELECT run_after::text FROM public.ai_advisory_tasks
             WHERE status = 'deferred' AND run_after > NOW()
             ORDER BY run_after ASC LIMIT 1) AS next_retry_at`,
      ),
      query<{
        agent_id: number;
        agent_name: string | null;
        open_count: number;
        failed_count: number;
      }>(
        `SELECT t.agent_id, a.agent_name,
                COUNT(*) FILTER (WHERE t.status IN ('pending','running','deferred'))::int AS open_count,
                COUNT(*) FILTER (WHERE t.status = 'failed')::int AS failed_count
           FROM public.ai_advisory_tasks t
           LEFT JOIN public.ai_advisory_agents a ON a.id = t.agent_id
          GROUP BY t.agent_id, a.agent_name
          ORDER BY open_count DESC, t.agent_id ASC
          LIMIT 20`,
      ),
      query<{
        id: number;
        agent_id: number;
        agent_name: string | null;
        attempts: number;
        max_attempts: number;
        last_error: string | null;
        updated_at: string;
      }>(
        `SELECT t.id, t.agent_id, a.agent_name, t.attempts, t.max_attempts,
                t.last_error, t.updated_at::text AS updated_at
           FROM public.ai_advisory_tasks t
           LEFT JOIN public.ai_advisory_agents a ON a.id = t.agent_id
          WHERE t.status IN ('failed', 'deferred') AND t.last_error IS NOT NULL
          ORDER BY t.updated_at DESC
          LIMIT 10`,
      ),
    ]);

    const byStatus = { ...empty.byStatus };
    for (const row of statusRes.rows) {
      if (row.status in byStatus) byStatus[row.status] = row.c;
    }
    return {
      byStatus,
      backlog: byStatus.pending + byStatus.running + byStatus.deferred,
      oldestPendingAt: timingRes.rows[0]?.oldest_pending_at ?? null,
      nextRetryAt: timingRes.rows[0]?.next_retry_at ?? null,
      perAgentOpen: perAgentRes.rows.map((r) => ({
        agentId: r.agent_id,
        agentName: r.agent_name,
        openCount: r.open_count,
        failedCount: r.failed_count,
      })),
      recentFailures: failuresRes.rows.map((r) => ({
        id: r.id,
        agentId: r.agent_id,
        agentName: r.agent_name,
        attempts: r.attempts,
        maxAttempts: r.max_attempts,
        lastError: r.last_error,
        updatedAt: r.updated_at,
      })),
    };
  } catch {
    return empty;
  }
}

export async function deferOrFailTask(query: Q, input: {
  id: number; owner: string; error: string; retryable: boolean; attempts: number; maxAttempts: number;
}): Promise<'deferred' | 'failed'> {
  const retryable = input.retryable && input.attempts < input.maxAttempts;
  const backoffMs = computeTaskBackoffMs(input.attempts);
  const res = await query<{ status: AiTaskStatus }>(
    `UPDATE public.ai_advisory_tasks
        SET status = CASE WHEN $4::boolean THEN 'deferred' ELSE 'failed' END,
            lease_owner = NULL,
            lease_expires_at = NULL,
            run_after = CASE WHEN $4::boolean THEN NOW() + ($5::int * INTERVAL '1 millisecond') ELSE run_after END,
            completed_at = CASE WHEN $4::boolean THEN completed_at ELSE NOW() END,
            updated_at = NOW(),
            last_error = $3
      WHERE id = $1 AND lease_owner = $2 AND status = 'running'
      RETURNING status`,
    [input.id, input.owner, input.error.slice(0, 300), retryable, backoffMs],
  );
  return (res.rows[0]?.status as 'deferred' | 'failed') ?? (retryable ? 'deferred' : 'failed');
}
