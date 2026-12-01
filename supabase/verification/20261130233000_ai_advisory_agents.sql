SELECT
  c.relname AS table_name,
  c.relrowsecurity AS row_level_security,
  c.relforcerowsecurity AS force_row_level_security,
  has_table_privilege('anon', c.oid, 'SELECT') AS anon_can_select,
  has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_can_select,
  has_table_privilege('service_role', c.oid, 'SELECT') AS service_role_can_select
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('ai_advisory_agents', 'ai_advisory_agent_audit')
ORDER BY c.relname;
