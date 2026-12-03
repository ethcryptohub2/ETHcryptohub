SELECT column_default
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND table_name = 'market_signals'
   AND column_name = 'quality_approved';

SELECT proname, prosecdef, proconfig
  FROM pg_proc
 WHERE oid = 'public.signal_quality_allows(bigint)'::regprocedure;

SELECT tgname, tgenabled
  FROM pg_trigger
 WHERE tgrelid = to_regclass('public.square_signal_events')
   AND tgname = 'trg_require_square_quality_approval'
   AND NOT tgisinternal;
