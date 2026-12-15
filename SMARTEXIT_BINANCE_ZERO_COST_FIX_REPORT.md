# SmartExit Binance Zero-Cost Fix Report

**Branch:** `cloudflare-staging`  
**Tests:** `105/105` passed across `19` suites

---

## 1. Per-Isolate vs Durable Cross-Isolate State

1. **Per-Isolate Memory (`smartexit/apps/api/src/services/binance-futures-markets.ts`):**
   - `liveCatalogCache` (`15m` TTL) and `inFlightExchangeInfoByFetch` (`WeakMap`) deduplicate concurrent requests and cache `exchangeInfo` within a single Worker isolate.
   - Because Cloudflare Worker isolates restart or scale independently across POPs, in-memory state alone is **not** durable across isolates.
2. **Durable Shared Neon State (Zero Schema Changes):**
   - **`app_settings['binance_circuit_breaker']`** (`lib/binance-rate-limit-db.ts`): Persists `OPEN`/`HALF_OPEN`/`CLOSED`, `statusCode` (`403`/`418`/`429`), `cooldownUntil`, `consecutiveTrips`, and atomic `probeToken` lease across all Worker isolates and restarts.
   - **`lib/binance-rate-limit.ts` + `lib/scanner-scheduler.ts`:** Added `flushPersistence()` awaited in the `executeCoordinatedV2Cycle()` `finally` block so `403`/`418`/`429` circuit updates always finish writing to Neon before the Worker isolate exits.
   - **`public.scanner_sync_state` (`getDurableCatalogFreshness()` in `lib/scanner-coins.ts`):** Reads `last_success_at`, `last_attempt_at`, and `exchange_status` directly from Neon across isolates/restarts so stale catalog data is never reported as fresh.

## 2. Remaining External Dependency

- **Restoring Binance-native `HTTP 200` (`executionEligible = true`):** Requires either an owner-approved always-on non-Cloudflare runtime in an unblocked region (e.g. India/Singapore) or Cloudflare Enterprise Dedicated Egress IPs (Aegis).
- Meanwhile, `ALT_SHADOW_PUBLIC_CEX` (`BYBIT_PUBLIC`, `OKX_PUBLIC`, `GATEIO_PUBLIC`) continues scanning the `517` canonical `USDT` perpetuals with `executionEligible = false`, `high_risk_scalping_settings.enabled = false`, and `DEMO_ORDER_DISPATCH_ENABLED = false`.
