-- Staging-only minimal EXECUTE grant for public.normalize_signal_symbol(text).
-- Required by market_signals guardian expression indexes when smartexit_cf_customer_staging
-- inserts or updates public.market_signals.
-- NOT applied automatically; requires explicit owner approval.

GRANT EXECUTE ON FUNCTION public.normalize_signal_symbol(text) TO smartexit_cf_customer_staging;

-- Rollback:
-- REVOKE EXECUTE ON FUNCTION public.normalize_signal_symbol(text) FROM smartexit_cf_customer_staging;
