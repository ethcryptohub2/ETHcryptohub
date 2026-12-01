BEGIN;

ALTER TABLE public.square_settings
  ALTER COLUMN publishing_mode TYPE VARCHAR(32);

COMMIT;
