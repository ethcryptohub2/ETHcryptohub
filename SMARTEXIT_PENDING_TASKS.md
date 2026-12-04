# SmartExit Pending Tasks & Status (2026-12-04)

## Current verified baseline (Staging Only)

- **Worktree:** `C:\Users\91797\Ethcryptohub-signal-quality` (`codex/signal-quality-supervisor` -> `functional-staging`)
- **Staging Render service:** `smartexit-staging` (`srv-dc3ute6q1p3s73cdssl0`, `https://smartexit-staging.onrender.com`, Auto Deploy OFF)
- **Staging Supabase:** `ghecpkpaxbrvehquhzkr` (Production `kafsdnzzjawikoavkhvm` untouched; Vercel/Northflank untouched)
- **Staging safety posture:** `square_settings.master_auto_trigger=false`, `square_settings.emergency_stop=true`, `signal_quality_settings.shadow_mode=true`, `signal_quality_settings.customer_enforcement_enabled=false`, `SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED` disabled, real-money LIVE execution locked (`HTTP 403`).

## Phase / Area Status (Mission 2026-12-04)

1. **AI Zero-Cost Safety & Runtime Guards — REMEDIATED IN CODE & DB (Env cap update + live deploy in progress)**
   - **Root causes fixed:** `resolveRuntimeMaxCostRaw()` (`lib/ai/database-runtime.ts`) previously returned `'0.0100'` when `SMARTEXIT_AI_PAID_CALLS_AUTHORIZED='true'` despite zero cost limits; `buildRuntimeProvider()` (`lib/ai/provider-runtime-factory.ts`) and `evaluateGlobalRuntimeGate()` (`lib/ai/agent-runtime.ts`) allowed paid/unverified providers (`Gemini #2`, `monthly_cost_limit_usd=$30`) when free-only policy applied; `ai_request_claims` completion SQL hit `$2` parameter type inference error leaving `110` rows `IN_PROGRESS`; `runAdvisoryAgents()` sliced batch size before quota filtering, starving agents `17..25`.
   - **Staging DB remediated:** Provider `#2` (Gemini paid) and `#5` (OpenRouter 429) disabled; `ai_supervisor_settings` set to `daily_spend_limit_usd = 0.0000`, `execution_mode = 'SINGLE_PROVIDER'`, `primary_provider_id = 4` (Groq free), `daily_request_limit = 100`, `daily_token_limit = 30000`; `13` enabled agents spread to `10800s` interval (`quota_daily = 7`); `110` expired `IN_PROGRESS` claims resolved.
   - **Verified tests:** `lib/ai*.test.mjs lib/ai/*.test.mjs` (`157/157` pass), `tsc --noEmit` exit `0`.

2. **Binance Financial Audit & Risk/Protection Lifecycle — PASS (Offline/Simulated) · BLOCKED (Live Signed Demo Exchange Read)**
   - **Root causes identified on Staging (`1,331` Demo executions):**
     - `325` reconciled closed trades recorded `-215.0823 USDT` (`PF 0.3641`, `26.15%` WR) primarily from legacy `commission_usdt` inflation (`306.8505 USDT` recorded vs `29.5451 USDT` actual `TRADE_FILL` commissions; gross realized PnL is `+96.6367 USDT`; recomputed net `+62.2231 USDT`, `PF 1.4353`) plus `135/136` `MANUAL_CLOSE` protection/Algo aborts (`10-23s`).
     - `798` closed rows remain `PENDING` (mostly post-cutoff `2026-11-30T01:00:28Z`); `30` `RECONCILED` closed rows have `NULL` closing financials because `reconcileBinanceProtection` transitioned open reconciled trades to `CLOSED` without resetting `reconciliation_status = 'PENDING'`.
     - `tr_without_tp1 = 54` (`83` trailing exits) and `tp3_without_tp1 = 20` (`44` TP3 exits) missed `tp1_reached_at` between polling intervals or in `ProgressivePriceMonitor`.
     - Weekly analytics & `reportType=weekly` CSV returned daily rows instead of Monday-start IST weeks; strategy/direction/customer `winRate` divided verified wins by unverified totals; execution ID search (`#1405`/`259`) and filter pagination resets were missing.
   - **Code fixes verified:** Fixed weekly aggregation/export, verified win-rate denominators, `te.id::TEXT` search (`#1405`/`259`), filter `setPage(1)` reset, `reconciliation_status = 'PENDING'` reset on close, `COALESCE(progressive_sl_order_id, sl_order_id)`, `ProgressivePriceMonitor` TP1/TP2 persistence, and `exit_client_order_id` recovery (`lib/trade-performance*.test.mjs`, `binance-*.test.mjs`, `trade-performance-lifecycle-sim.test.mjs`, `exchanges/*`: `142/142` `test:exchanges` files pass).
   - **Remaining owner blocker:** Executions `#1405` (`BULLAUSDT SHORT`, `PROTECTION_FAILED`, "Close outcome is unknown") and `#259` (`USDCUSDT SHORT`, `PROTECTED`) and the `798` `PENDING` closed rows require owner-supplied dedicated Admin Binance Demo API credentials in `/admin/exchanges/testing` and explicit approval (`isReportingMigrationLocked` / `SMARTEXIT_DEMO_REPORTING_WRITES_APPROVED`) before live Demo reconciliation or re-enabling Demo auto-entries.

3. **Strategy Research & Signal Quality Acceptance — FAIL (Customer Enforcement Remains OFF) · INSUFFICIENT EVIDENCE**
   - **Walk-forward candle backtest (`6,923` signals, 522/522 Binance USD-M `15m` closed klines, calibrated to 189 clean Demo trades, `0.20%` RT friction + SL-first):**
     - Raw baseline `B0`: `+28.40 USDT` (`PF 1.004`, `4/5` forward folds negative; `Val -509.72`, `Test +147.30`; `LONG -479.34`, `STANDARD -193.09`).
     - `B1` current policy suffers a permanent `consecutiveLosses >= 2` circuit-breaker deadlock (`n=14` total, `0` OOS). Best candidate (`Cand2` `HIGH_RISK` hygiene + volatility filter) reached `Test +122.75 USDT` (`PF 1.339`), yet failed Validation (`-248.78 USDT`), lost `4/5` forward folds, and collapsed to `+7.96 USDT` (`PF 1.020`) under 1-bar entry delay.
   - **Decision:** Keep `shadow_mode=true` and `customer_enforcement_enabled=false`. Fixed `0.75%` floating-point boundary epsilon in `lib/signal-quality-supervisor.ts`. Multi-week live/OOS evidence across diverse market regimes is required before any future enforcement trial.

4. **Signal Guardian & Binance Square Safeguards — PASS (Dry-Run & Code/DB Invariants)**
   - Verified `normalize_signal_symbol`, single-active-signal lock across Standard + High-Risk (`13` active symbols all count `= 1`), opposite-direction reversal guard (`30m` cooldown, `933` decision events logged), and `pg_cron` 24h cleanup (`#236` preserving `173` `PUBLISHED` history rows).
   - Fixed `applied_template_version` mock omissions in `tests/social-automation-{fixes,worker}.test.mjs` (`34/34` `test:social-automation` pass), added `lib/signal-guardian.test.mjs` + `lib/social-automation/square-safeguards.test.mjs`, and added loading state feedback in `square-automation-dashboard.tsx`. Keep `master_auto_trigger=false` and `emergency_stop=true`.

5. **UI/UX Layout & Notification Center Fixes — FIXED & VERIFYING ON STAGING**
   - Styled `.notification-bell` (`22x22` instead of full-width black circle), `.notification-*` card/toast/item classes, `.ribbon-value` overflow clipping on `/scanner`, and root `html`/`.app-frame`/`.shell` `overflow-x: clip` layout bounds in `app/globals.css` and `app/dashboard/notifications-center.tsx`.
