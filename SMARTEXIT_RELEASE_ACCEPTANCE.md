# SmartExit Staging Release Acceptance

## Release

- Branch: `cloudflare-staging`
- Commit: `f25654cdd9e77205ea88ba4886836e4023996631`
- Customer URL: `https://smartexit-cloudflare-staging.ethcryptohub2.workers.dev`
- Worker version: `febb79b9-11d5-4945-8a81-9ddc0cf538fb`

## Evidence

- `/_version`: HTTP 200, exact deployed commit, ready false, automation false.
- `/api/environment`: HTTP 200, Staging, live trading disabled.
- `/api/health`: HTTP 503, Neon and AI checks pass, Mongo network failure and Supabase 402 remain.
- `/login`: HTTP 200.
- `/api/auth/me`: HTTP 200 with no authenticated data.
- `/api/csrf`: HTTP 200.
- `/api/scanner`: HTTP 401 unauthenticated.
- `/api/admin/square/preview`: HTTP 401 unauthenticated.
- `/api/admin/notifications`: HTTP 401 unauthenticated.

Production readiness: NOT READY.

## Fresh Recheck — 2026-12-14 14:40Z

- Source/remote: `cloudflare-staging` and `origin/cloudflare-staging` at `f29c27c3b6ae56dd86847b5f5ba705d8f384164e`.
- Live `/_version`: HTTP 200, exact SHA `f29c27c3b6ae56dd86847b5f5ba705d8f384164e`, `ready=false`, `automation=false`.
- Live Worker version: `21b9fe8b-7849-47a2-9e5e-ed224b71e593`.
- `/api/environment`: HTTP 200, Staging, provider-managed, Live Trading disabled.
- `/api/health`: HTTP 503; Neon database/auth/customer healthy, Mongo `network`, Supabase 402, AI Hub 200, eligible 521.
- `/api/support`, `/api/admin/support`, `/api/admin/support/reply`: HTTP 503 `STAGING_SERVICE_UNAVAILABLE` at 14:41Z.
- Auth, scanner, reconciliation, Social Automation and build evidence remains local/mock or fixture-based except for explicitly marked public endpoint checks.
- No deployment change is warranted because source and live application SHA match; no code fix passed the release gate.

Release gate: **BLOCKED**, not Production Ready.

## Emergency Login Recovery — 2026-12-14 15:12Z

- Local/remote HEAD and live source SHA: `f25654cdd9e77205ea88ba4886836e4023996631`.
- Cloudflare Worker version: `febb79b9-11d5-4945-8a81-9ddc0cf538fb`.
- `/api/environment`: HTTP 200 Staging; Live Trading disabled.
- `/api/health`: HTTP 503; Neon database/auth/customer true, Mongo `network`, Supabase 402, AI Hub 200.
- `/api/auth/me`: HTTP 200 `data=null` without an authorized session.
- `/api/subscription?mode=read-only`: HTTP 401 unauthenticated.
- `/api/subscription/history`: HTTP 401 unauthenticated.
- `/api/admin/users`: HTTP 401 unauthenticated, proving route allowlist recovery.
- `/api/admin/subscriptions`: HTTP 401 unauthenticated, proving route allowlist recovery.
- Read-only Neon counts: 15 users, 15 active, 10 verified, 2 admins, 15 subscriptions, 4 plans, 2 license codes.
- Live authenticated login/membership/admin/two-user acceptance remains BLOCKED by unavailable authorized sessions.

## Scanner and Square Audit — 2026-12-14

- Live SHA: `d891ea9e55f5e866c9e76d26a01e7d40412d3a2b`.
- Live health: HTTP 503, `ready=false`, Neon DB/auth/customer true, Mongo network false, Supabase 402, AI Hub 200.
- Binance exchangeInfo: 520 live eligible USDT perpetuals (not the previous 521 claim).
- Binance BTCUSDT 210x15m: HTTP 200, latest close `2026-12-14T15:29:59.999Z`.
- Bybit BTCUSDT 210x15m: HTTP 200, retCode 0, latest open `2026-12-14T15:15:00Z`.
- Scanner 37/37 pass, market failover 21/21 pass, Social/Square 48/48 pass, Worker/Square safeguards 21/21 pass.
- Three live cycles: BLOCKED by authenticated scanner route and unavailable live ready state.
- Live preview/queue/history: UNVERIFIED, unauthenticated probes returned 401.
- `post_id` is the actual external post identifier and is persisted in history/queue/health/export.
- P&L is not applicable to signal-only Square posts; realized P&L is available only from verified execution/reconciliation evidence.
- No deployment was needed; no public posting, order or scheduling was enabled.
