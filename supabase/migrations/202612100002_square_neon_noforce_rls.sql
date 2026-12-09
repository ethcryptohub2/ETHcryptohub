-- Neon Staging: FORCE RLS with no policies blocked SECURITY DEFINER Square enqueue
-- inserts, which rolled back signal_events and starved square_post_queue.
-- Keep RLS enabled; do not FORCE so the table owner / trigger functions can write.

ALTER TABLE IF EXISTS public.square_signal_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.square_post_queue NO FORCE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.square_post_history NO FORCE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.square_media_assets NO FORCE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.square_audit_logs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.square_daily_quota NO FORCE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.square_worker_heartbeats NO FORCE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.square_notification_events NO FORCE ROW LEVEL SECURITY;
