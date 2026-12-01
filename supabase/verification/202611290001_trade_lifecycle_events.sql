SELECT
  c.relname AS table_name,
  c.relrowsecurity AS row_level_security,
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
  AND c.relname = 'trade_lifecycle_events';

SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated
FROM pg_constraint
WHERE conrelid = 'public.trade_lifecycle_events'::regclass
  AND conname = 'uq_trade_lifecycle_event';
