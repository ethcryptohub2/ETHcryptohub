-- Read-only verification queries for 20261206180000_admin_flash_messaging.sql

SELECT
  to_regclass('public.flash_announcements') AS flash_announcements,
  to_regclass('public.flash_announcement_recipients') AS flash_announcement_recipients,
  to_regclass('public.flash_announcement_receipts') AS flash_announcement_receipts,
  to_regclass('public.flash_announcement_audit_events') AS flash_announcement_audit_events;

SELECT
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS force_rls_enabled
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
    'flash_announcements',
    'flash_announcement_recipients',
    'flash_announcement_receipts',
    'flash_announcement_audit_events'
  )
ORDER BY c.relname;

SELECT
  table_name,
  grantee,
  privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name IN (
    'flash_announcements',
    'flash_announcement_recipients',
    'flash_announcement_receipts',
    'flash_announcement_audit_events'
  )
  AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
ORDER BY table_name, grantee, privilege_type;

SELECT
  status,
  target_mode,
  COUNT(*) AS announcement_count
FROM public.flash_announcements
GROUP BY status, target_mode
ORDER BY status, target_mode;
