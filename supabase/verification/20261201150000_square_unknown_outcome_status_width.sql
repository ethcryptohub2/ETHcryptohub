SELECT
  table_name,
  column_name,
  character_maximum_length,
  character_maximum_length >= 32 AS supports_unknown_submission_outcome
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (table_name, column_name) IN (
    ('square_post_queue', 'status'),
    ('square_post_history', 'status')
  )
ORDER BY table_name;
