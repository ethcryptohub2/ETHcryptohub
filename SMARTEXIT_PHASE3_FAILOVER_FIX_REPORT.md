# SmartExit Phase 3 — Failover Universe Fix Report

**Branch:** `cloudflare-staging`  
**Worktree:** `C:\Users\91797\.codex\worktrees\cfstage\Ethcryptohub`  

---

## 1. Root Cause Fixed
- Previously, `executeCoordinatedV2Cycle()` (`lib/scanner-scheduler.ts`) rotated through `getEnabledScannerSymbols()` (`579`–`581` rows: `517` `BINANCE` `USDT` perpetuals + `40` `USDC` + `2` `U` + `2` `USD1` + `20` `BINANCE_COINM` `USD_PERP`) even when `failoverActive = true`.
- As a result, `COIN-M` (`BNBUSD_PERP`, `BTCUSD_PERP`) and unsupported quote pairs (`BTCUSD1`, `1000BONKUSDC`, etc.) were rotated into `fetchScannerFailoverCandles()`, failing across `BYBIT_PUBLIC` → `OKX_PUBLIC` → `GATEIO_PUBLIC` → `HUB_PRIMARY`.

## 2. Implementation Summary
1. **`lib/scanner-coins.ts`:**
   - Added `isFailoverEligibleScannerCoin()` and `getEnabledFailoverScannerSymbols()`, restricting failover-active cycles to `exchange = 'BINANCE'`, `quote_asset = 'USDT'`, `contract_type = 'PERPETUAL'`, `trading_status = 'TRADING'`, `is_enabled = TRUE`, `COALESCE(asset_class, 'CRYPTO') NOT LIKE 'TRADFI_%'` (`517` symbols).
   - Preserved all `64` non-USDT/COIN-M database rows in `public.scanner_coin_configs` without disabling or modifying them.
2. **`lib/scanner-scheduler.ts`:**
   - When `failoverActive = true`, `executeCoordinatedV2Cycle()` now uses `getEnabledFailoverScannerSymbols()` (with `isCanonicalUsdtPerpetualSymbol` fallback) as `activeUniverseSymbols`.
   - `totalEligible`, `cycleCursor`, `coveragePercent`, and `scanner_rotation_state` (`eligibleCount`, `evaluatedCount`, `remainingCount`, `failedCount`, `providerDistribution`, `lastCompletedFullRotationAt`) are now computed strictly against the filtered eligible universe.
