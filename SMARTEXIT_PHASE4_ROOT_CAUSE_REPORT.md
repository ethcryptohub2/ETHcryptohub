# SmartExit Phase 4 Root-Cause Report

**Environment:** `smartexit-cloudflare-staging` (`cloudflare-staging`, HEAD `7aafac70`) + Neon `dawn-frog-59617939` / `br-odd-bread-bi04vdnn` / `smartexit_clean_staging`  
**Scope:** Forensic diagnosis only — no deployments, migrations, or remote changes applied.

---

## 1. Executive Summary of Root Causes

There are **two independent blockers** (one infrastructure/egress, one database privilege), plus **two intentional fail-closed behaviors** that explain why the scanner shows `99.48%` coverage while `market_signals` has not persisted a new signal since `2026-12-08 15:41:03 UTC`:

1. **Blocker 1 (Database Privilege — Blocks ALL `market_signals` Writes):**
   - Role `smartexit_cf_customer_staging` (used by `authQuery`/`authPool` in `lib/db.ts:155-172`) lacks `EXECUTE` privilege on `public.normalize_signal_symbol(text)` (`has_function_privilege = false`).
   - Two partial expression indexes on `public.market_signals` (`market_signals_guardian_normalized_active_idx` and `market_signals_guardian_normalized_closed_idx`, created in `supabase/migrations/20261203221728_signal_guardian.sql`) invoke `public.normalize_signal_symbol(symbol)` on every matching `INSERT`/`UPDATE`.
   - `20261203221728_signal_guardian.sql:88-89` revoked `EXECUTE` from `PUBLIC, anon, authenticated` and granted it only to `service_role`, leaving `smartexit_cf_customer_staging` blocked.
   - **Live Neon evidence (`public.signal_persistence_failures`):**
     - `id=1` (`2026-12-15T14:52:35Z`): `permission denied for function normalize_signal_symbol`
     - `id=2` (`2026-12-15T15:26:37Z`): `permission denied for function normalize_signal_symbol`
     - `id=3` (`2026-12-15T16:12:37Z`): `permission denied for function normalize_signal_symbol`
     - `id=4` (`2026-12-15T18:28:19Z`): `rejection=schema_privilege detail=normalize_signal_symbol`

2. **Blocker 2 (Cloudflare Egress — Blocks `fapi.binance.com` Catalog & Primary Candles):**
   - `syncBinanceScannerUniverse()` (`lib/scanner-coins.ts:102`) and `BinanceFuturesMarketsService.list()` (`smartexit/apps/api/src/services/binance-futures-markets.ts:291`) request `https://fapi.binance.com/fapi/v1/exchangeInfo` via standard Cloudflare Worker `fetch()`.
   - Cloudflare Cron Triggers (`*/2 * * * *`) execute across rotating global POPs (observed `cf-ray=...-EWR`, `LIS`, and `DFW` at `2026-12-15T19:42:19Z` in `scanner_sync_state.last_error`), returning `HTTP 403 (access_restricted, html_block, server=cloudflare)`.
   - Standard Cloudflare Workers cannot pin outbound egress IP or country, and Dedicated CDN Egress IPs (Aegis) is an Enterprise-only add-on.

---

## 2. Detailed Answers to Phase D Questions (1–14)

| # | Question | Verified Finding |
|---|---|---|
| **1–2** | Why `exchangeInfo` gets `403` & why Ray shifted `EWR` → `LIS` → `DFW` | Binance/Cloudflare edge blocks restricted-region/datacenter Worker egress with `403` (`html_block`). `cf-ray` suffix (`EWR` Newark, `LIS` Lisbon, `DFW` Dallas) reflects whichever Cloudflare POP executed the stateless Cron Trigger (`*/2 * * * *`). |
| **3–4** | Does scanner use backup providers & do they return usable candles? | **Yes.** `executeCoordinatedV2Cycle` (`lib/scanner-scheduler.ts`) sets `failoverActive = true` when `autoFailoverEnabled && alternativeEnabled` are `true` (both `true` in Staging `app_settings`). Live `scanner_candidate_snapshots` since `18:00Z` show `BYBIT_PUBLIC` (`128 WAIT`, `1 READY`), `OKX`/`OKX_PUBLIC` (`66 WAIT`), `GATEIO_PUBLIC` (`42 WAIT`), `DATA_UNAVAILABLE` (`2`). |
| **5** | Is backup data marked `executionEligible` correctly? | **Yes (fail-closed).** `resolveSignalPersistenceTarget()` (`lib/scanner-provenance.ts:1-28`) sets `executionEligible: false` for all non-`BINANCE` providers; `executionSideEffectsForPersistedSignals` sets `demoSignalIds: []` when `failoverActive` is `true`. |
| **6–7** | Are catalog discovery & live scanning coupled, and does catalog `403` block cycles? | **Decoupled in V2.** `syncBinanceScannerUniverse` failure updates `scanner_sync_state` (`ERROR`) and leaves `scanner_coin_configs` intact; `executeCoordinatedV2Cycle` switches to `failoverActive = true` and scans `getEnabledScannerSymbols()`. |
| **8–9** | Circuit breaker recovery & retry/backoff behavior | `binanceRateLimiter` (`lib/binance-rate-limit.ts`) transitions `OPEN` → `HALF_OPEN` after `cooldownUntil` and runs single-flight probe (`claimHalfOpenProbe`). HTTP `403` does not retry (`blocked: true`); if a `HALF_OPEN` probe gets `403`, it re-opens for `60s` (currently `OPEN` in `app_settings['binance_circuit_breaker']`). |
| **10–11** | Do Cron & manual scan share code, and can manual scan run without altering catalog? | **Yes for `STANDARD`:** both `/api/internal/scanner-cron` and `/api/scanner/scan` call `triggerCoordinatedV2Scan()` → `executeCoordinatedV2Cycle()`. Failed `syncBinanceScannerUniverse` never mutates `scanner_coin_configs`. |
| **12** | Are `996` discovered, `978` `BINANCE`, `30` `BINANCE_COINM`, `1,008` total consistent? | **Yes.** Live DB breakdown: `BINANCE` = `978` (`517` USDT PERP enabled + `154` disabled + `255` TradFi + `40` USDC + `12` other) and `BINANCE_COINM` = `30` (`20` PERP enabled + `10` delivery disabled) = `1,008`. `syncBinanceScannerUniverse` only counts USD-M (`996` from prior `exchangeInfo`); COIN-M rows were populated separately. |
| **13** | Why coverage is `99.48%` (`576/579`) while latest `market_signals` is `2026-12-08` | (a) `coveragePercent` measures `cycleCursor / totalEligible` (`576 / 579`), not signal persistence; (b) most candidates evaluate to `WAIT` (`236` vs `1 READY` since `18:00Z`); (c) any `READY` candidate hitting `market_signals` fails with `permission denied for function normalize_signal_symbol` (`signal_persistence_failures` rows `1–4`). |
| **14** | Can a provider response be valid for scanning but invalid for catalog replacement? | **Yes.** Candle scanning only requires valid OHLCV bars (`normalizeCandleSeries`), whereas `isCompleteExchangeInfoReplacement()` (`lib/scanner-coins.ts:56`) requires `>= 400` Binance contracts and `>= 90%` of existing rows. |
