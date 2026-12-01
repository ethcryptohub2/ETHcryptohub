CREATE TABLE public.ai_advisory_agents (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agent_name VARCHAR(60) NOT NULL,
  agent_role VARCHAR(40) NOT NULL CHECK (
    agent_role IN (
      'TRADE_GUARDIAN',
      'FINANCIAL_AUDITOR',
      'STRATEGY_ANALYST',
      'SYSTEM_MONITOR'
    )
  ),
  provider_id BIGINT REFERENCES public.ai_provider_configs(id)
    ON DELETE SET NULL,
  priority INTEGER NOT NULL DEFAULT 10
    CHECK (priority BETWEEN 1 AND 100),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_by INTEGER REFERENCES public.users(id)
    ON DELETE SET NULL,
  updated_by INTEGER REFERENCES public.users(id)
    ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (length(trim(agent_name)) > 0)
);

CREATE UNIQUE INDEX ai_advisory_agents_name_unique
  ON public.ai_advisory_agents (lower(agent_name));

CREATE TABLE public.ai_advisory_agent_audit (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agent_id INTEGER NOT NULL REFERENCES public.ai_advisory_agents(id),
  admin_user_id INTEGER NOT NULL REFERENCES public.users(id),
  action VARCHAR(20) NOT NULL CHECK (
    action IN ('CREATED', 'UPDATED')
  ),
  previous_values JSONB NOT NULL DEFAULT '{}',
  new_values JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.ai_advisory_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_advisory_agents FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_advisory_agent_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_advisory_agent_audit FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.ai_advisory_agents,
  public.ai_advisory_agent_audit
  FROM PUBLIC, anon, authenticated;

REVOKE ALL ON SEQUENCE public.ai_advisory_agents_id_seq,
  public.ai_advisory_agent_audit_id_seq
  FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE ON public.ai_advisory_agents
  TO service_role;

GRANT SELECT, INSERT ON public.ai_advisory_agent_audit
  TO service_role;

GRANT USAGE, SELECT ON SEQUENCE
  public.ai_advisory_agents_id_seq,
  public.ai_advisory_agent_audit_id_seq
  TO service_role;

COMMENT ON TABLE public.ai_advisory_agents IS
  'Offline advisory configuration only. No trading permissions.';

-- Restrict inherited/default application privileges.
REVOKE ALL PRIVILEGES
ON TABLE public.ai_advisory_agents
FROM service_role;

REVOKE ALL PRIVILEGES
ON TABLE public.ai_advisory_agent_audit
FROM service_role;

GRANT SELECT, INSERT, UPDATE
ON TABLE public.ai_advisory_agents
TO service_role;

GRANT SELECT, INSERT
ON TABLE public.ai_advisory_agent_audit
TO service_role;
