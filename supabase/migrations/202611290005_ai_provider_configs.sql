-- AI Provider Configuration table for the Admin Dynamic AI API Management (Task 6)
-- Supports multiple providers with encrypted keys, priority, failover, and audit log.

CREATE TABLE IF NOT EXISTS public.ai_provider_configs (
  id                    BIGSERIAL PRIMARY KEY,
  provider_name         VARCHAR(60)  NOT NULL,                 -- Display name, e.g. "OpenAI GPT-4o"
  provider_type         VARCHAR(40)  NOT NULL,                 -- API format: OPENAI | GEMINI | DEEPSEEK | GROQ | OPENROUTER | OLLAMA | CUSTOM
  api_base_url          TEXT         NOT NULL,                 -- e.g. https://api.openai.com/v1
  api_key_encrypted     TEXT         NOT NULL DEFAULT '',      -- AES-256-GCM encrypted; empty = not configured
  api_key_last4         VARCHAR(4)   NOT NULL DEFAULT '',      -- Last 4 chars of key for display only
  model_name            VARCHAR(80)  NOT NULL,                 -- e.g. gpt-4o
  api_version           VARCHAR(20)  NOT NULL DEFAULT '',      -- Optional e.g. 2024-02-15-preview
  priority              SMALLINT     NOT NULL DEFAULT 10,      -- Lower = higher priority (1 = primary)
  enabled               BOOLEAN      NOT NULL DEFAULT TRUE,
  is_free_tier          BOOLEAN      NOT NULL DEFAULT FALSE,
  daily_request_limit   INTEGER      NOT NULL DEFAULT 100,
  monthly_cost_limit_usd NUMERIC(8,2) NOT NULL DEFAULT 10.00,
  timeout_ms            INTEGER      NOT NULL DEFAULT 15000,
  cooldown_ms           INTEGER      NOT NULL DEFAULT 5000,
  failures_before_open  SMALLINT     NOT NULL DEFAULT 3,
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by_user_id    INTEGER      REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by_user_id    INTEGER      REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT ai_provider_type_check CHECK (
    provider_type IN ('OPENAI','GEMINI','DEEPSEEK','GROQ','OPENROUTER','OLLAMA','CUSTOM')
  ),
  CONSTRAINT ai_provider_timeout_check CHECK (timeout_ms BETWEEN 1000 AND 60000),
  CONSTRAINT ai_provider_priority_check CHECK (priority BETWEEN 1 AND 100)
);

CREATE INDEX IF NOT EXISTS idx_ai_provider_configs_priority ON public.ai_provider_configs (priority, enabled);

-- AI Provider Failover & Usage statistics (in-memory in gateway, persisted hourly)
CREATE TABLE IF NOT EXISTS public.ai_provider_usage (
  id                BIGSERIAL PRIMARY KEY,
  provider_id       BIGINT       NOT NULL REFERENCES public.ai_provider_configs(id) ON DELETE CASCADE,
  period_hour       TIMESTAMPTZ  NOT NULL,   -- Truncated to hour
  requests_total    INTEGER      NOT NULL DEFAULT 0,
  requests_ok       INTEGER      NOT NULL DEFAULT 0,
  requests_failed   INTEGER      NOT NULL DEFAULT 0,
  estimated_cost_usd NUMERIC(8,4) NOT NULL DEFAULT 0,
  last_error        TEXT,
  last_ok_at        TIMESTAMPTZ,
  last_error_at     TIMESTAMPTZ,
  CONSTRAINT uq_ai_provider_usage UNIQUE (provider_id, period_hour)
);

-- Admin audit log for provider configuration changes
CREATE TABLE IF NOT EXISTS public.ai_provider_audit_log (
  id              BIGSERIAL PRIMARY KEY,
  provider_id     BIGINT       REFERENCES public.ai_provider_configs(id) ON DELETE SET NULL,
  admin_user_id   INTEGER      NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  action          VARCHAR(40)  NOT NULL,   -- CREATED | UPDATED | KEY_REPLACED | ENABLED | DISABLED | DELETED
  previous_values JSONB        NOT NULL DEFAULT '{}',
  new_values      JSONB        NOT NULL DEFAULT '{}',
  ip_address      INET,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_audit_created ON public.ai_provider_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_audit_provider ON public.ai_provider_audit_log (provider_id, created_at DESC);

-- Enable RLS, server-side access only
ALTER TABLE public.ai_provider_configs   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_configs   FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_usage     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_usage     FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_provider_audit_log FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.ai_provider_configs,
              public.ai_provider_usage,
              public.ai_provider_audit_log
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON SEQUENCE public.ai_provider_configs_id_seq,
                        public.ai_provider_usage_id_seq,
                        public.ai_provider_audit_log_id_seq
FROM PUBLIC, anon, authenticated;

GRANT ALL ON public.ai_provider_configs,
             public.ai_provider_usage,
             public.ai_provider_audit_log TO service_role;

GRANT USAGE, SELECT ON SEQUENCE public.ai_provider_configs_id_seq,
                                  public.ai_provider_usage_id_seq,
                                  public.ai_provider_audit_log_id_seq TO service_role;

-- Seed a default disabled mock provider so the UI renders immediately
INSERT INTO public.ai_provider_configs (
  provider_name, provider_type, api_base_url, model_name, priority, enabled, is_free_tier,
  daily_request_limit, monthly_cost_limit_usd, timeout_ms, cooldown_ms, failures_before_open
) VALUES
  ('OpenAI GPT-4o',      'OPENAI',      'https://api.openai.com/v1',           'gpt-4o',               1, FALSE, FALSE, 200, 10.00, 15000, 5000, 3),
  ('Google Gemini 1.5',  'GEMINI',      'https://generativelanguage.googleapis.com/v1beta', 'gemini-1.5-flash', 2, FALSE, TRUE, 500, 0.00, 15000, 5000, 3),
  ('DeepSeek Chat',      'DEEPSEEK',    'https://api.deepseek.com/v1',         'deepseek-chat',         3, FALSE, FALSE, 100, 2.00, 15000, 5000, 3),
  ('Groq Llama3',        'GROQ',        'https://api.groq.com/openai/v1',      'llama3-70b-8192',       4, FALSE, TRUE,  300, 0.00, 10000, 3000, 3),
  ('OpenRouter Claude',  'OPENROUTER',  'https://openrouter.ai/api/v1',        'anthropic/claude-3-haiku', 5, FALSE, FALSE, 100, 5.00, 20000, 5000, 3)
ON CONFLICT DO NOTHING;

COMMENT ON TABLE public.ai_provider_configs IS
  'Admin-managed AI provider configurations. API keys stored encrypted. All providers disabled by default until keys are configured.';
