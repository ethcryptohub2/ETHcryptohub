BEGIN;

ALTER TABLE public.square_settings
  ALTER COLUMN minimum_interval_seconds SET DEFAULT 1800;

UPDATE public.square_settings
   SET minimum_interval_seconds = 1800
 WHERE id = 1 AND minimum_interval_seconds = 20;

ALTER TABLE public.square_post_queue
  DROP CONSTRAINT IF EXISTS square_post_queue_status_check;

ALTER TABLE public.square_post_queue
  ADD CONSTRAINT square_post_queue_status_check
  CHECK (status IN (
    'PENDING','PROCESSING','PUBLISHED','DRY_RUN','AWAITING_APPROVAL',
    'SCHEDULED','FAILED','RETRY_SCHEDULED','QUOTA_HOLD','STALE',
    'CANCELLED','UNKNOWN_SUBMISSION_OUTCOME'
  ));

ALTER TABLE public.square_post_queue
  ADD COLUMN IF NOT EXISTS custom_content_edited BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by_admin_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS square_post_queue_scheduled_idx
  ON public.square_post_queue(scheduled_for ASC)
  WHERE status IN ('PENDING','SCHEDULED','RETRY_SCHEDULED');

COMMIT;
