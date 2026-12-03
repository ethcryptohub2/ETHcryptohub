SELECT
  to_regclass('public.signal_quality_settings') AS signal_quality_settings,
  to_regclass('public.signal_quality_decisions') AS signal_quality_decisions;

SELECT relname, relrowsecurity
  FROM pg_class
 WHERE oid IN (
   to_regclass('public.signal_quality_settings'),
   to_regclass('public.signal_quality_decisions')
 );

SELECT tgname, tgenabled
  FROM pg_trigger
 WHERE tgrelid = to_regclass('public.square_signal_events')
   AND tgname = 'trg_require_square_quality_approval'
   AND NOT tgisinternal;
