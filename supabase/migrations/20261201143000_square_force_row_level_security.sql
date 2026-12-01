BEGIN;

ALTER TABLE public.square_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_credentials FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_signal_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_post_queue FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_post_history FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_daily_quota FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_audit_logs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_worker_heartbeats FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_media_assets FORCE ROW LEVEL SECURITY;
ALTER TABLE public.square_notification_events FORCE ROW LEVEL SECURITY;

COMMIT;
