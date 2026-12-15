# SmartExit Phase 3 — Persistence Test Report

**Target Database:** Neon Staging `dawn-frog-59617939` / `br-odd-bread-bi04vdnn` / `smartexit_clean_staging`  
**Write Role:** `smartexit_cf_customer_staging`

---

## 1. Privilege & Health Verification
- `has_function_privilege('smartexit_cf_customer_staging', 'public.normalize_signal_symbol(text)', 'EXECUTE')` = **`true`**
- Live `/api/health`: `"signalPersistencePrivilege": "ok"`
- `public.signal_persistence_failures`: `4` historical rows (`MAX(occurred_at) = 2026-12-15T18:28:19.609Z`), **`0` new failures** since permission grant.

## 2. Controlled `READY` Candidate Persistence Verification
- **Note on Direct SQL Role Switch:** Neon MCP `run_sql` cannot execute `SET LOCAL ROLE smartexit_cf_customer_staging` (`SQLSTATE 42501`), and `run_sql_transaction` commits transactions (so no synthetic row was inserted into Staging `market_signals`).
- **Application-Level Controlled Fixture Verification (`tests/research-candidate-persistence.test.mjs` & `tests/research-signal-provenance.test.mjs`):**
  - Verified `persistSignalScan()` with a `READY` non-Binance research candidate (`executionEligible = false`), AI Hub `APPROVE` gating, deterministic quality validation, `signal_key` duplicate prevention, `market_signals` insert + `signal_events` + `signal_research_snapshots` write path, and `executionEligible = false` preservation (zero demo/Square execution side effects).
- **Live Staging `market_signals` State:** `10,969` rows (`MAX(created_at) = 2026-12-08T15:41:03.700Z`). Live insertion awaits the next genuine `READY` + AI-approved setup from the Staging scanner.
