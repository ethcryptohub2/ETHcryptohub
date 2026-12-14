# SmartExit Database Recovery

## Neon

- Project: `dawn-frog-59617939`
- Branch: `br-odd-bread-bi04vdnn`
- Database: `smartexit_clean_staging`
- Endpoint region: `aws-ap-southeast-1`
- Status: PASS for database/auth/customer runtime health.
- No migrations or customer-data mutations performed.

## MongoDB

- Status: BLOCKED.
- Live category: `network`.
- Exact Atlas access, DNS/TLS, runtime egress or supported HTTPS bridge requires owner-controlled Atlas/Cloudflare diagnostics.
- No public access or broad allowlist was introduced.

## Supabase

- Live health: HTTP 402.
- Status: BLOCKED/RESIDUAL.
- Neon-backed customer auth does not report Supabase as the gating dependency in the verified runtime.
