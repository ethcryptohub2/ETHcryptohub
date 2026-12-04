# SmartExit Pending Tasks & Status (2026-12-04 Final Acceptance Checkpoint)

## Current Verified Staging Baseline

- **Worktree:** `C:\Users\91797\Ethcryptohub-signal-quality` (`codex/signal-quality-supervisor` -> `origin/functional-staging`)
- **Render Service:** `smartexit-staging` (`srv-dc3ute6q1p3s73cdssl0`, `https://smartexit-staging.onrender.com`, Auto Deploy OFF)
- **Staging Supabase:** `ghecpkpaxbrvehquhzkr` (Production `kafsdnzzjawikoavkhvm` untouched; Vercel/Northflank untouched)
- **Safety Posture:** `square_settings.master_auto_trigger=false`, `square_settings.emergency_stop=true`, `signal_quality_settings.shadow_mode=true`, `signal_quality_settings.customer_enforcement_enabled=false`, `SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED` disabled, real-money LIVE execution locked (`HTTP 403`), paid AI calls blocked (`$0.0000` spend cap).

## Workstream Acceptance Matrix

1. **AI Final Acceptance (`Agent 01`) — PASS**
   - **Flags & Zero-Cost Ledger:** `SMARTEXIT_AI_PAID_CALLS_AUTHORIZED=false`, `SMARTEXIT_AI_RUNTIME_MAX_COST_USD=0.0000`, `SMARTEXIT_AI_TEST_MAX_COST_USD=0.0000`. All `77` UTC usage events (`17,927` tokens) on `2026-12-04` ran on Groq `#4` (`qwen/qwen3.8-27b`) at `$0.00000000` cost; paid providers (`#1/#2/#3/#6/#7/#8/#10`) and OpenRouter `#5` are disabled.
   - **2 `UNAVAILABLE` Agents Root Cause (`#24 Backtesting Analyst`, `#25 AI Supervisor`):** `ai_provider_configs` id `4` (`GROQ`) still had `daily_token_limit = 20,000` (`78` max reservations at `256` output tokens) after supervisor `daily_token_limit` was raised to `30,000`; `#24` tripped reservation #79 at `08:19:18Z`. Fixed by raising Groq `#4` `daily_token_limit` to `30,000` (`13 * 7 = 91 < 100` request cap) and cleaning `13` expired `IN_PROGRESS` claims.
   - **13-Agent Verification:** All `13` advisory agents produced distinct role-specific DB run summaries on Groq `#4` (`11` in `08:12Z–08:19Z` + `#24`/`#25` in `01:11Z–01:12Z`). Note: external non-Render worker still periodically writes `OFFLINE_CONFIGURATION` to `app_settings['ai_supervisor_heartbeat']` when Render idles.

2. **Financial Audit & Profit Protection (`Agent 02`) — PASS (Offline/DB Audit) · BLOCKED (Live Signed Demo Exchange Read)**
   - **Credential Check:** Confirmed `admin_binance_demo_test_accounts = 0` and `admin_demo_exchange_credentials = 0` rows on Staging (only user-scoped keys exist in `binance_api_credentials` / `exchange_api_credentials` with placeholder local `BINANCE_CREDENTIALS_KEY`).
   - **Open Executions `#1405` & `#259`:** Active protection cron (`last_reconciled_at = 2026-12-04T10:15:38–43Z`) monitors `#259` (`USDCUSDT SHORT`, `PROTECTED`/`RECONCILED`) and `#1405` (`BULLAUSDT SHORT`, `PROTECTION_FAILED`/`PENDING`, `"Close outcome is unknown; do not retry until the order is reconciled."`). Existing exchange SL/TP/Trailing orders untouched.
   - **798 `PENDING` Closed Readiness:** `61` created pre-cutoff (`<= 2026-11-30T01:00:28Z`; `34` closed pre-cutoff with `33` cached window matches), `737` post-cutoff (`0` cached rows). `325` reconciled trades show `+96.64 USDT` gross vs `-215.08 USDT` net (`26.15%` WR, PF `0.3641`) due to legacy `commission_usdt` inflation (`306.85` vs `29.55` USDT fill commissions; true net `+62.22`, PF `1.4353`) and `135/136` `MANUAL_CLOSE` infra aborts (`10-23s`).
   - **Remaining Blockers:** Dedicated Admin Demo credentials via `/admin/exchanges/testing` (`SMARTEXIT_ADMIN_BINANCE_DEMO_LAB_ENABLED=true`, `remoteExecutionApproved` unlock) and explicit Staging reconciliation write unlock (`isReportingMigrationLocked()` in `lib/trade-performance-reconciliation.ts:299` + `SMARTEXIT_DEMO_REPORTING_WRITES_APPROVED=true`).

3. **Alternative Strategy Research (`Agent 03`) — FAIL (Taker/Live) · CONDITIONAL SHADOW-ONLY (`Post-Only Pullback`)**
   - Evaluated **Family A (Pullback/Retest)**, **Family B (Liquidity Sweep/Failed-Breakout Fades)**, and **Family C (Closed-Kline Swing Structure + Vol Regime)** independently across `STANDARD`/`HIGH_RISK`, `LONG`/`SHORT`, and BTC regimes on `6,923` Staging signals (`Nov 27 – Dec 3`, `522/522` closed `15m` Binance USD-M klines, MFE/MAE calibrated to `189` clean Demo trades).
   - `Family B` (`-165` to `-857 USDT`) and `Family C` (`VAL` negative) failed walk-forward validation.
   - `Family A` (`A2_Pullback_0.33R_K4`) failed at `0.20%` RT taker friction under strict zero-overlap (`lastClosedIdx+2`, `VAL -61.89`, `TST -16.82`), but achieved `+200.42 USDT` (`+0.396%/trade`, `PF 1.519`, `maxDD 31.43`, `TRN +37.48 / VAL +47.20 / TST +115.74`, `4/5` folds positive) under post-only maker entry + BE at TP1 + `maxConcurrent=10` + `4-loss/4h` time-bound breaker (`A2_BE_AsymLimit + CAP10_4L4H`). Keep `shadow_mode=true` & `customer_enforcement_enabled=false` until multi-week 1m-telemetry shadow validation.

4. **Guardian & Square Acceptance (`Agent 04`) — PASS**
   - **Zero Post-Stop Posts:** `MAX(square_post_history.created_at) = 2026-12-03T18:37:17.500Z` strictly precedes `square_settings.updated_at = 2026-12-03T18:43:34.468Z`; `1,651` subsequent queue jobs cancelled cleanly; `pg_cron` retention (`#246`) preserves all `173` `PUBLISHED` rows.
   - **Guardian Live & Rolled-Back Tx:** `21` normalized active symbols all have `active_count = 1`; `1,170` 24h decision events logged; live `BEGIN ... ROLLBACK` verified `pg_advisory_xact_lock(734221, 1)` & `normalize_signal_symbol` with zero leaked rows.
   - **Hardened Code:** Added `25006` (`read_only_sql_transaction`) retryability (`lib/db.ts`), moved startup heartbeat inside worker `try/catch`, and enforced `public.signal_quality_allows(e.signal_id)` inside manual publish `claimJobById` (`workers/square-publisher-worker.ts`).

5. **System Doctor, RLS & Authenticated UI (`Agent 05`) — PASS**
   - Verified PostgreSQL RLS & `REVOKE ALL` (`42501 permission denied` for `anon`/`authenticated` across all 21 checked tables), Admin/Customer isolation (`403`/redirect, forged `userId` isolation), all 5 CSV export types (`1,155` executions, `Week Start (IST)` weekly breakdown), SSE stream (`200`), `SignalPopupOverlay` dismiss (`POST /api/notifications/seen`), `/notifications` bell (`22x22`) & save roundtrip, desktop/mobile layout (`scrollWidth <= innerWidth`), and fixed `/login` `waitUntil: 'load'` hydration race in `e2e/auth.spec.ts`.
