BEGIN;

LOCK TABLE public.binance_demo_reconciliation_records
IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  old_constraint TEXT;
  constraint_count INTEGER;
BEGIN
  SELECT COUNT(*), MIN(c.conname::TEXT)
    INTO constraint_count, old_constraint
    FROM pg_constraint c
   WHERE c.conrelid =
     'public.binance_demo_reconciliation_records'::regclass
     AND c.contype = 'u'
     AND pg_get_constraintdef(c.oid) =
       'UNIQUE (user_id, record_type, exchange_id)';

  IF constraint_count <> 1 THEN
    RAISE EXCEPTION
      'Expected exactly one legacy reconciliation constraint';
  END IF;

  EXECUTE format(
    'ALTER TABLE public.binance_demo_reconciliation_records DROP CONSTRAINT %I',
    old_constraint
  );
END $$;

ALTER TABLE public.binance_demo_reconciliation_records
ADD CONSTRAINT demo_reconciliation_symbol_identity_key
UNIQUE (user_id, symbol, record_type, exchange_id);

COMMIT;