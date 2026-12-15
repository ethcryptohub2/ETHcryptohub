# SmartExit Phase 2 — Implementation & Recovery Plan

**Branch:** `cloudflare-staging` (HEAD `7aafac70`)  
**Safety Posture:** Staging-only; no Production changes, no Demo/Live order dispatch, no High-Risk activation, no threshold relaxation.

---

## 1. Stage-by-Stage PASS / FAIL Summary

| Stage / Provider | Status | Evidence |
|---|---|---|
| **DB Privilege (`normalize_signal_symbol`)** | **PASS** | `has_function_privilege = true`, `/api/health` `signalPersistencePrivilege: "ok"`, `0` new `signal_persistence_failures` |
| **Cron & Manual Cursor Rotation** | **PASS** | `120 → 126 → 132 → 138` across consecutive cycles; `524 / 579` distinct symbols in `2026-12-15` snapshots |
| **`BYBIT_PUBLIC` (`846` USDT linear)** | **PASS** | Live instruments + fresh `15m` candles (`20:14:59Z`) verified |
| **`OKX_PUBLIC` (`552` USDT swap)** | **PASS** | Live instruments + fresh `15m` candles (`20:14:59Z`) verified |
| **`GATEIO_PUBLIC` (`1,035` USDT perp)** | **PASS** | Live instruments + fresh `15m` candles (`20:14:59Z`) verified |
| **Standard Strategy (`15m`)** | **PASS** | Correctly outputs `WAIT` on `MIXED` EMA stacks & `< $5M` volume; `executionEligible = false` preserved |
| **Binance `exchangeInfo` (`fapi.binance.com`)** | **FAIL** | `HTTP 403` from all Cloudflare Worker POPs (`EWR`, `LIS`, `DFW`, `NRT`, `BOM`) |
| **End-to-End `market_signals` Live Insert** | **PENDING REAL `READY` SETUP** | Write privilege unblocked; `0` `READY` setups in `V2-1797365613528` (`5 WAIT`, `1 FAILED`) |

---

## 2. Recommended Smallest Local Improvement (Optional, Not Yet Deployed)

- **Skip Non-USDT/COIN-M Symbols During `failoverActive` Cycles:**
  - Currently `selectScannerCycleSymbols()` rotates through all `579` Binance symbols including `20` `BINANCE_COINM` (`BNBUSD_PERP`) and `44` `USDC`/`U`/`USD1` pairs that do not exist on OKX/Gate.io USDT fallback endpoints, causing avoidable `DATA_UNAVAILABLE` retries.
  - Filtering `failoverActive` cycles to `quote_asset = 'USDT' AND exchange = 'BINANCE'` (`517` symbols) eliminates guaranteed COIN-M fallback failures while keeping `scanner_coin_configs` intact for Binance primary recovery.

---

## 3. Exact Next Approvals Required From Owner

1. **Deploy `/admin/system-diagnostics` (`cloudflare-staging`)** if you want the live Staging diagnostics panel deployed on `smartexit-cloudflare-staging`.
2. **Approve Binance Catalog / Market-Data Source Policy:** Confirm whether to:
   - Keep `ALT_SHADOW_PUBLIC_CEX` (`BYBIT_PUBLIC` / `OKX_PUBLIC` / `GATEIO_PUBLIC`, `executionEligible = false`) for research scanning until a non-Cloudflare Binance `exchangeInfo` source is approved, **or**
   - Approve a minimal external non-Cloudflare Binance `exchangeInfo` fetcher in a verified `HTTP 200` region.
3. **Wait for Natural `READY` Setup:** Allow the `*/2` Cron scanner to encounter the next genuine `READY` + AI-approved setup and verify the resulting `public.market_signals` row (`created_at > 2026-12-16`).
