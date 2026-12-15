# SmartExit Binance 403 Final Status

**Target Endpoint:** `https://fapi.binance.com/fapi/v1/exchangeInfo`  
**Target Worker:** `smartexit-cloudflare-staging`

---

## 1. Current Status & Evidence

- **Binance Native Access from Cloudflare Worker Egress:** **BLOCKED (`HTTP 403`)** — `access_restricted, html_block, server=cloudflare` observed across `EWR`, `LIS`, `DFW`, `NRT`, and `BOM`.
- **Non-Cloudflare Node.js Reference (`BOM78-P3`):** `HTTP 200`, valid JSON (`1,204,091` bytes, `968` symbols, `520` trading USDT perpetuals).

## 2. Cache & Circuit-Breaker Behavior

- **Single-Flight & 15m Catalog Cache (`smartexit/apps/api/src/services/binance-futures-markets.ts`):**
  - Concurrent `fetchBinanceUsdtPerpetuals()` calls deduplicate via `inFlightExchangeInfoByFetch`.
  - `liveCatalogCache` (`15m` TTL) + `getBinanceCatalogCacheStatus()` track `fetchedAt`, `ageMs`, and `isStale` (never marking stale data fresh).
  - `BinanceFuturesMarketsService.list()` reuses `fetchBinanceUsdtPerpetuals()`, eliminating duplicate `exchangeInfo` calls.
- **HTTP `403` / `451` / `418` / `429` Circuit Breaker (`lib/binance-rate-limit.ts`):**
  - `HTTP 403` / `451` trips `binanceRateLimiter` (`120s` base → exponential backoff with jitter up to `15m`) while returning the `Response` for diagnostic logging, preventing retry storms on 2-minute Cron cycles.
  - `HTTP 418` (`180s` base) and `HTTP 429` (`60s` base) remain handled distinctly.

## 3. Provenance & Safety Gates

- Alternative providers (`BYBIT_PUBLIC`, `OKX_PUBLIC`, `GATEIO_PUBLIC`) remain strictly research-only (`executionEligible = false`).
- `BINANCE_FUTURES_TRADING_ENABLED=false`, `BINANCE_FUTURES_LIVE_TRADING_ENABLED=false`, `BINANCE_FUTURES_DEMO_TRADING_ENABLED=false`, `DEMO_ORDER_DISPATCH_ENABLED=false`, `high_risk_scalping_settings.enabled=false`.
- Production untouched.
