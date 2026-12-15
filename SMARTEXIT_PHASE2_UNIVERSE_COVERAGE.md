# SmartExit Phase 2 — Full Universe Coverage Report

**Checkpoint:** `cloudflare-staging` (`7aafac70`), Neon `dawn-frog-59617939` / `br-odd-bread-bi04vdnn` / `smartexit_clean_staging`  
**Audit Time:** 2026-12-15T20:16Z

---

## 1. Why Manual Cycle `V2-1797365613528` Stopped at Cursor `132 / 579`

- In failover mode (`failoverActive = true`), `selectScannerCycleSymbols()` (`lib/scanner-scheduler.ts:67-92`) intentionally caps each invocation to `Math.min(maxSymbolsThisCycle, 6, remaining.length)` (`6` symbols per cycle) to stay well within Cloudflare Workers' subrequest and 30s execution budgets.
- `V2-1797365613528` started at cursor `126`, evaluated `6` symbols (`BRETTUSDT`, `BREVUSDT`, `BROCCOLI714USDT`, `BROCCOLIF3BUSDT`, `BRUSDT`, `BSBUSDT`), and persisted `cycleCursor: 132` (`22.8%`).

---

## 2. Cursor Progression, Universe Composition & 5-vs-6 Snapshot Count

1. **Subsequent Cron Cycles Continue From Exact Cursor — PASS:**
   - `20:12:34Z` (`V2-1797365537134`): cursor `120` → `126` (`4 OK / 2 failed`)
   - `20:13:43Z` (`V2-1797365613528`, manual): cursor `126` → `132` (`5 OK / 1 failed`)
   - `20:16:17Z` (`V2-1797365777101`, Cron): resumed at cursor **`138`** (`cycleCursor: 138` in `scanner_v2_state`).
2. **Are All 579 Symbols Evaluated Over Time? — PASS (with COIN-M / USDC caveat):**
   - `public.scanner_candidate_snapshots` on `2026-12-15` shows **`524` distinct symbols** already evaluated in the current/prior rotation (`latest_scanned_at: 2026-12-15T20:13:42.119Z`).
   - At `6` symbols per 2-minute Cron cycle, a full 579-symbol rotation takes `~97` cycles (`~3.2` hours, ignoring `SKIPPED_LOCKED` ticks).
3. **Is `579` a Binance-Only Universe? — YES:**
   - `getEnabledScannerSymbols()` (`lib/scanner-coins.ts:380-395`) reads `public.scanner_coin_configs WHERE is_enabled = TRUE`:
     - `BINANCE` / `USDT` / `PERPETUAL`: **`517`**
     - `BINANCE` / `USDC` / `PERPETUAL`: **`40`**
     - `BINANCE_COINM` / `USD` / `PERPETUAL`: **`20`**
     - `BINANCE` / `U` / `PERPETUAL`: **`2`**
     - `BINANCE` / `USD1` / `PERPETUAL`: **`2`**
     - **Total:** `581` rows in DB (`579` eligible after `isEligibleScannerCoin()` / `futures_universe_contracts` filtering).
   - The scanner does **not** maintain independent `BYBIT_PUBLIC`, `OKX_PUBLIC`, or `GATEIO_PUBLIC` symbol universes; it maps Binance's `579` symbols onto alternative providers at candle-fetch time.
4. **Why Only 5 Candidate Snapshots Were Recorded in `V2-1797365613528`:**
   - Out of `6` symbols evaluated, `5` (`BRETTUSDT`, `BREVUSDT`, `BROCCOLIF3BUSDT`, `BRUSDT`, `BSBUSDT`) returned valid `15m` candles and were written to `scanner_candidate_snapshots` as `WAIT`.
   - The 6th symbol (`BROCCOLI714USDT`) failed across `BYBIT_PUBLIC` → `OKX_PUBLIC` → `GATEIO_PUBLIC` → `HUB_PRIMARY` (`retryCount: 4`, `DATA_UNAVAILABLE`) and was recorded in `app_settings['scanner_symbol_diagnostics']` rather than `scanner_candidate_snapshots`.

---

## 3. Exact Coverage Metrics (`2026-12-15T00:00Z` – `20:16Z`)

| Metric | Observed Value |
|---|---|
| **Configured Eligible Universe (`scanner_coin_configs`)** | `579` Binance-derived symbols (`517` USDT, `40` USDC, `20` COIN-M USD, `2` U, `2` USD1) |
| **Distinct Symbols Evaluated (`scanner_candidate_snapshots` today)** | `524 / 579` (`90.50%` of universe; `scanner_v2_state` cursor at `138 / 579`) |
| **Provider Breakdown (`2026-12-15` snapshots)** | `BYBIT_PUBLIC`: `298` (`294 WAIT`, `1 READY` [`PNUTUSDT`], `3 DATA_UNAVAILABLE`)<br>`GATEIO_PUBLIC`: `128` (`126 WAIT`, `2 DATA_UNAVAILABLE`)<br>`OKX` / `OKX_PUBLIC`: `98` (`85 + 13 WAIT`) |
| **Failed / Unavailable Examples** | `BNBUSD_PERP` (COIN-M, no linear USDT equivalent), `1000BONKUSDC`, `FILUSDC`, `CRVUSDC` (USDC pairs missing/illiquid on alt fallback), `BROCCOLI714USDT`, `WETUSDT`, `SPELLUSDT` |
| **Fresh Candle Coverage** | `15m` closed candles verified up to `2026-12-15T19:59:59.999Z` (in Staging) and `2026-12-15T20:14:59.999Z` (live audit) |
| **Last Complete Full-Universe Wrap** | Not yet wrapped in current rotation (`cycleCursor: 138`; full wrap occurs when `nextCursor === 0`) |
