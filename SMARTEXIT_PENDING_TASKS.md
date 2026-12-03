# SMARTEXIT Pending Tasks

Last checked: 2026-12-03
Worktree: `C:\Users\91797\Ethcryptohub-signal-quality`
Branch: `codex/signal-quality-supervisor`
Baseline commit: `eb8fdb24a4adf9df35f1030ede4ad9051a14ca03`
Latest live commit: `011e6a982bf22c994f2cbe7c1e107fd20f533256`
Latest live Render deploy: `dep-dc8o63c9v7es739pl27g` (live on `srv-dc3ute6q1p3s73cdssl0`, `smartexit-staging`)

Existing modified and untracked work is preserved. Commits `0f11e1852e1925db189ecd41aa2b123b612d8cbf`, `16a97e1ce944028dfedd988cff1d2d0219bcaf97`, and `011e6a982bf22c994f2cbe7c1e107fd20f533256` are pushed to `functional-staging` and live on Render Staging (`dep-dc8o63c9v7es739pl27g`). Render env flags `SMARTEXIT_AI_PAID_CALLS_AUTHORIZED=true` and `SMARTEXIT_AI_RUNTIME_MAX_COST_USD=0.0100` were enabled for existing credit testing. Live inference tests ran against OpenAI, NaraRouter, and Gemini; all 3 failed due to upstream account/plan/geo blockers (detailed below). Fail-closed safety was restored (`Emergency Stop` checked, `0/13` agents active). Trading and reconciliation remain untouched.

| # | Task | Status | Evidence / blocker |
|---|---|---|---|
| 1 | AI safety guard | **PASS — deployed fail-closed guard live** | Commits `8cc1709` through `011e6a9` are live on Render. Server enforces `SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED`, `SMARTEXIT_AI_PAID_CALLS_AUTHORIZED`, `SMARTEXIT_AI_FREE_USE_AUTHORIZED`, daily request/token/spend caps, per-provider monthly caps, and cooldowns. Unauthenticated `/api/admin/ai-*` returns 403. |
| 2 | Automatic model discovery | **PASS — OpenAI & NaraRouter verified; Gemini geo-blocked** | Live authenticated catalogs on `011e6a9`: OpenAI (`#1`) `100` models; NaraRouter (`#10`) `48` aliases (`PAYG enabled; sub unverified`); Gemini (`#2`) `0` (`HTTP_400: User location is not supported for the API use.`); Ollama `0` (`NETWORK`). UI model dropdown now allows paid-classified selection when `paidCallsAuthorized` and positive monthly cap are set, plus custom alias override. |
| 3 | Actual AI connectivity | **BLOCKED (Upstream Account / Geo) — Runtime & Scheduler Live, 0/13 Agents Active** | `lib/ai/agent-runtime.ts`, `workers/ai-agent-worker.ts`, `/api/admin/ai-agents/run`, `/api/cron/ai-advisory`, and `/api/admin/ai-providers/diagnostics` are live on `011e6a9`. Scheduler heartbeat confirmed (`2026-12-03T15:12:04Z`, `WORKER`, fail-closed). Live `Test Connection` results: **OpenAI (`#1`, `gpt-4.1-mini`)** -> `HTTP 429 RATE_LIMIT` (`You have no credits remaining`); **NaraRouter (`#10`)** -> `HTTP 403 ACCESS_DENIED` (`Your plan does not include the requested model.`) across 14 tested models across all 11 families (`claude-haiku-5.5`, `gpt-5.6-luna`, `deepseek-v4.1-flash-eco`, `deepseek-v4-flash`, `qwen3.8-flash`, `glm-5.3-flash`, `minimax-m3.1-flash`, `mimo-v2.6-flash`, `kimi-k3`, `muse-spark-1.2`, `muse-wonder`, `drex-max-v1.1`, `jev-1.14.0`, `grok-4.7`) and `HTTP 404` on `auto/bynara`; **Gemini (`#2`)** -> `HTTP 404` deprecated on `gemini-2.5-flash` / `gemini-2.5-flash-lite` and `HTTP 400` location error on `gemini-3.5-flash-lite` & `gemini-3.5-flash`. Today's AI usage ledger: `21` test requests (`0` success), `$0.200000` local reserved estimate (`$0.00` verified upstream spend). All 3 providers disabled and Emergency Stop re-enabled; `0/13` agents active. |
| 4 | Binance reconciliation | **PARTIAL — PF 1.81 vs `-215.08` audited & matcher fixes applied; live Demo sync requires Staging write gate** | Audited exact PF discrepancy in Staging SQL: pre-commission `realized_pnl` (`215.740004 / 119.103278 = 1.8114`, net raw `+96.6367 USDT`) excluded `344.8683 USDT` commissions and `-4.8686 USDT` funding (`325` reconciled trades: `85` wins, `240` losses, win rate `26.15%`, net PF `0.3641`, net `-215.0823 USDT`). Sync stopped at `2026-11-30T01:00:28Z`, leaving `797` `CLOSED` Demo executions (including `1406 GLMUSDT`, `1407 BTCDOMUSDT`, `1475 HANAUSDT`) `PENDING`. Fixed `lib/trade-performance-reconciliation.ts` to resolve null `binance_order_id` via `client_order_id`, include `progressive_sl_order_id`/`progressive_sl_client_algo_id`, fall back to synced `ORDER` exchange IDs, and prioritize `PENDING` batches (`maxExecutionLimit`). Local signed Demo decryption failed with key mismatch vs Staging `BINANCE_CREDENTIALS_KEY`; Admin Demo sync requires Staging `SMARTEXIT_DEMO_REPORTING_WRITES_APPROVED=true` + Admin trigger. |
| 5 | Signal accuracy | **PASS (Audit & Backtest Complete) — Shadow Mode Retained** | Reconstructed timestamp-aligned closed USD-M Futures candles (`1,200/1,200` queued signals, `0` skipped, prioritizing all `325` verified-trade signals, zero look-ahead) via `fapi.binance.com/fapi/v1/klines`, fixing spot-only klines & 2h/6h volume bugs in `reconstruct/route.ts` and JSONB shadowing + circuit-breaker deadlock bugs in `backtest-signal-quality.mjs`. Fixed-policy causal walk-forward (`artifacts/signal-quality-backtest.json`): full baseline `325` trades (`85W/240L`, `26.15%` win, PF `0.3641`, `-215.08 USDT`, DD `215.08`) vs proposed `25` approved signals (`7` verified trades: `2W/5L`, `28.57%` win, PF `0.1487`, `-13.39 USDT`, DD `15.73`, `20` missed); OOS verified-trade horizon baseline `228` trades (`46W/182L`, PF `0.3684`, `-94.35 USDT`) vs proposed `5` (`1W/4L`, PF `0.0620`, `-13.92 USDT`). Filtering reduces loss magnitude/drawdown but does NOT yet achieve PF > 1.0 after commissions, so **shadow mode (`shadow_mode=true`, `customer_enforcement_enabled=false`) is retained**. |
| 6 | Staging deployment | **PASS — Gate A live (`16a97e1`); Gate B releasing** | Gate A deployed at `16a97e1ce944028dfedd988cff1d2d0219bcaf97` (`dep-dc8o2bbrjlhs73fu46k0`, live). `/api/health` returned `200 HEALTHY` (`95 ms` DB, `521` eligible / `448` scanned), `/api/admin/ai-agents` returned `403`, `/api/cron/ai-advisory` returned `401`. Built-in webview browser reported `BROWSER_UNAVAILABLE` (`conversation is not open in any Hub window`). `47/47` Gate A + Gate B tests, `tsc --noEmit`, targeted ESLint, and `validate:migrations` pass cleanly before Gate B release. |

## Gemini root-cause diagnostic — 2026-12-03

| Check | Result |
|---|---|
| Live Singapore Staging discovery | **BLOCKED**. Authenticated Admin `Refresh Models` and `/api/admin/ai-providers/diagnostics` reproduced `HTTP 400: User location is not supported for the API use.`. Live Gemini catalog remains `0` models. |
| API key | Saved encrypted key (`••••••••1o8Q`) is present and decrypts (`keyStatus: PRESENT`); key value was never displayed or copied. |
| Model configuration | Tested `gemini-2.5-flash` (`HTTP 404`: model no longer available to new users, recommends `gemini-3.5-flash-lite`), `gemini-2.5-flash-lite` (`HTTP 404` deprecated), `gemini-3.5-flash-lite` (`HTTP 400` location unsupported), and `gemini-3.5-flash` (`HTTP 400` location unsupported). Provider disabled after failures. |
| IPv4 connectivity | Render Singapore outbound IPv4 verified via `/api/admin/ai-providers/diagnostics`: **`74.220.52.132`** (`ip-74-220-52-132.singapore-egress.render.com`, geolocated SG / `AS16509`). Connected to Google IPv4 `172.217.116.4` and received `HTTP 400: User location is not supported for the API use.`. |
| IPv6 connectivity | Google AAAA records resolve (`2001:4860:4842:400::`, etc.); Render Singapore IPv6 probe returned `connect ENETUNREACH` (`api64.ipify.org` returned IPv4 `74.220.52.132`). |
| Render outbound IP/geolocation | **VERIFIED**: `74.220.52.132` (Render CIDRs `74.220.52.0/24` and `74.220.60.0/24`). |
| Gemini regional eligibility | Official Gemini docs list Singapore as supported, yet Google's API endpoint rejects Render Singapore egress IP `74.220.52.132` with HTTP 400 geo-restriction. |
| Gemini project configuration | **UNVERIFIED**. Google AI Studio / Cloud project tier & billing state require owner Google console check. |
| Oregon diagnostic service | **NOT CREATED**. No Render Oregon copy was provisioned to avoid duplicating Staging secrets/DB workers without explicit need. |
| Cost | `$0.040000` reserved estimate (4 failed test calls today; `$0.00` verified upstream spend). |

## NaraRouter provider — deployed release and zero-cost verification — 2026-12-03

- Added the first-class `NARAROUTER` provider in local provider validation, fixed-origin security allowlist, encrypted-key Admin form, model discovery, runtime provider factory, gateway and OpenAI-compatible chat-completions transport.
- Base URL is fixed by the UI default to `https://router.bynara.id/v1`; server allowlist only accepts HTTPS origin `https://router.bynara.id`, rejecting other hosts/ports/protocols.
- `/v1/models` maps official IDs, display names, context window and IDR price metadata. Positive listed prices are PAYG token rates; the local dropdown conservatively labels these `PAID`, missing/ambiguous rates `UNKNOWN`, and only explicit zero input/output rates `FREE`. This cost label does not determine whether an active subscription quota covers the model.
- Authenticated `/v1/models` returned 48 aliases. Official docs say this endpoint returns aliases the key's plan entitles; the normalized response exposed PAYG rates but no active plan name, quota class, subscription coverage, or remaining-token data.
- Official NaraRouter `/pricing` labels listed per-token rates as "Pay-as-you-go model prices." The docs separately state subscription plans grant model sets and quota buckets per model class. A positive PAYG price alone does not establish that an eligible subscription request is billed per token.
- Public `/api/plans` advertises Free at 7M tokens/day and 15 RPM, but its Free record has `models: []`. The official docs describe `/v1/models` and MCP `list_models` for eligible aliases; MCP `get_balance` is a free read for Rupiah credit totals/held/available, not the daily token quota. No official account token-usage endpoint or mapping from the 48 aliases to Free-plan quota classes was found in the developer docs.
- The homepage says a Free model is included and its public quickstart uses `auto/bynara`; that alias was not among the authenticated 48, and the public Free plan record lists no model IDs. Treat it as an unverified public example, not permission to call it.
- Authenticated NaraRouter dashboard navigation redirected to `/login`; no owner session was available. Account tier, remaining daily tokens, per-model-class eligibility, and exact Free-covered model IDs remain **unverified**. Do not equate 48 key-visible models or positive PAYG rates with subscription coverage; no inference is authorized.
- Commit `0d6e12f576e23b5120923002241bb9ebbb6a3402` (`feat(smartexit): add NaraRouter AI provider`) is included in deployed Staging commit `b58d0768bed878f772d97e382e11a5ea3c8ca045`, Render deploy `dep-dc8mf2eq1p3s738iivig` (live).
- Migration `202612030002_nararouter_provider.sql` was applied transactionally to the verified Staging project after checking its prerequisite, existing constraint, RLS and exact migration ledger. Post-migration readback: one exact ledger row, validated provider constraint includes `NARAROUTER`, RLS enabled and forced, zero NaraRouter config rows.
- The owner saved the key through the authenticated encrypted Admin flow; it was not copied into chat or returned by the UI. Authenticated discovery succeeded: **48 key-visible model aliases** with positive PAYG rates. The UI labels and disables them as `PAID` under the conservative zero-cost policy; this is not proof of subscription charges or Free-plan inclusion. The previously typed `auto` selection was unavailable and has been cleared.
- To preserve the zero-paid rule, the provider remains `enabled=false`, owner-verified free eligibility false, selected model empty, and monthly cap `$0`. Global Emergency Stop remains active. Test Connection was blocked by that stop; no inference was made. No model is verified as covered by the account's Free quota, so routing and agent activation remain blocked.
- The authenticated Admin Edit Provider form remains open with the encrypted key preserved server-side, searchable catalog dropdown and Refresh Models visible. The NaraRouter Test Connection action remains disabled while the provider is off and Emergency Stop is active.
- Existing queueing, per-provider/durable rate limits, cooldown, token budgets and Supervisor scheduling are reused. Agents remain disabled until a real zero-cost response validates the account/model.
- Local targeted tests: 30 provider, transport, security and migration tests pass; TypeScript, targeted ESLint and migration validation pass. Actual authenticated catalog count is 48; all have positive PAYG rates. Inference and agent responses remain **BLOCKED** because Free-plan account coverage and remaining quota were not verified.

## NaraRouter account Free-plan entitlement — read-only investigation — 2026-12-03

- Official docs reviewed: `https://router.bynara.id/docs`, `https://router.bynara.id/pricing`, and `https://router.bynara.id/api/plans`.
- PAYG catalog prices are distinct from subscription quotas: official docs describe subscription model sets and per-model-class daily token buckets separately from per-token PAYG rates.
- The authenticated 48-model catalog is evidence of key-visible aliases, not evidence that all 48 are included in Free quota. Public Free plan data lists no model IDs; exact free-covered aliases remain unresolved.
- `/mcp` documentation exposes free-read `list_models` and `get_balance`; `get_balance` reports Rupiah credits, not used/remaining daily subscription tokens. No public account token-usage endpoint is documented.
- The provider dashboard required owner sign-in and redirected to `/login`; no secret was entered or exposed. Inference was stopped before any POST. NaraRouter remains disabled and spend remains `$0`.

## AI provider activation attempt — 2026-12-03

- Refreshed the authenticated NaraRouter model catalog in the Admin form. It still contains 48 aliases; no `Agnes 2.5 Flash` or Gemini 2.5 Flash alias is present.
- The official homepage advertises a Free model and uses `auto/bynara` in its public quickstart. That alias is absent from the 48-model catalog, and the public Free plan endpoint reports an empty `models` list. Neither proves that this saved API key can use the alias without PAYG charges.
- Corrected local discovery/UI metadata to keep PAYG availability/prices separate from subscription coverage. NaraRouter entries now carry `paygEnabled` and `subscriptionCoverage: UNKNOWN`; the Admin dropdown explains that coverage is unverified and keeps these entries blocked. No model was marked Free and no spending gate was changed. This local change is not committed or deployed.
- Validation: `node --import tsx --test lib/ai/model-discovery.test.mjs` passed 5/5; `npx tsc --noEmit` passed; targeted ESLint passed.
- Current Admin state: NaraRouter disabled, key retained server-side, no model selected, monthly cap `$0`; Emergency Stop remains active and Test Connection is disabled. OpenAI catalog has 100 models but inference is paid-policy blocked; Gemini catalog is unavailable with prior regional HTTP 400 / `RATE_LIMIT_429`; Ollama is unavailable with `NETWORK`; DeepSeek, Groq, OpenRouter, xAI and Anthropic have no configured keys. No eligible zero-cost provider is verified.
- At this checkpoint, no inference request, agent activation, external dispatch, or spending-policy change had been made. Spend remained `$0`; 0/13 advisory agents active. Free-tier usage still requires account-level NaraRouter entitlement and quota evidence. The owner has since authorized paid-classified models; current gating is now the zero daily hard cap, zero request/token limits, and active Emergency Stop recorded below.

## Paid-class model activation — 2026-12-03

- Owner authorization now covers paid-classified models, but the live Admin controls remain fail-closed: Emergency Stop checked, external calls disabled, daily request/token limits `0/0`, and daily spend limit `$0`. No request can be sent, and no existing provider account balance is visible from the authenticated Admin session. The required per-provider monthly caps and global daily hard cap have not been approved/set; do not infer a nonzero budget from old provider form values.
- Hardened paid dispatch so the server requires explicit paid-call authorization and a positive per-request estimate within the daily spend limit. Provider HTTP 402 is classified as exhausted credits with a persisted one-hour cooldown; 401/403 use a 15-minute cooldown; 429 honors `Retry-After` and is persisted for a conservative one-hour cooldown; other provider/network failures cool down for one minute. Automatic failover moves to the next provider without retrying the failing one in the same dispatch.
- Focused AI tests pass **14/14**; `npx tsc --noEmit` and targeted ESLint pass. No secrets were read or exposed. This safety change is deployed at commit `07a664d91d7b867e25afdba4953259e3a37427ae`, Render deploy `dep-dc8n69flot8c73b9mgfg`.
- No provider was enabled, no Emergency Stop was released, no inference or agent was run, and spend remains `$0`. 0/13 advisory agents active. Continue only after a nonzero hard daily spend ceiling and per-provider monthly limits are confirmed; existing AI request/token limits should remain capped for gradual testing.

## Migration ledger evidence

Authenticated SQL verified migrations `202612020005`, `202612020006`, and `202612030001` are applied. `quality_approved` default is false, signal-quality RLS is enabled, and shadow mode/customer enforcement remain disabled.

Local `npm run validate:migrations` passed: all expected migration files and read-only verification files are present, ordered, and free of duplicate versions. Its database status is `UNKNOWN`; the remote ledger query above is the Staging database evidence.

## Authenticated Admin observations

- Admin and Supabase SQL sessions are authenticated and accessible.
- OpenAI live catalog: 100 models. Gemini live catalog: 0 with HTTP 400/manual fallback. Ollama live catalog: 0 with network/manual fallback. NaraRouter authenticated catalog: 48 key-visible aliases, all with positive PAYG rates; actual subscription coverage is unresolved.
- OpenAI Test Connection: HTTP 403 paid-call gate. Gemini: 0/4 success; saved `RATE_LIMIT_429`. Ollama: quota exhausted/network.
- Agent registry: exactly 13 planned rows; all disabled and not connected. The legacy `Test` row and its audit history were removed. There is no verified agent heartbeat or runtime response.
- Demo Lab: signed read verification and credential storage remain unavailable; no approved position/order snapshot.
- Supabase Staging live migration ledger includes 202612020005, 202612020006, 202612030001 and the verified NaraRouter migration 202612030002.
- Provider test buttons returned 403 with the Emergency Stop gate message; no outbound inference was verified. Do not zero provider cost caps merely to bypass this gate. NaraRouter remains disabled and not free-eligible.
- The latest authenticated Admin view shows Emergency Stop checked, external calls disabled, request/token limits `0/0`, daily spend `$0`, paid-call authorization not authorized, and free-use authorization marked verified. No provider inference was run.
- The agent registry contains 13 planned agents, all disabled; no primary provider or verified runtime response/heartbeat is established. The supervisor remains in automatic failover, with external calls disabled.
- Latest read-only SQL snapshot reports 1,151 closed Demo rows, 826 missing exit reasons, and 325 with net P&L; the verified 325-trade scope remains 85 wins, 240 losses, win rate `26.15%`, PF `0.3641`, gross profit `123.17347167`, gross loss `338.25574521`, net `−215.08227354 USDT`, and expectancy `−0.66179161`.
- Stored timelines for executions 1406 and 1407 show entry fills and a `CLOSED` status but no exit fill; both remain `PENDING` reconciliation with `$0` recorded fees/net P&L. This is not proof of actual Binance exits or protection.
- Demo Lab requires a verified session and credential/schema checks before authenticated Binance reads. Do not bypass these gates.
- A separate new browser tab did not share the authenticated app session; acceptance used the existing authenticated tab. No second customer account was available for isolation testing.

## Code and validation since Admin access became available

- Hardened `lib/ai/provider-runtime-factory.ts`: a runtime request cannot be treated as zero-cost solely because a provider is marked free; the provider must also have a zero monthly cost cap and server free-use authorization.
- Added dynamic model discovery in `lib/ai/model-discovery.ts` and `/api/admin/ai-providers/[providerId]/models`; the provider form now has searchable model selection, refresh, manual fallback, availability warnings and zero-cost filtering.
- Added focused tests in `lib/ai/provider-runtime-factory.test.mjs`: **3/3 passed**.
- Added provider model discovery tests in `lib/ai/model-discovery.test.mjs`: **3/3 passed**.
- `npm run typecheck`: passed. Targeted ESLint for provider guard, provider status, discovery module, discovery route and Provider Settings UI: passed.
- The provider guard and discovery surfaces were initially deployed at `8cc1709ed533e3b2974176fd1696dc2b28677a7b`; subsequent NaraRouter support is included in deployed Staging releases. The latest AI spending-safety release is `07a664d91d7b867e25afdba4953259e3a37427ae`, deploy `dep-dc8n69flot8c73b9mgfg`, live.

## Safety state

- Paid AI usage: not authorized; spend cap remains `$0`.
- The deployed fail-closed guard prevents positive-cost saved providers from dispatching as zero-cost. `/api/admin/ai-providers/test` is Admin-only and unauthenticated requests return 403.
- No paid inference was made. OpenAI catalog count is 100; Gemini and Ollama counts are 0. NaraRouter's authenticated catalog has 48 key-visible aliases with positive PAYG rates; Free-plan coverage and remaining quota are not verified.
- Live provider catalog caches are read-only evidence: OpenAI 100, Gemini 0, Ollama 0.
- No Demo reconciliation write, migration, or enforcement activation was made.
- P0 fix added locally: new Demo reservations are blocked while unresolved `PROTECTION_FAILED` executions exist. Existing SL/TP data and orders are not modified.
- Migration 005 creates target tables and initially default TRUE; migration 006 transactionally changes it to FALSE and adds fail-closed enforcement helper. The pair must be applied together atomically when prerequisites pass. 006 alone is invalid if 005 absent. 005 alone must not be left live. Enforcement stays shadow/customer-disabled.
- Real-money dispatch: disabled.
- Customer enforcement: not activated; shadow mode retained.
- Existing open-position SL/TP protection and historical records: untouched.

## Independent AI deployment evidence

- GitHub branch push: `functional-staging` moved `eb8fdb24a4adf9df35f1030ede4ad9051a14ca03 -> 8cc1709ed533e3b2974176fd1696dc2b28677a7b`.
- Render service: `srv-dc3ute6q1p3s73cdssl0`, `smartexit-staging`.
- Render deploy: `dep-dc89iotg1s2s73962mi0`, status `live`, exact commit `8cc1709ed533e3b2974176fd1696dc2b28677a7b`.
- Post-deploy health: `HEALTHY`, Staging project `ghecpkpaxbrvehquhzkr`, DB latency `98 ms`, live trading disabled.
- NaraRouter authenticated catalog retrieval returned 48 key-visible aliases with positive PAYG rates. Subscription coverage and remaining Free quota are unverified; no AI inference call was made.

## P0/P1/P2 fix evidence

- P0: added fail-closed unresolved-protection admission gate in `lib/exchanges/demo-auto-dispatch.ts`; 41 focused P0/P1/P2 tests pass, including the new protection-failure assertion.
- P1: dashboard gross profit/loss now uses reconciled net P&L for the identical trade scope; test proves 96 profit / 41 loss / PF 2.34 for a synthetic 2-trade fixture. Live verified scope remains 325 trades, PF 0.3641, net −215.08227354 USDT.
- P1: exact-fill reconciliation remains conservative; missing fill, commission, funding or P&L evidence is not overwritten. Incremental cache logic already uses exchange IDs and idempotent upserts.
- P2: Gemini listing now tries the safe alternate official API version after HTTP 400, and 429 remains a cooldown/manual-fallback condition; provider tests pass 7/7.
- P0/P1/P2 fixes are deployed as commit `21dee29327adaa9f6ba04a4c7f5ecd06a2bddbdd` and verified on Staging.

## Latest release evidence

- P0/P1/P2 commit `21dee29327adaa9f6ba04a4c7f5ecd06a2bddbdd`, Render deploy `dep-dc8j77q9lscs738ea23g`, live.
- P1/P3/P4 commit `e0af31325c7d303d82d48514899800ad6c00a41a`, Render deploy `dep-dc8jtrgm7kps73dk48i0`, live.
- Reconstruction follow-up commit `ab473497252e98152e9094c964074e343a5ea65f`, Render deploy `dep-dc8k7qei0phs73cv6c4g`, live.
- Live reconstruction releases: public API/archive fallback and missing-evidence batching; latest live commit `54c307a66b6e272627fe7bb1bceeef143923ea34`, deploy `dep-dc8l3s6q1p3s738esdcg`, live.
- Verified reconstruction coverage: at least 625 snapshots with BTC regime/ATR/market structure, using public Binance archive/API evidence; no unverified market evidence was persisted.
- Live migration ledger contains `202612020005`, `202612020006`, and `202612030001`.
- Live agent registry: exactly 13 disabled planned agents and zero legacy `Test` agents.
- Live quality settings: enabled=true, shadow_mode=true, customer_enforcement=false, quality_approved default=false.
- AI spending-safety release: commit `07a664d91d7b867e25afdba4953259e3a37427ae`, Render deploy `dep-dc8n69flot8c73b9mgfg`, status `Deploy succeeded|Live` on service `srv-dc3ute6q1p3s73cdssl0`.
- AI runtime, diagnostics & 13-agent scheduler release: commit `011e6a982bf22c994f2cbe7c1e107fd20f533256`, Render deploy `dep-dc8o63c9v7es739pl27g`, live on `srv-dc3ute6q1p3s73cdssl0`. Authenticated Admin live testing completed: OpenAI `gpt-4.1-mini` (`HTTP 429`: no credits remaining), NaraRouter across 14 models in all 11 families (`HTTP 403`: plan does not include model; `auto/bynara` `HTTP 404`), Gemini (`HTTP 400`: `74.220.52.132` location unsupported on `gemini-3.5-flash-lite` / `gemini-3.5-flash`, `HTTP 404` deprecated on `gemini-2.5-flash*`). Fail-closed safety restored (`Emergency Stop` checked, external calls off, limits `100 req / 20000 tok / $1.00/day`, `0/13` active, `$0.200000` local reserved estimate, `$0.00` verified upstream spend).
