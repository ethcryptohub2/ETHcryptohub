-- Durable AI advisory task queue (Staging-authorized). No rebuild; reuses existing
-- ai_advisory_agents / runtime / audit / provider gateway / dispatch lease.
CREATE TABLE IF NOT EXISTS public.ai_advisory_tasks (
  id BIGSERIAL PRIMARY KEY,
  task_key TEXT NOT NULL UNIQUE,
  agent_id INTEGER NOT NULL REFERENCES public.ai_advisory_agents(id) ON DELETE CASCADE,
  agent_role TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','deferred','completed','failed','expired')),
  trigger_source TEXT NOT NULL DEFAULT 'WORKER',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_at TIMESTAMPTZ,
  evidence_max_age_seconds INTEGER NOT NULL DEFAULT 900,
  run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  last_error TEXT,
  dedupe_window_start TIMESTAMPTZ NOT NULL DEFAULT date_trunc('day', NOW(), 'UTC'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ai_advisory_tasks_status_run_after_idx
  ON public.ai_advisory_tasks (status, run_after, priority ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS ai_advisory_tasks_agent_status_idx
  ON public.ai_advisory_tasks (agent_id, status);
CREATE INDEX IF NOT EXISTS ai_advisory_tasks_lease_idx
  ON public.ai_advisory_tasks (status, lease_expires_at);

ALTER TABLE public.ai_advisory_tasks ENABLE ROW LEVEL SECURITY;

-- Restricted grants: service_role only (same posture as other AI runtime tables).
REVOKE ALL ON TABLE public.ai_advisory_tasks FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.ai_advisory_tasks_id_seq FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_advisory_tasks TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.ai_advisory_tasks_id_seq TO service_role;

-- No permissive RLS policy for anon/authenticated; service_role bypasses RLS.
