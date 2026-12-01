SELECT
  table_name,
  row_level_security,
  table_privileges_for_browser_roles,
  service_role_has_all_privileges
FROM (
  SELECT
    c.relname AS table_name,
    c.relrowsecurity AS row_level_security,
    NOT EXISTS (
      SELECT 1
      FROM information_schema.role_table_grants g
      WHERE g.table_schema='public'
        AND g.table_name=c.relname
        AND g.grantee IN ('anon','authenticated')
    ) AS table_privileges_for_browser_roles,
    has_table_privilege('service_role', 'public.' || c.relname, 'SELECT')
      AND has_table_privilege('service_role', 'public.' || c.relname, 'INSERT')
      AND has_table_privilege('service_role', 'public.' || c.relname, 'UPDATE')
      AND has_table_privilege('service_role', 'public.' || c.relname, 'DELETE') AS service_role_has_all_privileges
  FROM pg_class c
  JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public'
    AND c.relname IN ('square_settings','square_post_queue','square_notification_events')
) relations
ORDER BY table_name;

SELECT table_name,column_name,data_type,is_nullable,column_default
FROM information_schema.columns
WHERE table_schema='public'
  AND (
    (table_name='square_settings' AND column_name='notification_preferences')
    OR (table_name='square_post_queue' AND column_name='submission_started_at')
  )
ORDER BY table_name,column_name;

SELECT event_type,
       COALESCE(event_toggles->>event_type,'false') AS enabled
FROM public.square_settings
CROSS JOIN (VALUES ('TRAILING_ACTIVATED'),('TRAILING_UPDATED'),('TRAILING_EXIT')) AS trailing(event_type)
WHERE id=1
ORDER BY event_type;

SELECT conname,pg_get_constraintdef(oid) AS definition,convalidated
FROM pg_constraint
WHERE conrelid='public.square_notification_events'::regclass
ORDER BY conname;
