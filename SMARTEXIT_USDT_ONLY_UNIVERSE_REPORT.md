# SmartExit USDT-Only Market Universe Report

**Branch:** `cloudflare-staging`  
**Staging Neon:** `dawn-frog-59617939` / `br-odd-bread-bi04vdnn` / `smartexit_clean_staging`

---

## 1. Eligible Market Universe

- **Total Valid Eligible Instruments:** **`517`** (`BINANCE`, `quote_asset = 'USDT'`, `contract_type = 'PERPETUAL'`, `trading_status = 'TRADING'`, `is_enabled = TRUE`, `asset_class != 'TRADFI_*'`, `517` distinct `base_asset` / `underlyingCoinKey` values).
- **Enforced in Code (`lib/scanner-coins.ts`):**
  - `isEligibleScannerCoin()` now strictly requires `exchange === 'BINANCE'`, `quote_asset === 'USDT'`, `contract_type === 'PERPETUAL'`, `bucket === 'CRYPTO_USDM_PERPETUAL'`, `trading_status === 'TRADING'`, `is_enabled === true`, valid alphanumeric `symbol` and `base_asset`.
  - `getEnabledScannerSymbols()` and `getEnabledFailoverScannerSymbols()` both query only `BINANCE` `USDT` `PERPETUAL` `TRADING` rows and pass through `deduplicateCanonicalScannerCoins()`.

## 2. Excluded Non-USDT / Incompatible Instruments (Preserved in DB, Excluded from Scanner)

| Category | Count | Examples |
|---|---|---|
| `BINANCE` `USDC` `PERPETUAL` (`is_enabled=true`) | `40` | `BTCUSDC`, `ETHUSDC`, `1000BONKUSDC`, `AAVEUSDC` |
| `BINANCE_COINM` `USD` `PERPETUAL` (`is_enabled=true`) | `20` | `BTCUSD_PERP`, `BNBUSD_PERP`, `ADAUSD_PERP` |
| `BINANCE` `U` `PERPETUAL` (`is_enabled=true`) | `2` | `BTCU` |
| `BINANCE` `USD1` `PERPETUAL` (`is_enabled=true`) | `2` | `BTCUSD1` |
| `TRADIFI_PERPETUAL` / Delivery / Disabled (`is_enabled=false`) | `427` | `BTCDOMUSDT`, `BTCUSD_261225`, `OLDUSDT` |
| **Total Excluded from Active Scanner** | **`491`** | (`1,008` total `scanner_coin_configs` rows − `517` eligible) |
