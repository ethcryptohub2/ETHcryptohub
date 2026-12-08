-- Keep the scanner candle snapshot from pinning Supavisor in ClientWrite.
CREATE OR REPLACE FUNCTION public.limit_scanner_candle_snapshot()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.key = 'scanner_candle_cache_snapshot'
     AND pg_column_size(NEW.value_json) > 262144 THEN
    NEW.value_json := '{"entries":0,"skipped":"oversized-snapshot"}'::jsonb;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS limit_scanner_candle_snapshot ON public.app_settings;
CREATE TRIGGER limit_scanner_candle_snapshot
BEFORE INSERT OR UPDATE ON public.app_settings
FOR EACH ROW
EXECUTE FUNCTION public.limit_scanner_candle_snapshot();
