# SmartExit Binance HTTP 403 Remediation Report

**Scope:** Zero-cost local Staging code fixes (not yet deployed; live Worker remains `fcbd4a695d40c318a40b001e6c7477be92fdb230` / `56b43c34-a5fa-4354-9645-a07bcefa6f33`).

---

## 1. Safe Code Fixes Implemented Locally
1. **Single-Flight Deduplication & Catalog Cache (`smartexit/apps/api/src/services/binance-futures-markets.ts`):**
   - Added `inFlightExchangeInfoByFetch` (`WeakMap`) so concurrent calls to `fetchBinanceUsdtPerpetuals()` deduplicate to 1 HTTP request.
   - Added `liveCatalogCache` (`15m` TTL) + `getBinanceCatalogCacheStatus()` tracking `fetchedAt`, `ageMs`, `isStale`, `contractCount`.
   - Updated `BinanceFuturesMarketsService.list()` to reuse `fetchBinanceUsdtPerpetuals()` instead of issuing a second independent `exchangeInfo` request after `syncBinanceScannerUniverse()`.
2. **HTTP 403 / 451 Circuit Breaker Protection (`lib/binance-rate-limit.ts`):**
   - Updated `fetchBinanceRest()` so `HTTP 403` / `451` trips `binanceRateLimiter` (`120s` base -> exponential backoff up to `15m`) on live `globalThis.fetch` (or `tripOnAccessBlock: true`) while still returning the `Response` so `formatExchangeInfoHttpFailure()` captures `cf-ray`, `server`, and sanitized body.
   - Prevents repeated `403` probes on every 2-minute Cron cycle.

## 2. Remediation Options Evaluated (No Infrastructure Provisioned)

| Option | Feasibility & Cost | Status |
|---|---|---|
| **Option 1: Cloudflare Worker native access** | Zero cost, but Cloudflare Workers cannot pin egress IP/ASN away from blocked shared ranges. | **FAIL (External 403 remains)** |
| **Option 2: User-owned non-Cloudflare runtime** | Would require running a minimal authenticated `GET /v1/binance/exchange-info` endpoint in a verified `HTTP 200` region (e.g. India/Singapore). | **Requires explicit owner approval** |
| **Option 3: Existing Vercel Staging / AI Hub relay** | `smartexit-ai-hub.vercel.app` is US-hosted (`451` previously reported; `/api/health` is `404`), and Render Staging is suspended by policy. | **Not available** |
| **Option 4: Cloudflare Enterprise Dedicated Egress (Aegis)** | Paid Enterprise add-on requiring Cloudflare account-team provisioning; not purchased or enabled. | **Paid / Not approved** |

## 3. Verification
- `100/100` tests passed across `18` suites (including new single-flight dedupe, `HTTP 403` cooldown, and catalog cache staleness tests in `tests/binance-exchange-info-sync.test.mjs`).
- `npm run typecheck`, `npm run lint`, `npm run cf:build`, and `wrangler deploy --dry-run` verified cleanly.
- **Staging/Production Isolation:** Zero Production edits, zero Demo/Live dispatch changes, zero Cron/schema changes.
