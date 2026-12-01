BEGIN;

ALTER TABLE public.square_post_queue
  ALTER COLUMN status TYPE VARCHAR(32);

ALTER TABLE public.square_post_history
  ALTER COLUMN status TYPE VARCHAR(32);

COMMIT;
