-- Per-user, per-signal "seen" state for instant signal popup system.
-- Prevents duplicate popup for the same user across tabs and sessions.
-- Does NOT delete signals from the scanner feed.

CREATE TABLE IF NOT EXISTS public.user_signal_seen (
  id             BIGSERIAL PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  signal_id      BIGINT  NOT NULL REFERENCES public.market_signals(id) ON DELETE CASCADE,
  seen_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_signal_seen UNIQUE (user_id, signal_id)
);

CREATE INDEX IF NOT EXISTS idx_user_signal_seen_user ON public.user_signal_seen (user_id);
CREATE INDEX IF NOT EXISTS idx_user_signal_seen_signal ON public.user_signal_seen (signal_id);

-- RLS enabled but all direct browser access revoked.
-- Access is mediated exclusively by authenticated server routes (service_role).
ALTER TABLE public.user_signal_seen ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_signal_seen FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_signal_seen FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.user_signal_seen_id_seq FROM PUBLIC, anon, authenticated;

-- Allow service role full access (server-side API routes only)
GRANT ALL ON public.user_signal_seen TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.user_signal_seen_id_seq TO service_role;

COMMENT ON TABLE public.user_signal_seen IS
  'Tracks which users have dismissed each signal popup. Used for per-user NEW counter. Never deletes signals from scanner feed.';
