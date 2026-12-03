# SMARTEXIT Pending Tasks

Last checked: 2026-12-03
Worktree: `C:\Users\91797\Ethcryptohub-signal-quality`
Branch: `codex/signal-quality-supervisor`
Baseline commit: `eb8fdb24a4adf9df35f1030ede4ad9051a14ca03`
Latest live commit: `b58d0768bed878f772d97e382e11a5ea3c8ca045`
Latest live Render deploy: `dep-dc8mf2eq1p3s738iivig`

Existing modified and untracked work is preserved. NaraRouter code commit `0d6e12f576e23b5120923002241bb9ebbb6a3402` and checkpoint commit `b58d0768bed878f772d97e382e11a5ea3c8ca045` are deployed to the explicitly authorized Render service. Migration `202612030002` is applied to the specified Supabase Staging project. The owner saved the NaraRouter credential through encrypted Admin settings; the authenticated catalog returned 48 models, all priced PAID. The provider is disabled, free eligibility is false, spend cap is $0, and no inference was run. Trading and reconciliation changes remain uncommitted and untouched.

| # | Task | Status | Evidence / blocker |
|---|---|---|---|
| 1 | AI safety guard | **PASS — deployed fail-closed guard live** | Commit `8cc1709ed533e3b2974176fd1696dc2b28677a7b` is live on Render. Deployed runtime rejects positive-cost providers for zero-cost dispatch; paid calls remain unauthorized and spend `$0`. `/api/admin/ai-providers/test` and catalog route return 403 without Admin auth. |
| 2 | Automatic model discovery | **PASS — authenticated NaraRouter catalog fetched** | Authenticated NaraRouter `/v1/models` returned 48 account-visible models; dropdown classified all 48 as PAID and disabled them under the zero-cost policy. No free model ID found. OpenAI: 100 models; Gemini: 0, location HTTP 400; Ollama: 0/manual (`NETWORK`). |
| 3 | Actual AI connectivity | **PARTIAL — catalog auth passes; no eligible free inference** | NaraRouter authentication/model listing succeeded (48 models); all are PAID, remaining account quota/free entitlement is not evidenced, and no inference was attempted. NaraRouter is disabled, free eligibility false, cap `$0`. Gemini remains blocked by location HTTP 400 and prior 429 cooldown; Ollama is `NETWORK` unavailable. No active AI provider or agents. Spend: `$0.00`. |
| 4 | Binance reconciliation | **BLOCKED — P1 dashboard fix complete locally** | Live DB: 1,098 Demo executions, 920 closed, 595 missing exit reason, 2 protection failures. 2,203 fills (1,009 unmatched), 2,099 commission rows (2,098 unmatched), 300 funding rows (165 unmatched), 1,012 P&L rows (1,012 unmatched). 1406 GLMUSDT and 1407 BTCDOMUSDT are CLOSED, exit reason/fill/commission/net P&L NULL; 1406/1407 have SL/TP/trailing client IDs but no trailing order ID or verified exchange exit. 1405 BULLAUSDT and 1475 HANAUSDT are PROTECTION_FAILED. Signed Demo read authorization remains unavailable. Dashboard PF now uses reconciled net P&L only; 28 trade tests plus 41 combined P0/P1/P2 tests pass. |
| 5 | Signal accuracy | **PARTIAL — archive reconstruction live, walk-forward blocked** | Public Binance archive reconstruction was deployed and live-run. 625 snapshots are verified with BTC regime/ATR/market structure at the latest SQL check. Binance public API/archive fallback success is demonstrated for reconstruction. No chronological walk-forward was run: server DB credentials and complete timestamp-aligned closed exits are still incomplete. Existing reconciled 325-trade scope: 85 wins, 240 losses, 26.15% win rate, PF 0.3641, net −215.08227354 USDT. Prior 75-trade OOS remains separate and unchanged. |
| 6 | Staging deployment | **PASS — owner-authorized NaraRouter release live** | Verified service `srv-dc3ute6q1p3s73cdssl0`, `smartexit-staging`, branch `functional-staging`; Admin runtime reports `STAGING` and Supabase project `ghecpkpaxbrvehquhzkr`. Render environment metadata says `Production`, but the owner explicitly authorized this service if the runtime identity and safety checks matched. Real-money LIVE remained locked (HTTP 403) and Emergency Stop was checked. Deployed commit `b58d0768bed878f772d97e382e11a5ea3c8ca045` (includes NaraRouter commit `0d6e12f576e23b5120923002241bb9ebbb6a3402`), deploy `dep-dc8mf2eq1p3s738iivig`, status `live`; HTTPS root returned 200. Staging migration `202612030002` is applied and verified. |

## Gemini root-cause diagnostic — 2026-12-03

| Check | Result |
|---|---|
| Live Singapore Staging discovery | **BLOCKED**. Authenticated Admin Refresh Models reproduced `HTTP_400: User location is not supported for the API use.`. The live Gemini catalog remains 0 models. |
| API key | Saved encrypted key is present; key value was never displayed or copied. It was not used for inference and no inference response was fabricated. |
| Model configuration | No valid Gemini model was selected. Saved invalid model remains `gemini-4-carbon` or blank depending on provider state; no silent model switch was made. |
| IPv4 connectivity | Local IPv4 DNS resolved `generativelanguage.googleapis.com` to Google IPv4 addresses and `curl -4` reached HTTPS with HTTP 403 because no key was supplied. This is network connectivity evidence only, not Render outbound-IP evidence. |
| IPv6 connectivity | Google AAAA records resolve; local IPv6 test could not resolve the host in curl and was inconclusive. |
| Render outbound IP/geolocation | **UNVERIFIED**. No Render shell/API credential is available in the shared browser or terminal session, so the existing service's outbound IP and geolocation cannot be proven. |
| Gemini regional eligibility | Official Gemini availability documentation lists Singapore and the United States; the 400 may reflect outbound-IP/project configuration rather than Singapore being categorically absent. Google states regional restrictions can be based on the API request environment. |
| Gemini project configuration | **UNVERIFIED**. Project tier, verification, Generative Language API enablement and billing/free-tier state cannot be established without authenticated Google AI Studio/Cloud project access. |
| Free inference | **NOT VERIFIED**. Positive Gemini cost cap remains `$30/month`; owner-verified free entitlement remains unconfirmed. Provider is disabled and no inference call was made. |
| Oregon diagnostic service | **NOT CREATED**. No authenticated Render API/session or approved zero-cost service plan is available. Creating a second service would not itself prove compliance or project entitlement. |
| Cost | `$0.00` |

## NaraRouter provider — deployed release and zero-cost verification — 2026-12-03

- Added the first-class `NARAROUTER` provider in local provider validation, fixed-origin security allowlist, encrypted-key Admin form, model discovery, runtime provider factory, gateway and OpenAI-compatible chat-completions transport.
- Base URL is fixed by the UI default to `https://router.bynara.id/v1`; server allowlist only accepts HTTPS origin `https://router.bynara.id`, rejecting other hosts/ports/protocols.
- `/v1/models` catalog maps official IDs, display names, context window and IDR price metadata. Positive listed prices are `PAID`; missing/ambiguous prices are `UNKNOWN`; only explicitly zero input and output prices are `FREE`. Paid and unknown models remain non-executable under zero-cost settings.
- Public unauthenticated catalog check returned HTTP 200 with 48 models; all 48 listed models had positive per-token rates. This is not the owner's authenticated entitlement list.
- NaraRouter public plan page advertises a Free plan (7M tokens/day, 15 RPM), but this does not prove the owner's tier, remaining quota, included model IDs or a zero-cost inference entitlement. Public `/api/plans` had no free-model IDs. Exact owner free model IDs: **none verified**.
- Follow-up official public-site check confirms the Free plan is advertised at 7M tokens/day and 15 RPM; public `/api/plans` reports `models: []` for that plan. No authenticated account balance/quota endpoint or account-tier evidence was exposed in the verified catalog response. Therefore the advertised plan cap is not treated as this account's remaining quota, and no free inference is authorized.
- Commit `0d6e12f576e23b5120923002241bb9ebbb6a3402` (`feat(smartexit): add NaraRouter AI provider`) is included in deployed Staging commit `b58d0768bed878f772d97e382e11a5ea3c8ca045`, Render deploy `dep-dc8mf2eq1p3s738iivig` (live).
- Migration `202612030002_nararouter_provider.sql` was applied transactionally to the verified Staging project after checking its prerequisite, existing constraint, RLS and exact migration ledger. Post-migration readback: one exact ledger row, validated provider constraint includes `NARAROUTER`, RLS enabled and forced, zero NaraRouter config rows.
- The owner saved the key through the authenticated encrypted Admin flow; the key was not copied into chat or returned by the UI. Authenticated model discovery succeeded: **48 account-visible models**. All 48 catalog options are `PAID`, none is `FREE`, and every option is disabled by the zero-cost policy. The previously typed `auto` selection was unavailable and has been cleared.
- To preserve the zero-paid rule, the provider was saved with `enabled=false`, owner-verified free eligibility false, no selected model, and monthly cap `$0`. Global Emergency Stop remains active. Test Connection was blocked by that stop; no inference was made. Remaining account quota is **unverified**. No free model IDs are available in the authenticated catalog, so no zero-cost inference or agent activation is allowed.
- The authenticated Admin Edit Provider form remains open with the encrypted key preserved server-side, searchable catalog dropdown and Refresh Models visible. The NaraRouter Test Connection action remains disabled while the provider is off and Emergency Stop is active.
- Existing queueing, per-provider/durable rate limits, cooldown, token budgets and Supervisor scheduling are reused. Agents remain disabled until a real zero-cost response validates the account/model.
- Local targeted tests: 30 provider, transport, security and migration tests pass; TypeScript, targeted ESLint and migration validation pass. Actual authenticated catalog count is 48, all PAID. Inference and agent responses remain **BLOCKED** because no zero-cost model or account quota was verified.

## Migration ledger evidence

Authenticated SQL verified migrations `202612020005`, `202612020006`, and `202612030001` are applied. `quality_approved` default is false, signal-quality RLS is enabled, and shadow mode/customer enforcement remain disabled.

Local `npm run validate:migrations` passed: all expected migration files and read-only verification files are present, ordered, and free of duplicate versions. Its database status is `UNKNOWN`; the remote ledger query above is the Staging database evidence.

## Authenticated Admin observations

- Admin and Supabase SQL sessions are authenticated and accessible.
- OpenAI live catalog: 100 models. Gemini live catalog: 0 with HTTP 400/manual fallback. Ollama live catalog: 0 with network/manual fallback. NaraRouter authenticated catalog: 48 models, all positively priced; zero `FREE` models.
- OpenAI Test Connection: HTTP 403 paid-call gate. Gemini: 0/4 success; saved `RATE_LIMIT_429`. Ollama: quota exhausted/network.
- Agent registry: exactly 13 planned rows; all disabled and not connected. The legacy `Test` row and its audit history were removed. There is no verified agent heartbeat or runtime response.
- Demo Lab: signed read verification and credential storage remain unavailable; no approved position/order snapshot.
- Supabase Staging live migration ledger includes 202612020005, 202612020006, 202612030001 and the verified NaraRouter migration 202612030002.
- Provider test buttons returned 403 with the Emergency Stop gate message; no outbound inference was verified. Do not zero provider cost caps merely to bypass this gate. NaraRouter remains disabled and not free-eligible.
- Global AI controls currently show request/token limits `2500/25000`, spend `$0`, external calls enabled, free-use authorization verified, and paid calls unauthorized. “FREE VERIFIED” is configured for OpenAI and Gemini, but provider quota/remaining free usage is not evidenced.
- The registered “Test” agent is disabled (`enabled=false`); the Admin UI says `Runtime: Not connected`. The supervisor is in `AUTOMATIC_FAILOVER` with no primary provider and external calls enabled.
- Live SQL reconciled-scope totals are net P&L `−215.08227354 USDT`, 325 verified closed trades, 85 wins, 240 losses, win rate `26.15%`, PF `0.3641`, gross profit `123.17347167`, gross loss `338.25574521`, and expectancy `−0.66179161`. Live DB also reports 595 closed records missing exit reason.
- Stored timelines for executions 1406 and 1407 show entry fills and a `CLOSED` status but no exit fill; both remain `PENDING` reconciliation with `$0` recorded fees/net P&L. This is not proof of actual Binance exits or protection.
- Demo Lab requires a verified session and credential/schema checks before authenticated Binance reads. Do not bypass these gates.
- A separate new browser tab did not share the authenticated app session; acceptance used the existing authenticated tab. No second customer account was available for isolation testing.

## Code and validation since Admin access became available

- Hardened `lib/ai/provider-runtime-factory.ts`: a runtime request cannot be treated as zero-cost solely because a provider is marked free; the provider must also have a zero monthly cost cap and server free-use authorization.
- Added dynamic model discovery in `lib/ai/model-discovery.ts` and `/api/admin/ai-providers/[providerId]/models`; the provider form now has searchable model selection, refresh, manual fallback, availability warnings and zero-cost filtering.
- Added focused tests in `lib/ai/provider-runtime-factory.test.mjs`: **3/3 passed**.
- Added provider model discovery tests in `lib/ai/model-discovery.test.mjs`: **3/3 passed**.
- `npm run typecheck`: passed. Targeted ESLint for provider guard, provider status, discovery module, discovery route and Provider Settings UI: passed.
- The provider guard and discovery surfaces were initially deployed at `8cc1709ed533e3b2974176fd1696dc2b28677a7b`; the latest checked Staging release is `54c307a66b6e272627fe7bb1bceeef143923ea34`. NaraRouter support is local and pending release.

## Safety state

- Paid AI usage: not authorized; spend cap remains `$0`.
- The deployed fail-closed guard prevents positive-cost saved providers from dispatching as zero-cost. `/api/admin/ai-providers/test` is Admin-only and unauthenticated requests return 403.
- No paid inference was made. OpenAI catalog count is 100; Gemini and Ollama counts are 0. NaraRouter public catalog count is 48, with no free model/quota entitlement verified for the owner.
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
- NaraRouter authenticated catalog retrieval returned 48 models, all PAID. No AI inference call was made; remaining quota is unverified.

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
