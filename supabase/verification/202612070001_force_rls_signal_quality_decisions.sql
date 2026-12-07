SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS rls_forced,
       has_table_privilege('anon', c.oid, 'SELECT') AS anon_can_select,
       has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_can_select,
       has_table_privilege('service_role', c.oid, 'SELECT') AS service_role_can_select,
       has_table_privilege('service_role', c.oid, 'INSERT') AS service_role_can_insert,
       has_table_privilege('service_role', c.oid, 'UPDATE') AS service_role_can_update
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public'
   AND c.relname IN (
     'signal_quality_decisions',
     'signal_quality_settings',
     'trading_cycles',
     'flash_announcements',
     'flash_announcement_recipients',
     'flash_announcement_receipts',
     'flash_announcement_audit_events'
   )
 ORDER BY c.relname;
