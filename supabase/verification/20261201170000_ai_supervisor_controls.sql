SELECT
  c.relname AS table_name,
  c.relrowsecurity AS row_level_security,
  c.relforcerowsecurity AS forced_row_level_security,
  has_table_privilege('anon', c.oid, 'SELECT') AS anon_can_select,
  has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_can_select,
  has_table_privilege('service_role', c.oid, 'SELECT') AS service_role_can_select
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
    'ai_provider_configs',
    'ai_provider_usage',
    'ai_provider_audit_log',
    'ai_advisory_agents',
    'ai_advisory_agent_audit',
    'ai_supervisor_settings',
    'ai_request_claims',
    'ai_response_cache',
    'ai_provider_usage_events'
  )
ORDER BY c.relname;

SELECT
  singleton_id,
  emergency_stop,
  external_calls_enabled,
  execution_mode,
  daily_request_limit,
  daily_token_limit,
  daily_spend_limit_usd,
  response_cache_ttl_seconds
FROM public.ai_supervisor_settings
WHERE singleton_id = TRUE;

SELECT
  provider_type,
  api_base_url,
  model_name,
  enabled,
  is_free_tier,
  free_eligibility_verified
FROM public.ai_provider_configs
WHERE provider_type IN (
  'OPENAI', 'GEMINI', 'DEEPSEEK', 'GROQ', 'OPENROUTER',
  'XAI', 'ANTHROPIC', 'OLLAMA', 'CUSTOM'
)
ORDER BY priority, id;

SELECT
  has_table_privilege('anon', 'public.ai_provider_audit_log', 'INSERT') AS anon_can_insert,
  has_table_privilege('authenticated', 'public.ai_provider_audit_log', 'INSERT') AS authenticated_can_insert,
  has_table_privilege('service_role', 'public.ai_provider_audit_log', 'INSERT') AS service_role_can_insert,
  has_table_privilege('service_role', 'public.ai_provider_audit_log', 'UPDATE') AS service_role_can_update,
  has_table_privilege('service_role', 'public.ai_provider_audit_log', 'DELETE') AS service_role_can_delete;
