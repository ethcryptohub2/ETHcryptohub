SELECT
  column_name,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'square_settings'
  AND column_name = 'minimum_interval_seconds';

SELECT
  column_name,
  data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'square_post_queue'
  AND column_name IN ('custom_content_edited', 'scheduled_for', 'cancelled_at', 'cancelled_by_admin_id')
ORDER BY column_name;

SELECT
  conname,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.square_post_queue'::regclass
  AND conname = 'square_post_queue_status_check';
