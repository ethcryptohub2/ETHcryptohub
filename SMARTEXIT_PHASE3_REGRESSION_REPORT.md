# SmartExit Phase 3 — Regression & Verification Report

**Branch:** `cloudflare-staging`  
**Tests Run:** `18` test suites (`96` test cases) + `npm run typecheck` + `npm run lint`

---

## 1. Test Coverage Added (`tests/phase3-failover-and-persistence.test.mjs`)
- `isFailoverEligibleScannerCoin`: verifies `BINANCE` `USDT` `PERPETUAL` `TRADING` is included while `USDC`, `U`, `USD1`, `BINANCE_COINM` (`USD_PERP`), and `TRADFI_PERPETUAL` are excluded without modifying DB rows.
- `isProviderCompatibleSymbol` & `fetchAlternativePublicCandles`: verifies `COIN-M`, `USD1`, and `U` symbols return `outcome: 'unsupported'` with `0` HTTP calls.
- `normalizeMarketDataProvider`: verifies `'OKX'` → `'OKX_PUBLIC'`, `'BYBIT'` → `'BYBIT_PUBLIC'`, `'GATEIO'` → `'GATEIO_PUBLIC'`, `'BINANCE'` → `'BINANCE'`, and `executionEligible = false` for all non-Binance providers.
- `selectScannerCycleSymbols` & `scannerCycleStateAfterRotation`: verifies clean rotation wrap on a `517`-symbol failover universe.

## 2. Safety Gates Confirmed Unchanged
- `high_risk_scalping_settings.enabled = false` (`highRiskStatus: "DISABLED"`)
- `DEMO_ORDER_DISPATCH_ENABLED = false`
- `BINANCE_FUTURES_TRADING_ENABLED = false`
- `BINANCE_FUTURES_LIVE_TRADING_ENABLED = false`
- `BINANCE_FUTURES_DEMO_TRADING_ENABLED = false`
- `SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED = false`
- No Cloudflare auto-deploy workflow exists for `cloudflare-staging` in `.github/workflows/`.
