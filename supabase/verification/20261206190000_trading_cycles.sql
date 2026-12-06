SELECT
  to_regclass('public.trading_cycles') AS trading_cycles_table,
  EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'market_signals' AND column_name = 'cycle_id'
  ) AS market_signals_cycle_id_present,
  EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'market_signals' AND column_name = 'archived_cycle_id'
  ) AS market_signals_archived_cycle_id_present,
  EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'trade_executions' AND column_name = 'cycle_id'
  ) AS trade_executions_cycle_id_present,
  EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'trade_executions' AND column_name = 'archived_cycle_id'
  ) AS trade_executions_archived_cycle_id_present,
  EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'signal_quality_decisions' AND column_name = 'cycle_id'
  ) AS signal_quality_decisions_cycle_id_present,
  EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'signal_quality_decisions' AND column_name = 'archived_cycle_id'
  ) AS signal_quality_decisions_archived_cycle_id_present;

SELECT indexname, indexdef
  FROM pg_indexes
 WHERE schemaname = 'public'
   AND indexname IN (
     'trading_cycles_one_active_per_env_idx',
     'trading_cycles_env_number_idx',
     'market_signals_cycle_idx',
     'trade_executions_cycle_idx',
     'signal_quality_decisions_cycle_idx'
   )
 ORDER BY indexname;

SELECT c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS rls_forced,
       has_table_privilege('anon', c.oid, 'SELECT') AS anon_can_select,
       has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_can_select
  FROM pg_class c
 WHERE c.oid = 'public.trading_cycles'::regclass;

SELECT environment, status, COUNT(*)::int AS cycle_count
  FROM public.trading_cycles
 GROUP BY environment, status
 ORDER BY environment, status;
