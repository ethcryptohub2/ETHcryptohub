# SmartExit Binance Market-Data Integrity Report

**Staging Neon:** `dawn-frog-59617939` / `br-odd-bread-bi04vdnn` / `smartexit_clean_staging`

---

## 1. Native Binance Catalog vs Staging Eligible Universe

- **Live Non-Cloudflare Binance `exchangeInfo` (`BOM78-P3`):** `968` total symbols, `705` perpetuals, **`520` `TRADING` `USDT` perpetuals**.
- **Staging Neon `scanner_coin_configs` (`BINANCE` `USDT` `PERPETUAL` `TRADING` `is_enabled=true`):** **`517` symbols** (preserved intact via `isCompleteExchangeInfoReplacement()` fail-closed guard on `403`).
- **Contract / Status Integrity:**
  - `parseBinanceUsdtPerpetuals()` validates `contractType === 'PERPETUAL'`, `quoteAsset === 'USDT'`, alphanumeric symbol/base invariants, and `symbol === baseAsset + quoteAsset`.
  - `64` non-USDT/COIN-M rows (`40` USDC, `20` COIN-M `USD_PERP`, `2` U, `2` USD1) remain preserved in `scanner_coin_configs` and excluded from `failoverActive` cycles.

## 2. Provenance, Freshness & Execution Isolation

- **Catalog vs Research Separation:**
  - `getBinanceCatalogCacheStatus()` explicitly tracks `fetchedAt`, `ageMs`, and `isStale` — stale catalogs are never marked fresh.
  - `ALT_SHADOW_PUBLIC_CEX` (`BYBIT_PUBLIC`, `OKX_PUBLIC`, `GATEIO_PUBLIC`) enforces `normalizeCandleSeries()` freshness/gap checks and remains strictly **`executionEligible = false`**.
  - No alternative-exchange candle or symbol is ever labeled as `BINANCE`-origin execution data.
- **Safety Gates Confirmed:** `BINANCE_FUTURES_TRADING_ENABLED=false`, `BINANCE_FUTURES_LIVE_TRADING_ENABLED=false`, `BINANCE_FUTURES_DEMO_TRADING_ENABLED=false`, `DEMO_ORDER_DISPATCH_ENABLED=false`, `high_risk_scalping_settings.enabled=false`.
