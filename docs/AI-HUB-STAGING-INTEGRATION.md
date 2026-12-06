# AI Hub integration status — functional-staging

## Scope and rollback

- Target branch: `functional-staging`.
- Local rollback ref: `backup/functional-staging-ai-hub-20261206` at `f564d46ea59ba1b7ee194112945af4ef5b4cc794`.
- Production, hosted configuration, provider records, user data, and exchange execution were not modified.
- Existing local configuration backups were left untouched.

## Existing implementation retained

- The scanner and deterministic signal-quality gate already run server-side. The gate scores trend, EMA, SuperTrend, RSI, MACD, ADX, VWAP, structure, volume/liquidity, ATR/volatility, BTC regime, net risk/reward, and signal freshness.
- An unavailable BTC regime is no longer treated as NEUTRAL in Standard or High-Risk scanner paths or historical High-Risk qualification; absent evidence fails closed.
- Existing scanner coverage evidence records 522/522 eligible USDT perpetuals across 15 batches on 2026-11-24. This is historical coverage, not a live Staging verification for this change.
- Provider API keys are encrypted in server-side configuration. Runtime dispatch is guarded by environment and database controls, durable budgets, provider limits, and failover; paid calls require explicit authorization and a positive approved spend limit.
- Multiple Gemini provider rows are supported independently. Do not merge or replace the primary/secondary keys. Their actual Staging account ownership and configured budgets still require an authenticated Admin review.
- Admin Signal Quality reporting is protected by `requireAdmin`; it now reports APPROVE/REJECT/WAIT, Shadow Mode retention, rejection/risk reasons, explicit AI-advisory verdicts when present, and provider usage/latency/estimated versus reported costs.
- Missing required indicator/structure evidence and stale snapshots now produce WAIT and cannot be admitted, even in Shadow Mode. Complete but low-quality evidence remains advisory in Shadow Mode and does not change order behavior.

## AI Hub Supervisor gateway

- The local Hub contract was read from `C:\Users\91797\SmartExit-AI-Hub`: `POST /api/v1/signals/supervisor`, application scope `signal-quality-supervisor` + `agents.run`, batches up to 50, exactly one APPROVE/REJECT/WAIT decision per signal, `shadow_mode: true`, and a 15-minute evidence-age limit.
- `lib/ai-hub-signal-supervisor.ts` is a server-only adapter called from Standard and High-Risk scanner persistence. Each scanner batches qualifying candidates before database writes. It has a fixed HTTPS Hub origin, rejects redirects and unexpected response shapes, keeps the API key in a server environment variable, and never lets an AI decision change deterministic approval or exchange execution.
- Only fresh, technically complete candidates that pass the existing strict quality evaluator are sent. Technical pre-filter failures, unavailable BTC regime data, stale evidence, missing configuration, and request/response failures remain WAIT and fail closed. Requests are bounded to 50 signals.
- Calls require `VERCEL_ENV=preview` or explicit Staging mode, `SMARTEXIT_AI_HUB_SIGNAL_SUPERVISOR_ENABLED=true`, `SMARTEXIT_AI_HUB_PAID_CALLS_AUTHORIZED=true`, and a positive `SMARTEXIT_AI_HUB_DAILY_SPEND_LIMIT_USD`. All flags default off/unset. No paid call is enabled until owner-approved, per-provider Gemini budgets are configured in the Hub and approved for Staging.
- `AI_GATEWAY_URL` and `AI_GATEWAY_API_KEY` are server-only. Configure the key only in the verified Staging/Preview server environment after owner-authorized key creation; never use `NEXT_PUBLIC_*`.
- The Admin view reports saved Hub decisions, returned provider/model, and measured request latency. The Supervisor API does not return token usage or cost, so Hub spend must be read from Hub Admin and must not be estimated from these decisions.

## Changes awaiting Staging migration

Apply `20261206160000_signal_quality_verdicts.sql` only to the independently verified Staging database after backup/PITR, target, and migration-ledger checks. The migration is additive and preserves existing decision rows. Its paired verification query is under `supabase/verification/`.

The local Supabase URL identifies Staging, but no database credentials are available in this workspace. No hosted migration or database operation was run.

## Read-only AI Hub audit

- The existing `SmartExit future integration` application is active with daily and monthly budgets set to `$0`.
- Its active `SmartExit Gateway Preview` key has no allowed-agent scope and only `chat`, `models.read`, and `usage.read`; it cannot call the Supervisor endpoint. It was left unchanged.
- Owner authorization is now in place for one application key restricted to `signal-quality-supervisor` / `agents.run`, 5 RPM, expiring in 30 days. Key creation and server-side installation remain pending authenticated access to the Hub and Render Staging dashboards.
- The `signal-quality-supervisor` agent exists but is disabled. It has a configured Gemini model name and a 100-request daily limit, but the Hub reports paid use disabled and no models discovered. It remains disabled until its model is verified and the authorized Staging configuration can be applied.
- Gemini Primary and Secondary are separate enabled provider records; OpenAI, OpenRouter, and Grok are disabled. The Hub reports `$0.000000` recent recorded cost. No provider, key, budget, or agent settings were changed.

## Genuine blockers

- Render and Supabase dashboards currently require owner sign-in; the supplied Staging dashboards were opened in the shared browser. No one-time key was created because the verified server-side destination is not yet available. Paid usage remains disabled.
- SmartExit Staging deployment metadata and server credentials are missing from this workspace, so there is no verified Preview/Render secret store in which to safely store a one-time generated key. The readiness check confirms no database connection was attempted and Staging review is not ready.
- No SmartExit Staging database credentials/Admin session or Binance Demo read authorization are available. The pending migration, current live scanner universe/decisions, and actual Demo TP/SL/trailing/protection lifecycle remain unverified. No exchange request or order was made.
- The checked-in signal-quality backtest artifact records prior out-of-sample and walk-forward results, but it was not regenerated after the stricter evidence policy because access to the underlying Staging evidence store is unavailable. Do not treat old results as validation of this change.
- Production remains untouched; no deployment, live trading, paid AI usage, or fresh trading-cycle activation was performed.
