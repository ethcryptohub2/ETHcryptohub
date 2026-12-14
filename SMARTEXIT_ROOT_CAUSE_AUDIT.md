# SmartExit Root Cause Audit

## 2026-12-14

- Revision mismatch: the live Worker previously reported `4bf7bcd...` because `/cf:build` was run before commit `73f545c2`. Rebuilt after the commit, generated `cloudflare/revision.js` from HEAD, and redeployed. Live `/_version` now returns `73f545c29fd7064ca64087d0a5449bc1cd9178e4`.
- Square Demo-host bypass: removed direct `demo-fapi.binance.com` chart fallback that could bypass the shared Binance circuit. The chart path now falls back only to Bybit and preserves provider identity.
- Stale/future candles: added timestamp, close-time, gap and invalid-cache rejection to scanner/cache paths.
- Mongo: live health reports sanitized category `network`; DNS/TLS/runtime/Atlas access cannot be distinguished without owner-controlled Atlas and runtime diagnostics.
- Supabase Auth: live health reports HTTP 402. It is not the Neon customer auth gate in the verified current runtime.
- Authenticated acceptance: BLOCKED by unavailable authorized Customer/Admin sessions.

## 2026-12-14 — Admin CSRF remediation

- Root cause: `adaptive-protection/settings` and `worker-health` Admin POST handlers authenticated the caller but did not validate the existing CSRF double-submit guard.
- Patch: Adaptive Protection validates `guardedPost(request)` after `requireAdmin()`. Worker health requires `guardedPost(request)` only for the Admin-session path; valid worker-secret heartbeat auth remains supported.
- Regression: 34/34 auth/CSRF/session tests passed.

## 2026-12-14 — Fresh live blocker audit

- Deployment mismatch: none. Live `/_version` at `2026-12-14T14:40:13Z` and local/remote HEAD both equal `f29c27c3b6ae56dd86847b5f5ba705d8f384164e`.
- Mongo root cause: unresolved. Live health exposes only the sanitized category `network`; it does not identify which of Atlas Network Access, DNS, TLS, Cloudflare egress, or driver/runtime compatibility failed. No credential or network restriction change was made.
- Supabase root cause: upstream owner-gated HTTP 402. Current customer/auth source paths use Neon; live Neon database/auth/customer checks are true. Supabase remains residual health state rather than a proven Neon auth dependency.
- Inbox/support outage: confirmed via live `/api/support`, `/api/admin/support`, and `/api/admin/support/reply` probes all returning HTTP 503 `STAGING_SERVICE_UNAVAILABLE` because overall Staging readiness is false.
- Recurring scanner: disabled by `DISABLE_BACKGROUND_SCANNER=true`; no live cycle or live recurring schedule can be claimed.
- AI failover: shared AI Hub UI/health is reachable, but Gemini/OpenRouter/xAI statuses are unavailable/rejected and real inference success is not observed. Mock/provider tests do not prove live automatic failover.
- Customer/auth E2E: blocked by unavailable authorized Staging accounts/sessions. Unauthenticated behavior and local 34/34 regression evidence do not prove two-user isolation or live subscription acceptance.
- Financial: local fixtures pass, including 123/123 trade-performance checks with one opt-in PostgreSQL integration skipped. Live exchange-backed reconciliation is blocked from separate approval and no order or write was made.

## 2026-12-14 — Emergency login and membership recovery

- Root cause 1: `/api/admin/users` and `/api/admin/subscriptions` were absent from the Cloudflare Staging route allowlist. Live probes therefore returned generic 503 instead of reaching the authenticated Admin handlers.
- Fix 1: added both exact GET route pairs and dashboard-read capability gating. Live unauthenticated probes now return 401, proving route forwarding.
- Root cause 2: subscription entitlement GET reconciled status and could write stored status even when the UI used ordinary membership refresh.
- Fix 2: the GET route now always calls entitlement resolution with `reconcile:false`; activation and other mutations remain separately authorized and CSRF-protected.
- Data finding: 15 users, 15 subscriptions, 10 verified users, 2 admins, 2 active premiums, 3 active trials, and 10 trial-expired records. 10 stored statuses are stale versus date-derived statuses.
- Integrity: no orphan subscriptions, missing subscription links, or invalid plan links were found.
- Legacy blocker: 5 users are unverified; no credential, password hash or verification state was changed.
- Live login/E2E blocker: no authorized Customer A, Customer B or Admin session was available.

## 2026-12-14 — Scanner and Square audit

- Scanner 521 discrepancy: live Binance exchangeInfo returned 520 trading USDT perpetual contracts at `15:20Z`; the historical 521 value is not current live evidence.
- Binance freshness: BTCUSDT 15m latest close was `2026-12-14T15:29:59.999Z` and returned HTTP 200.
- Bybit fallback: BTCUSDT 15m latest open was `2026-12-14T15:15:00Z`, retCode 0 and 210 candles; not a bypass of the Binance circuit.
- Live three-cycle blocker: `/api/scanner` and `/api/signals/dashboard` return 401 without authorized sessions; `/api/health` is 503 and `ready=false`.
- Scanner local evidence: 37/37 scanner tests and 21/21 market-data/failover tests pass.
- Square local evidence: 48/48 Social/Square tests and 21/21 Worker/Square safeguards pass.
- PID root cause: the field is not PID but external `post_id`; successful/ambiguous publishing paths persist it in `square_post_history`, queue/history/health/export.
- P&L root cause: signal-only posts have no verified execution/fill; the templates and safety copy correctly state that realized P&L is not claimed.
- No scanner or Square code defect was reproduced that safely justified a patch or redeployment.

## 2026-12-14 — Supabase and readiness migration

- Supabase root: the `ghecpkpaxbrvehquhzkr` value was a legacy public project/display identifier and a live health probe. Repository consumers of Supabase Auth helpers are tests/configuration only; active login and sessions use Neon.
- Fix: removed Supabase network probing from Cloudflare health and core readiness. `/api/environment` now reports `authProvider=neon-custom-auth` and `authProjectRef=null` for the Neon relational database.
- Readiness root: Cloudflare previously hardcoded `ready=false` regardless of Neon checks. It now computes core readiness from database/auth/customer checks while retaining Mongo/AI/Supabase status separately.
- Mongo root: DNS/SRV resolves and all three Atlas shard hosts accept port 27017 locally, but live Cloudflare reports `network=false`; exact Cloudflare TLS/runtime/egress/Atlas authentication remains unverified without credentials.
- Neon migration: no data migration was required; 116 public tables and complete user/subscription integrity are already present. No legacy Supabase data, RLS, storage or realtime objects were modified.
- Live result: `/api/health` 200 `ready=true`, `/api/environment` Staging/Neon, `_version=0dcdb41d052a55da07e5454a253d05507b9eceb5`, Worker c9bf8305.
