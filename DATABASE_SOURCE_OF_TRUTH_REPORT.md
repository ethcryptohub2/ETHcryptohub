# Database source of truth

Checked: 2026-12-15 13:52 UTC. No records were copied between Neon and Supabase. Users 6 and 13 were not updated. Production project `kafsdnzzjawikoavkhvm` was not queried.

## Verdict

The Cloudflare Staging Worker uses Neon only.

| Runtime | Database | Evidence |
|---|---|---|
| `smartexit-cloudflare-staging` | Neon `dawn-frog-59617939` / branch `br-odd-bread-bi04vdnn` / database `smartexit_clean_staging` / endpoint `ep-twilight-rain-biwkxoyf` | `cloudflare/health.js` rejects any other host, database name, or role. Live `/api/health` at 13:34 UTC returned `database=true`, `authDatabase=true`, `scannerDatabase=ok`, `squareDatabase=ok`. Those probes succeed only when `DATABASE_URL` is `smartexit_cf_stage_reader` and `AUTH_DATABASE_URL` is `smartexit_cf_customer_staging` on that endpoint. |
| Separate Supabase project `ghecpkpaxbrvehquhzkr` (`SmartExit-Staging`, `ap-southeast-2`) | Legacy Staging Postgres, still reachable | Not referenced by the Worker health pin. Still has its own scanner writes and Square history. |

`lib/db.ts` sends Cloudflare Worker `query()` to `DATABASE_URL` and `authQuery()` to `AUTH_DATABASE_URL`. Scanner state, snapshots, signals, subscriptions, and the Square worker all use `authQuery()`. Both URLs are present as Worker secrets. Their values were not printed. The health pin requires both to be the same Neon database.

## Ownership matrix

| Data | Authoritative for the Worker | Other copy |
|---|---|---|
| Customer subscriptions | Neon. Users 6 and 13 are `PREMIUM_ACTIVE`, Monthly, expiry `2027-01-14T12:52:03Z`. | Supabase still shows both as `FREE_TRIAL`, `plan_id=1`, updated `2026-11-27`. |
| Scanner snapshots and `scanner_v2_state` | Neon. Cycle `V2-1797342618010`, state `PARTIAL`, universe 579, cursor 141, updated `2026-12-15T13:50:42Z`. Connected roles are `smartexit_cf_stage_reader` and `smartexit_cf_customer_staging`. | Supabase has a different live cycle `V2-1797342464662`, `COMPLETED`, universe 519, 519 successful, 0 new signals, updated `2026-12-15T13:49:02Z`. |
| `market_signals` | Neon: 10,969 rows, latest `2026-12-08T15:41:03Z`. | Supabase: 11,018 rows, latest `2026-12-15T07:03:16Z`. |
| Square queue | Neon: 1,288 `STALE`, 2 `CANCELLED`. Mode `MANUAL_APPROVAL`. | Supabase: 254 `PUBLISHED`, 12 `CANCELLED`. |
| Square post history | Neon: 0 rows. | Supabase: 254 rows, latest `2026-12-15T07:49:43Z`. This history stays here. |
| Square credentials | Neon has 1 credential row. Secret material was not read. | Supabase has 1 credential row. Secret material was not read. |

## Why the counts disagree

These are two databases with two writers, not a replica lag.

- The Worker cron writes Neon. Its universe is 579 symbols and it rotates about six symbols per cycle.
- Something else is still writing Supabase. At 13:49 UTC it completed a 519-symbol cycle. Active Supabase sessions are `postgres` through Supavisor from an operator-network IPv6 client. They are not the Worker roles seen on Neon.
- Local `C:\Users\91797\Ethcryptohub\.env.local` points `DATABASE_URL` at the Neon endpoint and still has `SUPABASE_DB_HOST=aws-0-ap-southeast-2.pooler.supabase.com`. Older scripts that use the Supabase host can reach the legacy database. No local `node` scanner process was running at 13:51 UTC, so the Supabase writer was not identified as a currently running process.
- Square divergence follows the same split. Published posts exist only in Supabase. Neon kept a stale queue and never recorded those posts.

## Safety change made

Supabase `square_settings.id=1` was `AUTOMATIC_PUBLIC_POSTING` while that database still had a live scanner. At `2026-12-15T13:52:32Z` it was set to `MANUAL_APPROVAL`. No queue row, history row, or subscription row was deleted or copied. Neon was already `MANUAL_APPROVAL`.

## Do not do this

- Do not copy Supabase Square history or signals into Neon.
- Do not copy Neon premium rows for users 6 and 13 back onto Supabase.
- Do not point the Worker at Supabase.
- Do not treat a 519-symbol Supabase cycle as Cloudflare acceptance.
- Migration `supabase/migrations/202612150004_subscription_write_grants_staging.sql` is committed and not applied. It may be tested only on an isolated branch of the Neon Staging project.

## Rollback

The only write in this check was the Supabase publishing mode. Restoring the previous value would re-enable automatic public posting and should not be done. No other database change was made.
