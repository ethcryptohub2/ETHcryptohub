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
