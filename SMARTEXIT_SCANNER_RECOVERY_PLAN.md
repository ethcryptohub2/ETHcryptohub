# SmartExit Scanner Recovery Plan

**Branch:** `cloudflare-staging` (HEAD `7aafac70`)  
**Safety Posture:** All live trading, Demo order dispatch, auto-publishing, and paid AI flags remain `false`. No remote changes applied.

---

## 1. Current State Summary

- **What was designed:** Cron (`*/2 * * * *`) & manual `STANDARD` scans execute `triggerCoordinatedV2Scan()`, sync Binance Futures USD-M catalog (`fapi/v1/exchangeInfo`), fetch primary candles from Binance REST/WS (or failover to Bybit/OKX/Gate/CoinAPI/Hub as `executionEligible=false`), run Standard & High-Risk strategies, validate via `evaluateSharedSignalApproval()` + AI Hub Supervisor, and persist to `market_signals`.
- **What currently runs:** Cron runs every 2m (`runCount: 284`), rotates `579` eligible symbols in `6`-symbol failover batches (`cycleCursor: 576`, `99.48%` cursor coverage), fetches live candles from `BYBIT_PUBLIC`, `OKX_PUBLIC`, and `GATEIO_PUBLIC`, and stores `scanner_candidate_snapshots` (`1,075` rows, latest `2026-12-15T19:46:27Z`).
- **What is blocked / missing:**
  1. `market_signals` persistence is blocked by `permission denied for function normalize_signal_symbol` (`smartexit_cf_customer_staging` lacks `EXECUTE`).
  2. `fapi.binance.com/fapi/v1/exchangeInfo` (and Binance primary candles) returns `HTTP 403` from Cloudflare Worker egress (`EWR`/`LIS`/`DFW`).
  3. High-Risk loop inside V2 cycle skips symbols during non-Binance failover (only reads `BINANCE` cache).

---

## 2. Smallest Safe Staging-Only Fixes (Awaiting Separate Approvals)

### Approval 1 — Neon Staging Permission Migration (Unblocks `market_signals` Writes)
Prepared at `supabase/migrations/202612160001_grant_normalize_signal_symbol_execute_staging.sql` (**NOT applied**):

```sql
GRANT EXECUTE ON FUNCTION public.normalize_signal_symbol(text) TO smartexit_cf_customer_staging;
```

- **Security:** `public.normalize_signal_symbol(text)` is `IMMUTABLE PARALLEL SAFE STRICT` with `SET search_path TO 'pg_catalog'` (pure string normalization). Granting `EXECUTE` only to `smartexit_cf_customer_staging` unblocks `market_signals` guardian expression indexes and `evaluateSharedSignalApproval()` without widening table or RLS grants.
- **Rollback:**
  ```sql
  REVOKE EXECUTE ON FUNCTION public.normalize_signal_symbol(text) FROM smartexit_cf_customer_staging;
  ```

### Approval 2 — Deploy System Diagnostics UI/API (Separate from DB Migration)
Local uncommitted changes in `cloudflare-staging` (`app/admin/system-diagnostics/`, `app/api/admin/system-diagnostics/`, `lib/system-diagnostics*.ts`, `cloudflare/worker.js`, `app/admin/page.tsx`) add `/admin/system-diagnostics` to surface Binance HTTP diagnostics, DB privilege checks, and `signal_persistence_failures` in Staging.

### Approval 3 — Binance Catalog Egress Decision (Infrastructure Constraint)
Because Cloudflare Workers without Enterprise Dedicated Egress IPs cannot guarantee non-blocked egress to `fapi.binance.com/fapi/v1/exchangeInfo`:
- **Option 1 (Current fail-closed):** Keep `scanner_coin_configs` (`1,008` rows) preserved and allow research scanning via `BYBIT_PUBLIC` / `OKX_PUBLIC` / `GATEIO_PUBLIC` (`executionEligible = false`) until a non-blocked Binance catalog/candle source is approved.
- **Option 2 (External non-US catalog endpoint):** If fresh Binance `exchangeInfo` + `executionEligible = true` Binance signals are required, approve a minimal authenticated catalog/market-data endpoint in a verified `HTTP 200` region (e.g., `asia-south1` or `asia-southeast1`).

---

## 3. Verification Gate (Run Before Claiming Phase 4 Complete)

Phase 4 is **NOT** complete until:
1. Approval 1 is granted and `202612160001_grant_normalize_signal_symbol_execute_staging.sql` is applied to Neon Staging.
2. At least one fresh `READY` signal is persisted to `public.market_signals` (with `created_at > 2026-12-16`) and `signal_persistence_failures` shows zero new `normalize_signal_symbol` errors.
3. All regression suites, `typecheck`, `lint`, `cf:build`, and `wrangler deploy --dry-run` pass after final edits.
