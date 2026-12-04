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
- Staging `/api/health` reported a completed aggregate scan of 521 eligible / 521 successful / 0 failed / 0 skipped at `2026-12-04T12:34:51.388Z`, then `SCANNING` at approximately `13:31Z` with 448/521 successful (85.99%), and a later completed 521/521 aggregate at `2026-12-04T13:33:03.479Z`. These are scheduler aggregates, not proof of distinct per-symbol coverage: the health route omits cycle ID and per-symbol results. Code persists aggregate `scanner_v2_state` in `app_settings`; `scanner_candidate_snapshots` is keyed by `(symbol,timeframe)` and stores no cycle ID, so the earlier 9-symbol latest-timestamp snapshot cannot be reliably joined to a complete cycle. Unique cycle coverage, per-symbol failures, and freshness remain unverified pending authenticated readback or cycle-level evidence.

## Admin Demo credentials and financial reconciliation — BLOCKED ON OWNER

- The local credential route now requires Admin auth, CSRF, exact Render service/project identity, encryption readiness, commit-bound approval, and explicit owner confirmation. First credential save may initialize only that Admin's identity; stored credentials remain disabled and cannot authorize remote execution.
- The Admin Demo Lab route redirects to the Staging login page, which remains open for the owner. Unauthenticated GETs to credential-storage, approved-read, and Demo-testing endpoints all returned HTTP 401 `Sign in is required`; therefore the post-deploy staging identity fix could not yet be checked beyond confirming that authentication is enforced. No credential was requested or entered. Owner must sign in and confirm the dedicated Demo account before the authorized storage/read workflow.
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
