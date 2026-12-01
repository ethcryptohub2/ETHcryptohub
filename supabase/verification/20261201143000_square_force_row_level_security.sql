SELECT
  c.relname AS table_name,
  c.relrowsecurity AS row_level_security_enabled,
  c.relforcerowsecurity AS row_level_security_forced,
  NOT EXISTS (
    SELECT 1
      FROM information_schema.role_table_grants g
     WHERE g.table_schema = 'public'
       AND g.table_name = c.relname
       AND g.grantee IN ('anon', 'authenticated')
  ) AS browser_roles_have_no_table_grants,
  has_table_privilege('service_role', c.oid, 'SELECT')
    AND has_table_privilege('service_role', c.oid, 'INSERT')
    AND has_table_privilege('service_role', c.oid, 'UPDATE')
    AND has_table_privilege('service_role', c.oid, 'DELETE') AS service_role_has_required_privileges,
  COALESCE((SELECT rolbypassrls FROM pg_roles WHERE rolname = 'service_role'), FALSE)
    AS service_role_bypasses_rls,
  has_sequence_privilege('service_role', 'public.square_signal_events_id_seq', 'USAGE')
    AND has_sequence_privilege('service_role', 'public.square_post_queue_id_seq', 'USAGE')
    AND has_sequence_privilege('service_role', 'public.square_post_history_id_seq', 'USAGE')
    AND has_sequence_privilege('service_role', 'public.square_audit_logs_id_seq', 'USAGE')
    AND has_sequence_privilege('service_role', 'public.square_media_assets_id_seq', 'USAGE')
    AND has_sequence_privilege('service_role', 'public.square_notification_events_id_seq', 'USAGE')
    AS service_role_has_required_sequence_usage
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
    'square_settings',
    'square_credentials',
    'square_signal_events',
    'square_post_queue',
    'square_post_history',
    'square_daily_quota',
    'square_audit_logs',
    'square_worker_heartbeats',
    'square_media_assets',
    'square_notification_events'
  )
ORDER BY c.relname;
