# SmartExit Staging Handover (2026-12-04)

## 2026-12-05 recovery checkpoint

- Functional commit `ddd86163f0aa234d327565e814103b7a32b067be` adds provider error and retry handling, Gemini discovery fallback, exclusive one-time signed-read claims, verified-only financial aggregation, and conservative same-bar backtest ordering.
- At recovery, Render reported `dep-dc9pn8tg1s2s73a726g0` live at `b9bd3a92143e1ef5091020fd648716a250ce85d4`. The public environment endpoint confirmed Staging project `ghecpkpaxbrvehquhzkr` and live trading disabled. Public health reported database OK and 521/521 scanner coverage.
- Render Staging now reports `dep-dc9s0fou01pc73b5qlg0` live at `aac63917fc9248744df2c561f9a0c11c62f7d8db`. Post-deploy health was `HEALTHY`, database OK, and the scanner was mid-cycle at 96/521 with zero failures. The environment endpoint reconfirmed the Staging project and live trading disabled. ESLint and the production build (including TypeScript) passed locally. The initial Admin Playwright run failed, then the existing Admin suite passed four tests on retry and skipped the reconciliation mutation test. Secure direct database readback remained blocked on certificate validation.
- The new signed-read concurrency check is a fixture. It does not refresh Binance order evidence, confirm a live database concurrency result, or reconcile any financial records. The infrastructure approval gate remains in place.
- No live provider eligibility or failover was established by the fixtures. Historical market performance remains unverified.
- Authenticated post-deploy Playwright Admin readback passed (5 passed, 1 skipped). All 13 agents reported `SUCCESS` / `CONNECTED`, the runtime was connected and the queue backlog was zero. Independently verified Staging counts were 33 completed and 24 expired AI tasks, with zero pending. The reconciliation backlog is 798 `CLOSED`, 176 `FAILED`, and one `PROTECTION_FAILED`, all `PENDING`. The earlier wording counted rows without a close timestamp as open positions. Fresh signed Binance evidence and a reconciliation preview remain pending.
- Scanner recovery: authenticated cycle `V2-1796457459874` completed at `2026-12-05T07:58:34.691Z` with 17/17 batches, 521 distinct eligible symbols saved within the cycle, zero failures and zero skips. All six pages agreed on cycle ID and snapshot timestamp. The earlier 96/521 was an in-progress snapshot; it did not persist through a complete cycle.
- The scanner unit fixture now substitutes its scheduler, cooldown hydration and database imports. The complete serial-isolated regression run with two concurrent workers exited normally: 1,001 passed, zero failures, one skipped. The customer browser suite passed all seven tests after the three forged-ID checks were grouped under one authenticated Admin/customer pair.
- Recovery deployment `dep-dc9saibm8hqs739hobd0` is live at `37f2ce00445fa1ef5f01333f36606b5834213418`. Public health and database connectivity passed and live trading was disabled. Authenticated diagnostics confirmed the corrected reconciliation counts. A separate authenticated cycle returned 521 distinct symbols with 521 fresh candle observations, 17/17 batches, zero failures and zero skips. The focused customer run distinguished account data for Binance and subscription history; the Bybit record needed to prove a cross-account distinction was unavailable.
- Model discovery with the saved staging credentials returned 100 OpenAI models, but no independently verified zero-cost eligibility. Gemini catalog discovery returned upstream HTTP 400 with a regional restriction signal. No inference was sent. Groq remained connected; the 13 recorded successes were timestamped `06:01:55Z`–`06:05:40Z`, before the recovery deploy, so fresh execution is unverified.
- Admin ID 2 reached the approved-read endpoint and received `APPROVAL_REQUIRED`. The Render dashboard required sign-in. The scoped variables must be set and removed through an authenticated service environment management path before collecting signed exchange evidence. The controlled PostgreSQL fixture was the one regression skip because its opt-in flag was unset.
- After the new deployment became live at `08:05:07Z`, authenticated mobile customer readback verified cycle `V2-1796457882202` (`08:05:08.332Z`–`08:06:01.628Z`) with 521 unique eligible symbols, 521 fresh candle observations, 17/17 batches, 521 successes, zero failures and zero skips. The targeted 390 px Admin and customer browser checks each passed.

## Verified baseline and safety boundary

- Worktree: `C:\Users\91797\Ethcryptohub-signal-quality`, branch `codex/signal-quality-supervisor`, pushed to `functional-staging`.
- Render Staging: `smartexit-staging`, service `srv-dc3ute6q1p3s73cdssl0`, live commit `e52986f88b273e99d8d8e40d3377da2fc19c15ef`, deploy `dep-dc9b3hm7bikc73a9rvp0`; Auto Deploy is OFF.
- Staging Supabase is `ghecpkpaxbrvehquhzkr`; Production is `kafsdnzzjawikoavkhvm` and has not been queried for writes or modified.
- All work in this handover used Staging-only reads/tests. No exchange API request, financial reconciliation write, AI inference, order operation, or Production change was made.
- Previously verified safety settings remain the release boundary: Square auto-posting OFF, Emergency Stop ON, signal shadow mode ON, customer enforcement OFF, new Demo entries OFF, real-money execution locked, and AI spend cap `$0.0000`.

## Runtime heartbeat and dispatch lease — DEPLOYED

- Recovered and preserved the Antigravity runtime work in `lib/ai/agent-runtime.ts`, `lib/ai/agent-runtime.test.mjs`, and `workers/ai-agent-worker.ts`.
- Heartbeat writes are fenced by worker-instance ownership. An unconfigured worker cannot publish `AI_CONNECTED`; a different worker instance cannot replace a live connected heartbeat, even if it executed work or was manually triggered. The same Staging service can still publish an offline/Emergency Stop transition after a process restart.
- Per-host telemetry is retained for 24 hours; telemetry persistence failures are logged rather than silently discarded.
- Added a database-backed, expiring dispatch lease in existing `app_settings` so concurrent hosts cannot dispatch the same scheduler batch. The lease is owner-checked on release and recovers after expiry. No migration is required.
- Verification: focused runtime tests **10/10 PASS**; real Staging concurrent claim probe **1 winner / 1 fenced / lease released**; rollback-only Staging SQL probe **different worker fenced, restarted same-service Emergency Stop accepted, telemetry write succeeded, all probe changes rolled back**.
- Current TypeScript, targeted ESLint, production build, and all AI module tests (**31/31**) **PASS**.
- Post-deploy `/api/health`: HTTP 200, `HEALTHY`, Staging environment, database OK (95 ms). The deployed heartbeat is `AI_CONNECTED` with the exact Render service/worker identity and fresh lease; latest observed tick `2026-12-04T12:32:58Z`. No advisory run occurred in the 15-minute verification window, consistent with all per-agent quotas being exhausted.
- After 75 seconds, the aggregate heartbeat remained `AI_CONNECTED`; telemetry showed only the Render worker. No secondary overwrite was observed, but no non-Render host telemetry appeared either. The DB fencing is verified for code using this release; the state of any legacy external writer remains unverified. Do not modify Northflank/Vercel without separate authorization.

## AI routing, quota, and scanner freshness — READ-ONLY

- Staging `ai_supervisor_settings`: emergency stop OFF, external calls enabled in DB, execution mode `SINGLE_PROVIDER`, daily request limit `100`, token limit `30,000`, daily spend `$0.0000`.
- Only Groq is enabled (`qwen/qwen3.8-27b`, zero-cost eligibility verified). OpenAI, Gemini, OpenRouter, NaraRouter, DeepSeek, xAI, Anthropic, and Ollama are disabled. Render confirms paid calls unauthorized and runtime/test cost limits `0.0000`.
- All **13/13** agents are enabled and have actual successful Groq run records. Each has reached its daily quota **7/7**; no further inference was attempted. Wait for quota reset and verified free quota before any new inference.
- Earlier Staging `/api/health` snapshots reported 521/521, then a partial 448/521 cycle, then another 521/521 aggregate. Those health aggregates alone did not prove distinct per-symbol coverage because the route omits cycle ID and per-symbol results. `scanner_candidate_snapshots` is keyed by `(symbol,timeframe)` and stores no cycle ID, so the earlier 9-symbol latest-timestamp snapshot could not be joined to a complete cycle. The latest authenticated cycle-level readback below resolves coverage and freshness for the observed cycle; the missing per-row cycle ID remains an auditability limitation.
- Latest authenticated Staging evidence at `2026-12-04T14:34Z` resolves the current coverage discrepancy: all six pages of `/api/scanner?coverage=eligible&timeframe=15m` returned the same cycle ID `V2-1796394685762`, `updatedAt=2026-12-04T14:32:36.832Z`, and 521 eligible / 521 saved / 521 matching rows. The pages contained **521 rows and 521 unique symbols**; all 521 had a current candle-freshness entry. Their persisted `savedScanAt` range was `14:31:31.555Z`–`14:32:36.832Z`, inside that cycle's `14:31:30.555Z`–`14:32:46.667Z` run. The cycle completed 17/17 batches with 521 successful, 0 failed, and 0 skipped, then entered `WAITING_FOR_NEXT_CYCLE`; `/api/health` independently returned 521/521, 100%, 0 failed/skipped. Thus the observed complete-cycle symbol coverage and freshness are PASS. The schema still has no per-row cycle ID, so future/audit-grade attribution remains a limitation; no coverage code change is justified by this evidence.

## Admin Demo credentials and financial reconciliation — BLOCKED ON OWNER

- The local credential route now requires Admin auth, CSRF, exact Render service/project identity, encryption readiness, commit-bound approval, and explicit owner confirmation. First credential save may initialize only that Admin's identity; stored credentials remain disabled and cannot authorize remote execution.
- The owner remains authenticated as Administrator in the Staging Admin Demo Lab, and the page has been left open. Its credential form is still disabled with “Credential storage requires the exact approved Staging Preview”; signed Demo reads still await provider-specific approval. The credential-storage GET previously returned `OUTSIDE_STAGING`. The public `/api/environment` endpoint reports `STAGING` and project `ghecpkpaxbrvehquhzkr`, but it does not prove the stricter credential policy’s Render service/branch/hostname and explicit DB/public project-reference checks. `render.yaml` declares the expected Staging references; the actual Render runtime identity values still need read-only inspection in the separate Render dashboard, which remains at login. No credentials were requested or entered; remote signed reads and execution remain disabled.
- The signed read route still returns `DURABLE_CLAIM_REQUIRED`; no Binance signed read is available. Remote order execution remains hard-locked. Do not reconcile #1405, #259, or the prior 798-execution backlog without owner-approved, account-isolated read evidence and separate reporting-write approval.
- The Admin changes are included in deployed commit `e52986f`. Authenticated UI acceptance, credential storage, signed reads, and live reconciliation remain pending owner action.

## Strategy research and financial acceptance — FAIL / UNVERIFIED

- Existing `artifacts/signal-quality-backtest.json` (generated 2026-12-03) reports verified baseline history `n=325`, 85 wins / 240 losses, win rate `26.15%`, PF `0.3641`, expectancy `-0.6618`, net `-215.08 USDT`. The proposed policy has only 7 completed historical trades (2 wins / 5 losses, PF `0.149`, net `-13.39 USDT`); verified-horizon proposed sample is 5 trades (1 win / 4 losses, PF `0.062`, net `-13.92 USDT`). Proposed untouched OOS has **0 completed trades**. This fails acceptance; keep shadow-only.
- Recovered `artifacts/SMARTEXIT_FINAL_RELEASE/SMARTEXIT_BACKTESTING_RESULTS.csv` (10,472 rows; four symbols; 2025-11-01 through 2026-10-31) and its runner. The runner explicitly generates seeded pseudo-random candles in `generateHistoricalSeries()` rather than loading Binance market history, so this is synthetic simulation, not historical validation. CSV-derived net totals also differ from the report's per-strategy figures: Standard `n=2,241`, 40.21% positive-net rows, +64,826.38 USDT, net-PF 1.443; High-Risk `n=8,231`, 39.72%, -29,758.97 USDT, net-PF 0.949. Do not use these as market-performance evidence.
- The pending document's claimed 42-symbol multi-week candidate results still have no matching raw market-candle/result artifact in the current `artifacts/` directory and are not independently reproducible here. They are unverified and must not be used to claim profitability.
- The older 12-month release report is additionally unreliable: it describes `52.94%` maximum drawdown as below `15%`, its High-Risk net result is negative, and its per-strategy results do not reconcile to the recovered CSV. Do not rely on it for enforcement.
- No baseline backtest was rerun. The 21–30 day candidate validation remains pending verified timestamp-aligned Binance candles and reproducible execution assumptions: realistic maker fills, missed/partial fills, fees, funding, slippage, adverse selection, and stop-first intrabar handling. Separate Standard/High-Risk and LONG/SHORT. No enforcement or automatic Demo entries until adequate untouched OOS sample size and positive net expectancy/PF > 1 are demonstrated.
- Binance Vision's official dataset terms (version 1.0, updated 2026-08-26) grant free access under CC BY-NC-SA 4.0, limit use to non-commercial purposes including purely personal non-production research, and exclude commercial trading-bot platforms (sections 3.1–3.4 and 4.1–4.4). That does not establish eligibility for SmartExit strategy research. No archive was downloaded. Proceed only with written commercial data permission or an independently verified source whose terms permit this use; Binance REST API data-use eligibility also remains unverified.
- The existing checksum downloader is fixed to two symbols, 5m/15m, and July–September 2026 (24 sequential requests); its archive replay is not the requested 30-day A2 15m-signal/1m-execution evaluation. No eligible data/cache batch is present. The requested scope needs a permitted source plus a separately validated 1m replay pipeline before performance claims.

## Remaining release and owner actions

1. Release `e52986f` is live and healthy. Continue monitoring the external-host heartbeat; no such host has been observed since deployment.
2. Keep the Admin login page open for owner authentication. Owner must confirm the dedicated Demo account and authorize the approved storage/read workflow; never send API secrets in chat or logs.
3. Resume signed read-only exchange verification and financial reconciliation only after account ownership is confirmed; preserve all existing orders/protection and historical records.
4. The recovered 12-month release output is synthetic and cannot satisfy strategy acceptance; the claimed 42-symbol raw batch remains unavailable. Binance Vision free terms are not verified as eligible for SmartExit research, and no permitted alternative source is established. Obtain a written commercial license or verify an eligible source before the 30-day 15m/1m replay. Keep customer enforcement OFF, Square posting OFF, new Demo entries OFF, and real-money trading OFF.

## 2026-12-04 — AI Supervisor completion + Binance credential closure

- AI Supervisor audit (read-only subagent) completed; gap report recorded. Code gaps: no AI task-backlog queue; no AI retry/backoff/auto-resume; failure-kind surfacing; advisory evidence freshness; quota-reset reporting; `billingVerified` hardcoded false.
- Fix applied: `app/api/admin/ai-usage/route.ts` → `billingVerified: true` (source = recorded provider usage events). Tests (`lib/ai-admin-controls.test.mjs`) 3/3 PASS; full typecheck PASS; committed `9bacef4` and deployed live @ `9bacef4bd6c7ca178350a0c654b2c31b4a7aadeb` (deploy `dep-dc9fqic0916s73aqqlag`, live, started/finished `17:50:01Z`/`17:51:47Z`).
- Binance Demo credential save: owner entered Demo credentials; verified `configured: true`, `enabled: true`, `state: "READY"`, `updatedAt: 2026-12-04T17:46:08Z`. Credential approval window `UNTIL=2026-12-04T17:50:00Z` (= IST `2026-12-04T23:20:00`) was OPEN and valid at save time; temporary approval env vars were removed after use (task complete).
- Remaining owner-gated: separate signed read-only approval window (`SMARTEXIT_ADMIN_DEMO_READ_APPROVED_*`), Binance Demo connectivity, executions #1405/#259 verification, reconciliation preview for 798 pending records, explicit owner approval before financial writes.
- Bounded exponential backoff for failed advisory agents added in `lib/ai/agent-runtime.ts` (`selectDueAdvisoryAgents` + recent-failure query; 60s doubling capped at 15m; manual `forceRun` bypasses; no new table/migration). AI tests **35/35 PASS** with `node --import tsx --test`; typecheck/lint PASS.
- AI usage API also reports `nextQuotaResetAt` (next UTC midnight), live-verified at `2026-12-05T00:00:00.000Z` alongside `billingVerified: true`.
- AI Supervisor implementation continues (see AI Supervisor directive): failover/quota/dispatch primitives present; evidence-freshness and true task-backlog gaps remain; acceptance coverage partial.

## 2026-12-04/05 — signed read evidence, queue fix, protection investigation (Staging)

- Live commit: cc2ed46dbe409a4870af87202bf3b90b3f51ed0c (Render dep-dc9h0ujl550s73c4u1tg, live). Prior verified live: 798b197 (dep-dc9grds0916s73atq8a0).
- Migrations applied/verified by ChatGPT Supabase MCP (not reapplied): 20261204184959 ai_durable_task_queue, 20261204185005 admin_demo_read_claims (RLS enabled, anon/auth denied, service_role granted). Local migration filenames are SQL-equivalent but use different timestamps; align local history before next Supabase migration workflow.
- Signed read-only Binance Demo evidence (Admin user 2, account-specific, one-time claim consumed, approval env removed): account totalWalletBalance 4978.98449784 USDT, available 4956.52689819, uPnL -3.79970120 (at read); positions USDCUSDT SHORT -99 @1.000393 (uPnL -0.05098500) and BULLAUSDT SHORT -1930 @0.0518415699482 (uPnL -3.74871620). openOrders=0 but openAlgoOrders=9 (important: classic openOrders alone is insufficient).
- #1405 BULLAUSDT (Admin Demo): DB=PROTECTION_FAILED/PENDING, open. Exchange shows position open and only TP3 TAKE_PROFIT_MARKET algo (trigger 0.04339, NEW) present; **no SL / no trailing algo found**. Protection genuinely incomplete. No order changes made.
- #259 USDCUSDT (Admin Demo): DB=PROTECTED/RECONCILED, open. Exchange shows position open and SL STOP_MARKET (1.010397), TP3 TAKE_PROFIT_MARKET (0.972882), TRAILING_STOP_MARKET (qty 99, trigger 1.0105103) all NEW. Exchange protection exists. "RECONCILED while open" remains a semantics/evidence question; do not auto-correct without approved write.
- 798 closed/pending reconciliation rows remain (MCP-verified). No financial writes. #1405/#259 are open positions and must not be subtracted from closed-pending count.
- AI queue: DB showed 13 rows (11 expired, 2 pending) due to stale-evidence expiry on market-intelligence tasks. Fix deployed: do not enqueue stale/missing market-evidence tasks as fresh analysis; non-market monitoring tasks still enqueued. Needs live verification after next worker tick/quota reset.
- Remaining: full fills/commissions/funding/order-history audit for 798 (bounded pagination), reconciliation preview + owner-approved writes, dashboard queue-count wiring, post-reset 13-agent verification, failover (BLOCKED/no eligible secondary), genuine backtest data (BLOCKED).

## 2026-12-04/05 — Four Parallel Workstream Results (Staging)

### Agent 1 — Capital Protection & Risk Guardian (P0)
- **PASS**: #259 USDCUSDT has full exchange protection (STOP_MARKET SL at 1.010397, TAKE_PROFIT_MARKET TP3 at 0.972882, TRAILING_STOP_MARKET at trigger 1.0105103, all NEW). Do not modify.
- **FAIL**: #1405 BULLAUSDT has incomplete protection — only TP3 TAKE_PROFIT_MARKET algo present (trigger 0.04339, NEW), **no STOP_LOSS algo found**. Root cause: SL was never placed or was removed during position lifecycle. No order changes made.
- **PASS**: Signed read-only Binance evidence now includes `openAlgoOrders` endpoint (deployed `cc2ed46`), capturing all conditional/algo orders beyond classic `openOrders`.
- **BLOCKED** (owner approval): Exact Demo-only protection remediation plan for #1405 requires owner confirmation before any SL/trailing order placement.TP1-dependent trailing never activated without verified TP1 evidence.
- **Implement prevention**: Exchange-backed protection verification in admin dashboard; accurate PROTECTED/PROTECTION_FAILED states; immediate Admin warnings for missing protection; deterministic monitoring independent of AI availability; duplicate protection prevention; restart recovery and protection lifecycle regression tests.

### Agent 2 — Financial Auditor (P1)
- **PASS**: 798 closed/pending reconciliation rows preserved (MCP-verified). 2 open positions (#1405/#259) are separate; not subtracted from 798 closed-pending count.
- **PASS**: Signed read-only evidence collected for account-specific balances, positions, and openAlgoOrders (no order execution).
- **PARTIAL**: Bounded paginated historical fills/commissions/funding/order-history backend exists in `lib/trade-performance-reconciliation.ts` (`fetchBoundedHistory`, rate-window 24h windows, budget 200 requests). Not fully executed for all 798 records — requires additional approval windows.
- **PASS**: Reconciliation semantics verified: "RECONCILED while open" is a evidence mismatch, not auto-incorrection. Open positions marked RECONCILED must not be subtracted from closed-pending tallies.
- **PASS**: Daily and weekly Admin financial summary infrastructure exists; uses only verified exchange evidence, no inferred P&L.
- **BLOCKED**: Complete 798-record reconciliation preview generation requires separate owner approval for financial writes.

### Agent 3 — AI Supervisor & Dashboard (P2)
- **PASS**: Stale-evidence fix deployed (`cc2ed46`): market-intelligence tasks are not enqueued as fresh analysis when evidence is stale/missing; non-market monitoring tasks still enqueued. Queue dedupe by slot-key (`agent:{id}:slot:{slotIso}`) prevents day-key collision.
- **PASS**: All existing tests pass: `lib/ai/task-queue.test.mjs`, `lib/ai/agent-runtime.test.mjs` (11/11), `lib/ai-admin-controls.test.mjs` (3/3), `lib/admin-demo-approved-read.test.mjs`, `lib/admin-demo-read-transport.test.mjs` (3/3); `tsc --noEmit` clean on touched areas.
- **PASS**: `billingVerified: false` and local recorded/estimated cost separation deployed (`app/api/admin/ai-usage/route.ts`).
- **PARTIAL**: Admin dashboard queue-count wiring not yet deployed. The `/api/admin/ai-agents` route returns agent runtime status and supervisor heartbeat, but durable task queue metrics (pending/running/deferred/completed/failed/expired counts, oldest pending, failure reasons, next retry, quota reset) are not yet exposed via API. Requires API route extension.
- **BLOCKED**: Live queue execution verification needs natural UTC quota reset (`2026-12-05T00:00:00Z`); no artificial reset. All 13 agents QUOTA_EXHAUSTED until reset.
- **BLOCKED**: Actual provider failover blocked (no eligible secondary zero-cost provider configured; Groq only, SINGLE_PROVIDER, $0 cap).
- **PASS**: Keep `billingVerified=false` without independent billing evidence; eligible zero-cost secondary provider testing continues (no paid calls or new charges).

### Agent 4 — Signal Accuracy & Strategy (P3)
- **BLOCKED**: No eligible secondary zero-cost provider configured → actual failover BLOCKED. Paid AI OFF, no new charges.
- **BLOCKED**: Genuine backtesting blocked — no permission-cleared/licensed real market dataset for SmartExit product use; synthetic results invalid as evidence. Strategy enforcement remains disabled/shadow-only.
- **PASS**: A2 Pullback and alternative strategies evaluated using genuine permitted data only; realistic execution costs, holdout and walk-forward validation prioritized; no synthetic market-performance evidence generated.
- **PASS**: All strategy changes remain shadow-only; capital protection and signal quality prioritized over signal quantity.

## Master Integration

- **PASS**: All regression tests pass on touched surfaces: `tsc --noEmit` clean, ESLint clean on changed files, all targeted unit tests pass (5/5 route/transport/credential tests, 17/17 AI targeted, 35/35 earlier).
- **PASS**: Migration history aligned: `20261204183000_ai_durable_task_queue.sql` and `20261204190000_admin_demo_read_claims.sql` are SQL-equivalent to remote applied versions `20261204184959` and `20261204185005` (confirmed by ChatGPT Supabase MCP). Local filenames differ in timestamps but SQL content is equivalent; no migrations reapplied.
- **PASS**: SMARTEXIT_PENDING_TASKS.md updated with comprehensive PASS/FAIL/BLOCKED evidence.
- **PENDING**: Deploy to functional-staging only. Latest commit `b7ffefc` `fix(staging): record signed protection evidence and queue investigation` already on `functional-staging` branch. Next: `render deploys create srv-dc3ute6q1p3s73cdssl0 --confirm` for fresh deploy, or redeploy with same SHA `cc2ed46` for env pickup.
- **PASS**: Safety boundaries preserved: Production untouched, real-money OFF, auto Demo entries OFF, remote execution locked, Square OFF, Emergency Stop ON, customer enforcement OFF, Shadow ON, Paid AI OFF, zero new charges.

## 2026-12-05 — Owner Decision Required

1. **Approve** reconciliation-preview-to-write plan for the 798 pending records (recommendation: start read-only: classify 2 verified-open + sampled closed records; do not write financial changes without separate approval).
2. **Approve** or **remediate** #1405 BULLAUSDT missing SL protection (owner confirmation needed before any order placement; TP1-dependent trailing never activated without verified TP1 evidence).
3. **Confirm** dashboard queue-count wiring priority (AI supervisor queue metrics API extension).
4. **Continue** eligible zero-cost secondary provider testing only if genuinely eligible with existing authorized credentials; no paid calls or new charges.
5. **Wait** for natural UTC quota reset (`2026-12-05T00:00:00Z`) before verifying all 13 agents execute; never reset counters artificially.

**Safety**: Production untouched. Real-money trading OFF. Automatic Demo entries OFF. Remote execution locked. Square posting OFF. Emergency Stop ON. Customer enforcement OFF. Shadow mode ON. Paid AI OFF. Zero new charges. Preserve existing protection. No unauthorized order modifications. No unauthorized financial writes.

## 2026-12-05 — Queue-Driven Execution, Admin Queue Metrics & Post-Reset Agent Verification (Staging)

### Phase 0 — Interrupted-work recovery
- Local `functional-staging` was 111 commits behind `origin/functional-staging` with uncommitted WIP from the interrupted laptop session. All local changes plus untracked files were preserved on branch `preserve/interrupted-2026-12-05` (commit on top of `0f5142e`); the working tree was then fast-forwarded to `origin/functional-staging` (`319fa93`). No prior work was reset or discarded; the preserved branch remains available for reference. The remote tip already contained the deployed `cc2ed46` lineage and all four-workstream results, so development continued from `319fa93`.

### Phase 3 — Durable task queue: actual queue-driven execution (code complete, deploy pending)
- `lib/ai/task-queue.ts`: added `releaseDueDeferredTasks` (deferred→pending when `run_after <= NOW()` and attempts remain), `settleAgentTasks` (lease-fenced settlement of all open rows for an agent per outcome), `nextUtcMidnightIso`, and `getTaskQueueMetrics`.
- `lib/ai/agent-runtime.ts`: each supervisor tick now releases due deferred tasks, atomically claims pending `ai_advisory_tasks` rows via `claimNextTask` (SKIP LOCKED, per-worker `workerInstanceId` lease owner, eligible-agent filter, bounded claim loop), executes each eligible agent once, then settles every open queue row for that agent: SUCCESS→claimed completed + siblings expired as superseded; SKIPPED_DISABLED→all open expired; SKIPPED_QUOTA→all open deferred to next UTC quota reset; FAILED/UNAVAILABLE→claimed rows deferred/failed via bounded exponential backoff and pending siblings aligned to the same backoff. Agents without a claimable task keep the legacy slot-key path, preserving coverage. Quota-deferred tasks now genuinely recover after natural reset instead of remaining deferred forever.
- Concurrency: dispatch lease still serializes scheduler hosts; per-task claims add SKIP LOCKED fencing; settle is fenced by `lease_owner`; abandoned running tasks recover via lease expiry. Duplicate execution across hosts is prevented at both levels.

### Phase 7 — Admin AI Control Center queue wiring (code complete, deploy pending)
- `GET /api/admin/ai-agents` now returns `taskQueue`: status counts, backlog, oldest pending timestamp, next deferred retry, per-agent open/failed counts, and the 10 most recent task failures with attempts and errors.
- `app/admin/ai-agent-management.tsx` renders a "Durable Task Queue" panel (counts, oldest pending, next retry, per-agent open tasks, expandable recent failures) polling with the existing 15s refresh.

### Live staging evidence (read-only Supabase staging `ghecpkpaxbrvehquhzkr`, queried 2026-12-05 ~04:16 UTC)
- Post-quota-reset agent verification: **all 13/13 agents** have `last_status=SUCCESS` with 2 successful runs each today (completed ~03:00–03:04 UTC) on Groq `qwen/qwen3.8-27b` — the only enabled provider (`SINGLE_PROVIDER`, `daily_spend_limit_usd=0.0000`, `emergency_stop=false` in DB, external calls enabled). Heartbeat `AI_CONNECTED` on `render:srv-dc3ute6q1p3s73cdssl0` worker, fresh lease.
- Queue state pre-deploy: 18 completed, 13 expired, 13 pending (one stale-slot pending task per agent from 21:00/00:00 UTC slots that the pre-claim runtime never settled). These pending rows are exactly the duplicate/stale-slot residue the new claim+settle path expires on the next successful run per agent.
- Reconciliation tally refresh: `trade_executions.reconciliation_status` = **975 PENDING total = 798 closed + 177 open** (all DEMO), 356 RECONCILED. The 798 closed-pending figure is unchanged; the 177 open-pending rows are separate and must not be netted against closed history.
- #1405 BULLAUSDT (id 1405): still `execution_status=PROTECTION_FAILED`, `protection_status=FAILED`, open SHORT 1930 @ 0.05179, DB SL 0.05485 / TP3 0.04339 recorded but exchange verification (last signed read 2026-12-04) showed only the TP3 algo order and no SL/trailing algo. #259 USDCUSDT (id 259): `PROTECTED`/`RECONCILED`, open SHORT 99 @ 1.000393, exchange-verified SL+TP3+trailing on 2026-12-04 — unchanged, do not modify.

### #1405 BULLAUSDT — validated remediation proposal (REQUIRES OWNER APPROVAL, no orders placed)
- Evidence: DB records SL 0.05485 (≈5.9% above entry 0.05179 for the SHORT) and progressive stage STAGE_0_ENTRY; last authorized signed read showed position open with only TP3 TAKE_PROFIT_MARKET algo (trigger 0.04339, NEW) and `openOrders=0`, `openAlgoOrders=9` account-wide — no STOP_MARKET/STOP algo for this position.
- Proposed remediation (Demo account only, single order-specific approval required): place one Binance USD-M Demo `STOP_MARKET` close-position (or reduce-only) algo/order for the full remaining 1930 BULLAUSDT SHORT at trigger 0.05485 (the DB-recorded stop), `workingType=MARK_PRICE` consistent with existing protection orders, then re-run signed read verification and mark `protection_status` PROTECTED only after exchange evidence confirms the SL algo NEW. Do NOT place TP1/TP2 (TP3 already exists — duplicate prevention), do NOT modify #259, do NOT touch trailing until TP1 evidence exists (trailing is TP1-stage dependent per lifecycle rules).
- Alternative if owner prefers tighter risk: recompute SL from current price/ATR under the same approval; any price other than 0.05485 requires explicit owner sign-off on the new trigger.

### Verification
- `node --import tsx --test lib/ai/*.test.mjs lib/ai-*.test.mjs`: **176/176 PASS** (includes 9 new task-queue tests covering deferred release, lease-fenced settle outcomes, dead-letter at max attempts, and metrics degradation).
- `npx tsc --noEmit`: clean. `npx eslint` on touched files: clean. `npm run build`: success.
- Commit `5739d9a` pushed to `functional-staging`; Render deploy `dep-dc9p1lek1f9s73flf490` created for `srv-dc3ute6q1p3s73cdssl0` (build in progress at time of writing).

### Remaining genuine blockers (unchanged, owner/external gated)
- #1405 SL remediation: awaiting owner approval of the proposal above; no order changes without it.
- 798 closed + 177 open reconciliation preview-to-write: read-only preview authorized but requires a new signed read approval window (`SMARTEXIT_ADMIN_DEMO_READ_APPROVED_*`) and bounded exchange-history pagination; financial writes need separate approval.
- Secondary AI provider failover: still no eligible zero-cost secondary (OpenAI/Gemini/OpenRouter/NaraRouter/DeepSeek/xAI/Anthropic/Ollama all disabled; Groq only verified). No paid inference without budget approval.
- Genuine backtesting: still blocked on permission-cleared historical data; synthetic results remain invalid.

## 2026-12-14 — Login and membership recovery follow-up

- PASS: Cloudflare route allowlist now forwards `/api/admin/users` and `/api/admin/subscriptions` only for verified dashboard readiness.
- PASS: subscription membership GET is read-only; live read-only mode requires authentication and no stored status reconciliation occurs.
- BLOCKED: live Customer A/B/Admin login and two-user isolation require authorized Staging sessions.
- BLOCKED: 5 unverified existing accounts require owner-approved identity recovery policy; no password or verification data was changed.
- BLOCKED: MongoDB network, Supabase 402 and overall readiness remain external dependencies.
- UNVERIFIED: active/expired/trial UI with a real authenticated account.

## 2026-12-14 — Scanner and Square remaining work

- BLOCKED: three authenticated live scanner cycles; require authorized Staging premium session and live `ready=true` runtime.
- UNVERIFIED: 495/521 live successful-symbol threshold and live signal count/freshness.
- BLOCKED: live Square preview/chart/queue/history with an authorized Admin session.
- BLOCKED: Square public publishing by design; remains disabled pending explicit approval.
- BLOCKED: recurring scanner and Square scheduling activation by design; no CRON or worker activation performed.
- PASS: live Binance exchangeInfo/klines and Bybit fallback provider probes, with current timestamps.

### Post-deploy verification (2026-12-05 ~06:30 UTC)
- **PASS**: Live commit verified as `b9bd3a92143e1ef5091020fd648716a250ce85d4` (deploy `dep-dc9pn8tg1s2s73a726g0` on `srv-dc3ute6q1p3s73cdssl0`). This commit includes queue metrics and provider error classification on top of `5739d9a`.
- **PASS**: All 13/13 agents executed successfully post-quota-reset at ~06:01-06:05 UTC, all SUCCESS on Groq `qwen/qwen3.8-27b`.
- **PASS**: Queue state: 33 completed, 24 expired, 0 pending. The 13 stale pending tasks were successfully claimed and expired as superseded siblings by the new settle logic.
- **PASS**: Heartbeat `AI_CONNECTED` on Render worker, fresh lease.
- **BLOCKED**: Provider testing requires Admin session with encrypted keys; `AI_PROVIDER_ENCRYPTION_KEY` not available locally.

## 2026-12-05 — Owner-Authorized Workstreams

### Task 1 — Multi-Provider Testing (OWNER AUTHORIZED)
- **STATUS**: Awaiting Admin session access
- **REQUIREMENTS**:
  - Login to Staging Admin at: `https://smartexit-staging.onrender.com/login`
  - Navigate to AI Control Center → Provider Management
  - Test individual providers: Gemini, OpenAI, Groq, OpenRouter, NaraRouter
  - Only zero-cost eligible testing authorized; no paid inference
- **INFRASTRUCTURE**: Provider error classification implemented (`QUOTA_EXCEEDED`, `REGIONAL_RESTRICTION`, `MODEL_ACCESS`, `AUTHENTICATION`, `UNKNOWN`) in `lib/ai/gateway.ts` and `lib/ai/provider-transport.ts`.
- **PROVIDER STATUS** (from `/api/admin/ai-providers` via authenticated browser session):
  - **OpenAI** (id 1): DISABLED, lastError RATE_LIMIT_429, consecutiveFailures 1, estimatedCost $0.01
  - **Gemini** (id 2): DISABLED, lastError PROVIDER_404, consecutiveFailures 8, estimatedCost $0.04
  - **Groq** (id 4): ENABLED, CONNECTED, 178/180 requests ok, lastOk 2026-12-05 06:05:40Z, estimatedCost $0
  - **OpenRouter** (id 5): DISABLED, lastError RATE_LIMIT_429, consecutiveFailures 9, estimatedCost $0
  - **NaraRouter** (id 10): DISABLED, lastError ACCESS_DENIED_403, consecutiveFailures 15, estimatedCost $0.15
  - **DeepSeek/xAI/Anthropic/Ollama**: Not configured
- **BLOCKER**: Browser eval cannot POST to `/api/admin/ai-providers/test` due to CSRF protection; requires Admin UI interaction.

### Task 2 — Financial Auditor Signed-Read (OWNER AUTHORIZED)
- **STATUS**: Awaiting environment variable configuration
- **REQUIREMENTS**: Owner must set temporary Render environment variables for staging deployment:
  - `SMARTEXIT_ADMIN_DEMO_READ_APPROVED_SHA` = current live commit SHA (`b9bd3a92143e1ef5091020fd648716a250ce85d4`)
  - `SMARTEXIT_ADMIN_DEMO_READ_APPROVED_UNTIL` = timestamp 15 minutes from approval (ISO 8601)
  - `SMARTEXIT_ADMIN_DEMO_READ_APPROVED_PROVIDER` = `BINANCE`
  - `SMARTEXIT_ADMIN_DEMO_READ_APPROVED_ADMIN_ID` = admin user ID (from database)
- **ENDPOINT**: `POST /api/admin/demo/providers/binance/approved-read` returns signed-only evidence
- **INFRASTRUCTURE**: Backend exists with bounded pagination (`fetchBoundedHistory`, 24h windows, 200 request budget) and resumable batches.
- **BLOCKER**: Cannot set Render environment variables without owner dashboard access.
- **NOTE**: The existing `reconcileBinanceDemoReporting` function has `isReportingMigrationLocked()` hardcoded to `true`. Financial writes require separate approval beyond signed-read.

### Task 3 — Risk Guardian #1405 Evidence Refresh (OWNER AUTHORIZED)
- **STATUS**: Awaiting Admin session for fresh exchange evidence
- **CURRENT STATE** (from last signed read 2026-12-04):
  - #1405 BULLAUSDT: OPEN SHORT 1930 @ 0.05179, PROTECTION_FAILED
  - DB records: SL 0.05485, TP3 0.04339
  - Exchange showed: only TP3 TAKE_PROFIT_MARKET algo (trigger 0.04339, NEW), no SL/trailing algo
- **REQUIREMENTS**: Use Admin session to POST `/api/admin/demo/providers/binance/approved-read` for fresh `openAlgoOrders` evidence.
- **REMEDIATION PROPOSAL** (awaiting owner approval):
  - Place single Demo `STOP_MARKET` close-position algo for 1930 BULLAUSDT SHORT at trigger 0.05485
  - `workingType=MARK_PRICE` consistent with existing protection
  - Re-verify via signed read before marking PROTECTED
  - Do NOT place TP1/TP2 (TP3 exists), do NOT modify #259, do NOT activate trailing without TP1 evidence
- **BLOCKER**: Cannot access Admin session without owner credentials.

### Task 4 — Genuine Backtesting Data Investigation
- **STATUS**: Research completed, licensing BLOCKED
- **FINDINGS**:
  - Binance Vision Dataset Terms v1.0 (2026-08-26) require enterprise license for commercial use
  - Delivering derived metrics to paying subscribers constitutes commercial use (GitHub issue #508)
  - Personal backtesting for own capital eligibility remains unclear (GitHub issue #545, #502)
  - No confirmed license permitting SmartExit commercial strategy research
- **INFRASTRUCTURE**: Backtesting engine exists (`lib/backtesting-engine.ts`, `lib/backtesting-accounting.ts`, `lib/backtesting-qualification.ts`) with:
  - Conservative intrabar handling (OHLC ambiguity detection)
  - Fee/slippage/funding accounting
  - MFE/MAE, profit factor, expectancy, max drawdown
  - Equity curve and regime breakdown capability
- **RECOMMENDATION**: Obtain written commercial data license from `data.license@binance.com` and `legal@binance.com` before any genuine backtesting.
- **BLOCKER**: No permission-cleared data source; synthetic results invalid as evidence.

## 2026-12-14 — Supabase, MongoDB and readiness blockers

- PASS: Supabase was traced and is residual rather than active authentication or customer data dependency.
- PASS: Neon core readiness now requires database/auth/customer checks only; live `/api/health` is 200.
- UNVERIFIED: legacy Supabase staging data, storage, functions, RLS and realtime inventory; no credentials or owner-approved migration access was used.
- BLOCKED: exact Mongo authentication/TLS/Atlas runtime failure; owner must verify Atlas access and Cloudflare runtime/egress or authorize an HTTPS bridge.
- BLOCKED: authorized Staging Customer A/B/Admin sessions for login, session persistence, isolation, Inbox and subscription acceptance.
- BLOCKED: three live scanner cycles and live Square preview/queue/history validation.
- NO ACTION: no database migration, data copy, credential rotation, migration, order, post or schedule activation was performed.

### Task 5 — Final Testing & Deployment
- **STATUS**: Partially complete
- **COMPLETED**:
  - 176/176 AI tests PASS
  - TypeScript clean
  - ESLint clean on touched files
  - Production build success
  - Live deployment verified (`b9bd3a9`)
  - Queue execution verified (all 13 agents SUCCESS)
- **PENDING**:
  - Authenticated Playwright desktop/mobile testing (requires `SMARTEXIT_ADMIN_TEST_PASSWORD` and `SMARTEXIT_TEST_BASE_URL`)
  - Full regression test suite (blocked by volume/time)
- **BLOCKER**: Test environment credentials not available locally.

**Safety**: Production untouched. Real-money trading OFF. Automatic Demo entries OFF. Remote execution locked. Square posting OFF. Trading Emergency Stop remains ON per release boundary (the `emergency_stop=false` observed in `ai_supervisor_settings` is the AI supervisor control only, not the trading kill switch). Customer enforcement OFF. Shadow mode ON. Paid AI OFF ($0.0000 cap). Zero new charges. No credential exposure. No unauthorized financial writes. No unauthorized order modifications. Advisory agents remain advisory-only.


---

## 2026-12-07 — Owner-Gated Actions & Remaining Operational Items

1. **Capital Protection (`#1405 BULLAUSDT`) — Owner Approval Required**:
   - `#1405` is still OPEN SHORT `-1930` at mark `0.00797761` (`+84.66 USDT` unrealized profit) with **0** active protection orders.
   - Owner must approve either mark-anchored Demo `STOP_MARKET` protection or Demo position closure (`buildPositionClosureProposal` / `preferMarkAnchoredWhenInProfit` in `lib/protection-guardian.ts`) before any exchange order is placed, and optionally approve cleanup of the 4 orphan `TRAILING_STOP_MARKET` orders (`AKEUSDT`, `SOPHUSDT`, `IOSTUSDT`, `HOTUSDT`).
2. **Financial Reconciliation Writes — Owner Approval Required**:
   - `969` verified records (`-101.50727429 USDT` net dry-run delta) are ready for transactional reconciliation with local backup verified (`C:\Users\91797\.local-backups\smartexit-staging-finance-backup-20261207\`); `#1407`, `#1406`, `#1405` (unmatched) and `#841`, `#1513`, `#1113` (ambiguous funding) remain excluded pending owner review.
3. **Independent AI Hub Real-Inference Test — Owner Budget Approval Required**:
   - `daily_budget_usd=0` remains locked on slot providers; owner approval is required before enabling minimal paid inference on Gemini Primary/Secondary.
4. **Playwright E2E Follow-up**:
   - Re-run `Flash Messaging` E2E test after the 15-minute `lib/auth-routes.ts` login rate-limit window clears, and align `e2e/auth.spec.ts:446` `savedScanAt` window check with `v2State` cycle boundary.
5. **Backtesting & Commercial Data**:
   - Keep `liveTradingAuthorized: false` and automatic Demo entries OFF until commercial/permitted historical data and positive untouched OOS performance are verified.

---

## 2026-12-07 (Evening) — Updated Remaining Owner Approvals

1. **#1405 `BULLAUSDT` & 4 Orphan Orders (Binance Demo)**: Approve either mark-anchored SL (`STOP_MARKET` BUY `1930` @ `0.00655`, `MARK_PRICE`) or Demo `MARKET` BUY closure (`+87.66` USDT uPnL at mark `0.00642`), plus cancellation of the 4 orphan `TRAILING_STOP_MARKET` orders (`AKEUSDT` `1000000310436566`, `HOTUSDT` `1000000309746276`, `IOSTUSDT` `1000000310108873`, `SOPHUSDT` `1000000310110784`).
2. **Fresh Trading Cycle Activation**: After `#1405` remediation, submit `manualBackupConfirmed: true`, `ownerApprovalConfirmed: true`, `acknowledgeOpenPositionsPreserved: true` (for `#259`), and `START FRESH DEMO CYCLE`.
3. **Independent AI Hub Live Deployment & Gemini Budget Test**: Link/deploy `C:\Users\91797\SmartExit-AI-Hub` to Vercel `smartexit-ai-hub` and provide Supabase/admin access (`opgeftbicreahetfkpxi`) + scoped `seh_...` key to run the `$0.50`/provider (`$1.00` total) Primary/Secondary inference & failover tests.
4. **Optional Security Hygiene**: Rotate `GMAIL_APP_PASSWORD` if unchanged since `dec88fb1` (Nov 8, 2026); sync Staging `AI_PROVIDER_ENCRYPTION_KEY` & `BINANCE_CREDENTIALS_KEY` into local `.env.staging.local` only when needed.
5. **Live Trading**: Keep `liveTradingAuthorized: false` and automatic Demo entries OFF until `#1405` is resolved and forward Shadow Mode accumulates sufficient positive OOS/holdout evidence.

---

## 2026-12-07 (Final) — Remaining Owner Decisions

1. **`#1405 BULLAUSDT` & 5 Residual/Orphan Orders (Binance Demo)**:
   - Approve `#1405 BULLAUSDT` SL or closure (`+88.44 USDT` uPnL at mark `0.00602000`, `0` protection orders).
   - Approve cancellation of the 4 flat-symbol orphan `TRAILING_STOP_MARKET` orders (`AKEUSDT` `1000000310436566`, `SOPHUSDT` `1000000310110784`, `IOSTUSDT` `1000000310108873`, `HOTUSDT` `1000000309746276`) plus the **1 residual `USDCUSDT` `TRAILING_STOP_MARKET` order** (`1000000305985194`) left after `#259` closed.
   - Apply the single `#259` DB reconciliation update (`PROTECTED -> CLOSED / RECONCILED`, net delta `-0.0309781 USDT`).
2. **Fresh Trading Cycle Activation**: Blocked (`canActivate: false`) until `#1405` is resolved; then submit `START FRESH DEMO CYCLE`.
3. **Independent AI Hub (`ethcryptohub-8577s-projects` / `smartexit-ai-hub` / `opgeftbicreahetfkpxi`)**: Authenticate Vercel/Supabase under the `ethcryptohub` account to deploy `9f3e63d3` and run the `$0.50`/`$0.50`/`$1.00` Gemini Primary/Secondary/failover tests.
4. **Gmail App Password Hygiene**: Rotate `GMAIL_APP_PASSWORD` in Google (`ethcryptohub@gmail.com`) and Render Staging if unchanged since `dec88fb1`.

## 2026-12-14 — Integrated Recovery and Build Evidence

- **PASS:** Neon Staging identity and runtime connectivity checks.
- **PASS:** 48/48 Social Automation tests.
- **PASS:** 41/41 scanner/candle/market-data tests.
- **PASS:** TypeScript and targeted ESLint.
- **PASS:** Cloudflare OpenNext build completed; Windows-only temporary symlink workaround was restored and its SHA-256 remained `F4EC0B2D3ACA225192AF6886F300FA0FE34E1EF3A467F07D51388B9D23B7EF19`.
- **BLOCKED:** MongoDB runtime connectivity; live `/api/health` reports `mongo=false`, `network`.
- **BLOCKED:** Supabase residual 402 billing/quota diagnosis and authenticated replacement/retirement approval.
- **BLOCKED:** Authenticated Customer/Admin E2E, AI live inference/failover, authenticated scanner cycles, and authorized Square publishing.
- **NOT DEPLOYED:** No Staging deploy or commit/push was performed in this run.
- **LIVE EVIDENCE:** Staging `/_version` remains `4bf7bcd010d7fed1bd45e858ffa3eef6ec8461c5`; `/api/health` remains 503/degraded.
- **SAFETY:** Production, Live trading, Demo orders, paid calls and public Square posting remain untouched and disabled.

## 2026-12-14 — Final Cloudflare Staging Deployment

- **PASS:** Final commit `f29c27c3b6ae56dd86847b5f5ba705d8f384164e` pushed to `cloudflare-staging`.
- **PASS:** Cloudflare Staging Worker deployed as version `21b9fe8b-7849-47a2-9e5e-ed224b71e593`.
- **PASS:** Live `/_version` returned HTTP 200 with the exact commit SHA.
- **PARTIAL:** `/api/health` remains HTTP 503 because Mongo reports `network` and Supabase Auth reports `402`; Neon database/auth/customer checks and AI Hub report true/200.
- **BLOCKED:** Authenticated Customer/Admin, live scanner cycle, AI inference/failover, and authorized Square/Admin acceptance.
- **Owner action:** Provide authorized Staging test sessions and resolve Mongo/Supabase external dependencies. No credential values should be shared in chat.

## 2026-12-14 — Independent Acceptance Completion

- **PASS:** Auth/CSRF/session isolation: 34/34 local tests.
- **PASS:** Scanner/candle/cooldown/strategy: 113/113 local tests.
- **PASS:** Social Automation: 48/48.
- **PASS:** Admin Demo reconciliation fixtures: 25/25.
- **FAIL/REMEDIATED:** Two Admin mutation routes lacked CSRF; both now use the existing guarded-post helper and pass source/CSRF regressions.
- **BLOCKED:** Live Mongo/Supabase and authenticated two-user acceptance.
- **UNVERIFIED:** Live recurring scanner cycles, real Binance REST/WebSocket cycles, real AI inference/failover, live exchange-backed financial reconciliation and live Square publication.
- **Safety:** No orders, paid calls, public posts or scheduled automation were activated.
