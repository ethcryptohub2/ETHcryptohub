BEGIN;

ALTER TABLE public.signal_quality_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.signal_quality_decisions FORCE ROW LEVEL SECURITY;

ALTER TABLE public.signal_quality_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.signal_quality_settings FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.signal_quality_decisions,
  public.signal_quality_settings
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON SEQUENCE
  public.signal_quality_decisions_id_seq
FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.signal_quality_decisions,
  public.signal_quality_settings
TO service_role;

GRANT USAGE, SELECT ON SEQUENCE
  public.signal_quality_decisions_id_seq
TO service_role;

COMMIT;
