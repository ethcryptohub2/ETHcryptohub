SELECT
  table_name,
  row_level_security,
  table_privileges_for_browser_roles
FROM (
  SELECT
    c.relname AS table_name,
    c.relrowsecurity AS row_level_security,
    NOT EXISTS (
      SELECT 1
      FROM information_schema.role_table_grants g
      WHERE g.table_schema = 'public'
        AND g.table_name = c.relname
        AND g.grantee IN ('anon', 'authenticated')
    ) AS table_privileges_for_browser_roles
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN (
      'square_settings',
      'square_credentials',
      'square_signal_events',
      'square_post_queue',
      'square_post_history',
      'square_daily_quota',
      'square_audit_logs',
      'square_worker_heartbeats',
      'square_media_assets'
    )
) tables
ORDER BY table_name;

SELECT
  column_name,
  data_type,
  column_default,
  is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'square_settings'
  AND column_name IN (
    'custom_hashtags_enabled',
    'watermark_text',
    'publishing_mode',
    'publishing_schedule',
    'templates',
    'activation_timestamp',
    'daily_post_limit',
    'daily_media_limit'
  )
ORDER BY column_name;

SELECT
  trigger_name,
  event_object_table,
  action_timing,
  event_manipulation
FROM information_schema.triggers
WHERE trigger_schema = 'public'
  AND trigger_name IN (
    'trg_enqueue_square_signal_event',
    'trg_queue_square_signal_event'
  )
ORDER BY trigger_name;

SELECT
  conname,
  pg_get_constraintdef(oid) AS definition,
  convalidated
FROM pg_constraint
WHERE conrelid IN (
  'public.square_signal_events'::regclass,
  'public.square_post_queue'::regclass,
  'public.signal_events'::regclass
)
  AND conname IN (
    'square_signal_events_source_event_id_key',
    'square_signal_events_stable_event_id_key',
    'square_post_queue_signal_event_id_key',
    'square_post_queue_chart_asset_fk',
    'signal_events_event_type_check'
  )
ORDER BY conname;
