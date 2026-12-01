SELECT
  table_name,
  column_name,
  character_maximum_length,
  character_maximum_length >= 32 AS supports_automatic_public_posting
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'square_settings'
  AND column_name = 'publishing_mode';
