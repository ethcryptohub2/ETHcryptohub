SELECT
  conname,
  pg_get_constraintdef(oid) AS definition,
  convalidated
FROM pg_constraint
WHERE conrelid = 'public.binance_demo_reconciliation_records'::regclass
  AND conname = 'demo_reconciliation_symbol_identity_key';
