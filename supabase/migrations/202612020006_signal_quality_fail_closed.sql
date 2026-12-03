BEGIN;

ALTER TABLE public.market_signals
  ALTER COLUMN quality_approved SET DEFAULT FALSE;

CREATE OR REPLACE FUNCTION public.signal_quality_allows(p_signal_id BIGINT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1
        FROM public.signal_quality_settings
       WHERE id = 1
         AND enabled
         AND customer_enforcement_enabled
         AND NOT shadow_mode
    ) THEN TRUE
    ELSE EXISTS (
      SELECT 1
        FROM public.market_signals signal
        JOIN public.signal_quality_decisions decision
          ON decision.id = signal.quality_decision_id
         AND decision.signal_id = signal.id
       WHERE signal.id = p_signal_id
         AND signal.quality_approved
         AND decision.deterministic_approved
         AND decision.effective_approved
         AND NOT decision.shadow_mode
    )
  END;
$$;

REVOKE ALL ON FUNCTION public.signal_quality_allows(BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signal_quality_allows(BIGINT) TO service_role;

CREATE OR REPLACE FUNCTION public.require_square_quality_approval() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM public.market_signals signal
     WHERE signal.id = NEW.signal_id
       AND signal.expires_at > NEW.event_timestamp
  ) OR NOT public.signal_quality_allows(NEW.signal_id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
