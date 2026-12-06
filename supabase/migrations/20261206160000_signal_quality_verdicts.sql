ALTER TABLE public.signal_quality_decisions
  ADD COLUMN IF NOT EXISTS decision_status VARCHAR(8) NOT NULL DEFAULT 'WAIT'
    CHECK (decision_status IN ('APPROVE', 'REJECT', 'WAIT')),
  ADD COLUMN IF NOT EXISTS risk_flags JSONB NOT NULL DEFAULT '[]'::JSONB
    CHECK (jsonb_typeof(risk_flags) = 'array');

CREATE INDEX IF NOT EXISTS signal_quality_decisions_status_created_idx
  ON public.signal_quality_decisions (decision_status, created_at DESC);
