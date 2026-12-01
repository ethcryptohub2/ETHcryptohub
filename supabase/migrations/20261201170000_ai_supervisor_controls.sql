ALTER TABLE public.ai_provider_configs
  ADD COLUMN IF NOT EXISTS daily_token_limit INTEGER NOT NULL DEFAULT 0
    CHECK (daily_token_limit >= 0),
  ADD COLUMN IF NOT EXISTS max_output_tokens INTEGER NOT NULL DEFAULT 256
    CHECK (max_output_tokens BETWEEN 1 AND 8192),
  ADD COLUMN IF NOT EXISTS free_eligibility_verified BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.ai_provider_configs
  DROP CONSTRAINT IF EXISTS ai_provider_type_check;

ALTER TABLE public.ai_provider_configs
  ADD CONSTRAINT ai_provider_type_check
  CHECK (provider_type IN (
    'OPENAI', 'GEMINI', 'DEEPSEEK', 'GROQ', 'OPENROUTER',
    'XAI', 'ANTHROPIC', 'OLLAMA', 'CUSTOM'
  ));

ALTER TABLE public.ai_advisory_agents
  DROP CONSTRAINT IF EXISTS ai_advisory_agents_agent_role_check;

ALTER TABLE public.ai_advisory_agents
  ADD CONSTRAINT ai_advisory_agents_agent_role_check
  CHECK (agent_role IN (
    'TRADE_GUARDIAN',
    'FINANCIAL_AUDITOR',
    'STRATEGY_ANALYST',
    'SYSTEM_MONITOR',
    'MARKET_SENTIMENT',
    'TECHNICAL_REVIEW',
    'RISK_ASSESSMENT',
    'STRATEGY_PERFORMANCE',
    'TRADE_LIFECYCLE_ANOMALY',
    'SCANNER_DIAGNOSTICS',
    'REPORTING_DISCREPANCY',
    'SYSTEM_HEALTH',
    'SQUARE_CONTENT',
    'CONSOLIDATED_REPORT'
  ));

UPDATE public.ai_provider_configs
SET api_base_url = CASE
      WHEN provider_type = 'DEEPSEEK'
        AND api_base_url = 'https://api.deepseek.com/v1'
      THEN 'https://api.deepseek.com'
      ELSE api_base_url
    END,
    model_name = '',
    is_free_tier = FALSE,
    free_eligibility_verified = FALSE
WHERE enabled = FALSE
  AND api_key_encrypted = ''
  AND updated_by_user_id IS NULL
  AND (
    model_name IN (
      'gpt-4o',
      'gemini-1.5-flash',
      'deepseek-chat',
      'llama3-70b-8192',
      'anthropic/claude-3-haiku'
    )
    OR is_free_tier = TRUE
  );

INSERT INTO public.ai_provider_configs (
  provider_name, provider_type, api_base_url, api_key_encrypted,
  model_name, api_version, priority, enabled, is_free_tier,
  daily_request_limit, monthly_cost_limit_usd, timeout_ms,
  cooldown_ms, failures_before_open
)
SELECT 'xAI', 'XAI', 'https://api.x.ai/v1', '',
       '', '', 6, FALSE, FALSE, 1, 0, 15000, 5000, 3
WHERE NOT EXISTS (
  SELECT 1 FROM public.ai_provider_configs
  WHERE provider_type = 'XAI'
    AND api_base_url = 'https://api.x.ai/v1'
);

INSERT INTO public.ai_provider_configs (
  provider_name, provider_type, api_base_url, api_key_encrypted,
  model_name, api_version, priority, enabled, is_free_tier,
  daily_request_limit, monthly_cost_limit_usd, timeout_ms,
  cooldown_ms, failures_before_open
)
SELECT 'Anthropic Claude', 'ANTHROPIC', 'https://api.anthropic.com/v1', '',
       '', '2023-06-01', 7, FALSE, FALSE, 1, 0, 15000, 5000, 3
WHERE NOT EXISTS (
  SELECT 1 FROM public.ai_provider_configs
  WHERE provider_type = 'ANTHROPIC'
    AND api_base_url = 'https://api.anthropic.com/v1'
);

CREATE TABLE public.ai_supervisor_settings (
  singleton_id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton_id),
  emergency_stop BOOLEAN NOT NULL DEFAULT TRUE,
  external_calls_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  execution_mode VARCHAR(32) NOT NULL DEFAULT 'AUTOMATIC_FAILOVER'
    CHECK (execution_mode IN (
      'SINGLE_PROVIDER', 'AUTOMATIC_FAILOVER', 'MULTI_AI_CONSENSUS'
    )),
  primary_provider_id BIGINT REFERENCES public.ai_provider_configs(id)
    ON DELETE SET NULL,
  daily_request_limit INTEGER NOT NULL DEFAULT 0
    CHECK (daily_request_limit >= 0),
  daily_token_limit INTEGER NOT NULL DEFAULT 0
    CHECK (daily_token_limit >= 0),
  daily_spend_limit_usd NUMERIC(10, 4) NOT NULL DEFAULT 0
    CHECK (daily_spend_limit_usd >= 0),
  max_output_tokens INTEGER NOT NULL DEFAULT 256
    CHECK (max_output_tokens BETWEEN 1 AND 8192),
  request_timeout_ms INTEGER NOT NULL DEFAULT 15000
    CHECK (request_timeout_ms BETWEEN 1000 AND 60000),
  response_cache_ttl_seconds INTEGER NOT NULL DEFAULT 0
    CHECK (response_cache_ttl_seconds BETWEEN 0 AND 3600),
  updated_by_user_id INTEGER REFERENCES public.users(id)
    ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.ai_supervisor_settings (singleton_id)
VALUES (TRUE)
ON CONFLICT (singleton_id) DO NOTHING;

CREATE TABLE public.ai_request_claims (
  request_key CHAR(64) PRIMARY KEY
    CHECK (request_key ~ '^[0-9a-f]{64}$'),
  request_id UUID NOT NULL UNIQUE,
  status VARCHAR(16) NOT NULL DEFAULT 'IN_PROGRESS'
    CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  CHECK (expires_at > claimed_at)
);

CREATE INDEX ai_request_claims_expiry_idx
  ON public.ai_request_claims (expires_at);

CREATE TABLE public.ai_response_cache (
  cache_key CHAR(64) PRIMARY KEY
    CHECK (cache_key ~ '^[0-9a-f]{64}$'),
  provider_id BIGINT REFERENCES public.ai_provider_configs(id)
    ON DELETE SET NULL,
  model_name VARCHAR(80) NOT NULL,
  response_text VARCHAR(8192) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > created_at)
);

CREATE INDEX ai_response_cache_expiry_idx
  ON public.ai_response_cache (expires_at);

CREATE TABLE public.ai_provider_usage_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id UUID NOT NULL,
  provider_id BIGINT REFERENCES public.ai_provider_configs(id)
    ON DELETE SET NULL,
  attempt_number SMALLINT NOT NULL CHECK (attempt_number BETWEEN 1 AND 10),
  agent_role VARCHAR(40) NOT NULL,
  execution_mode VARCHAR(32) NOT NULL
    CHECK (execution_mode IN (
      'SINGLE_PROVIDER', 'AUTOMATIC_FAILOVER', 'MULTI_AI_CONSENSUS'
    )),
  status VARCHAR(20) NOT NULL
    CHECK (status IN (
      'SUCCESS', 'FAILURE', 'BLOCKED', 'CACHE_HIT', 'RATE_LIMITED'
    )),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  estimated_cost_usd NUMERIC(12, 8)
    CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0),
  reported_cost_usd NUMERIC(12, 8)
    CHECK (reported_cost_usd IS NULL OR reported_cost_usd >= 0),
  response_ms INTEGER CHECK (response_ms IS NULL OR response_ms >= 0),
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  failover BOOLEAN NOT NULL DEFAULT FALSE,
  rate_limited BOOLEAN NOT NULL DEFAULT FALSE,
  sanitized_error_code VARCHAR(40),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (request_id, provider_id, attempt_number)
);

CREATE INDEX ai_provider_usage_events_created_idx
  ON public.ai_provider_usage_events (created_at DESC);

CREATE INDEX ai_provider_usage_events_provider_created_idx
  ON public.ai_provider_usage_events (provider_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_ai_provider_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'AI provider audit history is append-only';
END;
$$;

DROP TRIGGER IF EXISTS ai_provider_audit_append_only
  ON public.ai_provider_audit_log;

CREATE TRIGGER ai_provider_audit_append_only
BEFORE UPDATE OR DELETE ON public.ai_provider_audit_log
FOR EACH ROW EXECUTE FUNCTION public.prevent_ai_provider_audit_mutation();

ALTER TABLE public.ai_supervisor_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_supervisor_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_request_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_request_claims FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_response_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_response_cache FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_usage_events FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.ai_supervisor_settings,
  public.ai_request_claims,
  public.ai_response_cache,
  public.ai_provider_usage_events
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON SEQUENCE public.ai_provider_usage_events_id_seq
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON public.ai_provider_audit_log
FROM PUBLIC, anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE ON public.ai_supervisor_settings
TO service_role;

GRANT SELECT, INSERT, UPDATE ON public.ai_request_claims
TO service_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_response_cache
TO service_role;

GRANT SELECT, INSERT ON public.ai_provider_usage_events
TO service_role;

GRANT USAGE, SELECT ON SEQUENCE public.ai_provider_usage_events_id_seq
TO service_role;

GRANT SELECT, INSERT ON public.ai_provider_audit_log
TO service_role;

REVOKE ALL ON FUNCTION public.prevent_ai_provider_audit_mutation()
FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.ai_supervisor_settings IS
  'Global AI dispatch controls. Defaults fail closed with emergency stop enabled, external calls disabled, and zero daily requests, tokens, and spend.';

COMMENT ON TABLE public.ai_request_claims IS
  'Short-lived idempotency claims. Stores hashes and status only; no prompts or model responses.';

COMMENT ON TABLE public.ai_response_cache IS
  'Short-lived cache of model responses to sanitized advisory inputs. TTL is bounded by global settings; never stores prompts or credentials.';

COMMENT ON TABLE public.ai_provider_usage_events IS
  'Append-only AI attempt metadata. Never stores prompts, credentials, or raw provider responses.';
