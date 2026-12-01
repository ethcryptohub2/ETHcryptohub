SELECT
  c.relname AS table_name,
  c.relrowsecurity AS row_level_security,
  NOT EXISTS (
    SELECT 1
    FROM information_schema.role_table_grants g
    WHERE g.table_schema = 'public'
      AND g.table_name = c.relname
      AND g.grantee = 'anon'
  ) AS no_anon_table_grants
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname = 'adaptive_protection_settings';

SELECT column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'trade_executions'
  AND column_name IN (
    'max_favorable_progress',
    'max_favorable_price',
    'mfe_percent',
    'progressive_sl_stage',
    'progressive_sl_price',
    'last_progressive_sl_update_at'
  )
ORDER BY column_name;
