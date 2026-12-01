BEGIN;

ALTER TABLE public.square_settings
  ADD COLUMN IF NOT EXISTS notification_preferences JSONB NOT NULL
    DEFAULT '{"publish_succeeded":true,"publish_failed":true,"quota_exhausted":true,"worker_failed":true}'::JSONB;

ALTER TABLE public.square_post_queue
  ADD COLUMN IF NOT EXISTS submission_started_at TIMESTAMPTZ;

UPDATE public.square_settings
   SET event_toggles = COALESCE(event_toggles, '{}'::JSONB) ||
     '{"TRAILING_ACTIVATED":false,"TRAILING_UPDATED":false,"TRAILING_EXIT":false}'::JSONB
 WHERE id=1;

CREATE TABLE IF NOT EXISTS public.square_notification_events (
  id BIGSERIAL PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  event_type VARCHAR(32) NOT NULL
    CHECK (event_type IN ('PUBLISH_SUCCEEDED','PUBLISH_FAILED','QUOTA_EXHAUSTED','WORKER_FAILED')),
  queue_id BIGINT REFERENCES public.square_post_queue(id) ON DELETE SET NULL,
  worker_id TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::JSONB CHECK (jsonb_typeof(details)='object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS square_notification_events_created_idx
  ON public.square_notification_events(created_at DESC);

ALTER TABLE public.square_notification_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.square_notification_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.square_notification_events TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.square_notification_events_id_seq TO service_role;

COMMIT;
