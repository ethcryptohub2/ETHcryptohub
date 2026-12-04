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

export async function expireStaleTasks(query: Q, nowIso: string): Promise<number> {
  const res = await query(
    `UPDATE public.ai_advisory_tasks
        SET status = 'expired', updated_at = NOW(), completed_at = NOW(),
            last_error = COALESCE(last_error, 'Task expired before fresh execution.')
      WHERE status IN ('pending','deferred')
        AND evidence_at IS NOT NULL
        AND evidence_at < NOW() - (evidence_max_age_seconds * INTERVAL '1 second')
      RETURNING id`,
    [],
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
