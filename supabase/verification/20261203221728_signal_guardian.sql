SELECT column_name, data_type, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'signal_quality_settings'
  AND column_name = 'symbol_cooldown_minutes';

SELECT conname, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.signal_quality_settings'::regclass
  AND conname = 'signal_quality_settings_symbol_cooldown_check';

SELECT public.normalize_signal_symbol('btc/usdt:usdt') AS normalized_symbol;

SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'market_signals_guardian_normalized_active_idx',
    'market_signals_guardian_normalized_closed_idx',
    'signal_quality_decision_events_history_idx',
    'signal_quality_decision_events_reason_idx'
  )
ORDER BY indexname;

SELECT c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS rls_forced,
       has_table_privilege('anon', c.oid, 'SELECT') AS anon_can_select,
       has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_can_select
FROM pg_class c
WHERE c.oid = 'public.signal_quality_decision_events'::regclass;
