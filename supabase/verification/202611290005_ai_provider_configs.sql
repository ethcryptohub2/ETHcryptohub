SELECT
  c.relname AS table_name,
  c.relrowsecurity AS row_level_security,
  c.relforcerowsecurity AS row_level_security_forced,
  NOT EXISTS (
    SELECT 1
    FROM information_schema.role_table_grants g
    WHERE g.table_schema = 'public'
      AND g.table_name = c.relname
      AND g.grantee IN ('anon', 'authenticated')
  ) AS no_browser_table_grants
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
    'ai_provider_configs',
    'ai_provider_usage',
    'ai_provider_audit_log'
  )
ORDER BY table_name;

SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated
FROM pg_constraint
WHERE conrelid = 'public.ai_provider_configs'::regclass
  AND conname IN ('ai_provider_type_check', 'ai_provider_timeout_check', 'ai_provider_priority_check')
ORDER BY conname;
