-- Staging-only additive migration: allow full Binance Futures universe
-- (USD-M USDT/USDC/TradFi/Delivery and COIN-M) in scanner_coin_configs
-- while preserving all existing 673 rows and their is_enabled choices.

ALTER TABLE public.scanner_coin_configs
  ALTER COLUMN symbol TYPE VARCHAR(48),
  ALTER COLUMN base_asset TYPE VARCHAR(32),
  ALTER COLUMN exchange TYPE VARCHAR(24),
  ALTER COLUMN contract_type TYPE VARCHAR(32);

ALTER TABLE public.scanner_coin_configs
  DROP CONSTRAINT IF EXISTS scanner_coin_configs_quote_asset_check,
  DROP CONSTRAINT IF EXISTS scanner_coin_configs_contract_type_check,
  DROP CONSTRAINT IF EXISTS scanner_coin_configs_exchange_check;

ALTER TABLE public.scanner_coin_configs
  ADD CONSTRAINT scanner_coin_configs_quote_asset_check
    CHECK (char_length(quote_asset) BETWEEN 1 AND 16),
  ADD CONSTRAINT scanner_coin_configs_contract_type_check
    CHECK (char_length(contract_type) BETWEEN 3 AND 32),
  ADD CONSTRAINT scanner_coin_configs_exchange_check
    CHECK (exchange IN ('BINANCE', 'BINANCE_COINM'));

GRANT SELECT ON public.futures_universe_contracts TO smartexit_cf_customer_staging, smartexit_cf_stage_reader;
GRANT SELECT ON public.asset_sector_classifications TO smartexit_cf_customer_staging, smartexit_cf_stage_reader;
GRANT SELECT ON public.daily_market_universe_snapshots TO smartexit_cf_customer_staging, smartexit_cf_stage_reader;
GRANT SELECT ON public.futures_contract_lifecycle_events TO smartexit_cf_customer_staging, smartexit_cf_stage_reader;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'futures_universe_contracts' AND policyname = 'cf_customer_futures_universe_read'
  ) THEN
    CREATE POLICY cf_customer_futures_universe_read ON public.futures_universe_contracts
      FOR SELECT TO smartexit_cf_customer_staging, smartexit_cf_stage_reader USING (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'asset_sector_classifications' AND policyname = 'cf_customer_asset_sectors_read'
  ) THEN
    CREATE POLICY cf_customer_asset_sectors_read ON public.asset_sector_classifications
      FOR SELECT TO smartexit_cf_customer_staging, smartexit_cf_stage_reader USING (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'daily_market_universe_snapshots' AND policyname = 'cf_customer_daily_universe_read'
  ) THEN
    CREATE POLICY cf_customer_daily_universe_read ON public.daily_market_universe_snapshots
      FOR SELECT TO smartexit_cf_customer_staging, smartexit_cf_stage_reader USING (true);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'futures_contract_lifecycle_events' AND policyname = 'cf_customer_lifecycle_events_read'
  ) THEN
    CREATE POLICY cf_customer_lifecycle_events_read ON public.futures_contract_lifecycle_events
      FOR SELECT TO smartexit_cf_customer_staging, smartexit_cf_stage_reader USING (true);
  END IF;
END $$;
