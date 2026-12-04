-- Durable one-time claim for Admin Demo signed read approval (Staging only).
CREATE TABLE IF NOT EXISTS public.admin_demo_read_claims (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  admin_user_id INTEGER NOT NULL,
  approval_sha TEXT NOT NULL,
  approval_until TIMESTAMPTZ NOT NULL,
  claim_key TEXT NOT NULL UNIQUE,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consumed_at TIMESTAMPTZ,
  result_status TEXT,
  result_summary JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS admin_demo_read_claims_provider_admin_idx
  ON public.admin_demo_read_claims (provider, admin_user_id, claimed_at DESC);

ALTER TABLE public.admin_demo_read_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_demo_read_claims FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.admin_demo_read_claims_id_seq FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.admin_demo_read_claims TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.admin_demo_read_claims_id_seq TO service_role;
