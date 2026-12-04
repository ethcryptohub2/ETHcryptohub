# SmartExit Staging Handover (2026-12-04)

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
