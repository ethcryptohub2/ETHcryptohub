# SmartExit Binance Relay Feasibility Assessment

**Decision:** **NO RELAY IMPLEMENTED** (no existing always-on non-Cloudflare runtime under user control is currently available and unblocked).

---

## 1. Feasibility Findings

- **Why a relay was not implemented:** Per project constraints, no new VPS, AWS, Google Cloud, proxy, VPN, or paid infrastructure may be created, Render Staging is suspended, Vercel AI Hub is US-hosted (`451` / `404`), and the only `HTTP 200` environment (`BOM78-P3`) is a local Windows development machine.
- **Does the deployed Cloudflare Worker get `HTTP 200` from Binance?** **No.** `fapi.binance.com/fapi/v1/exchangeInfo` continues to return `HTTP 403` from Cloudflare Worker egress.
- **If an approved always-on non-US runtime is later provided by the owner:**
  - It must enforce: `GET /fapi/v1/exchangeInfo` (plus approved public candle endpoints only), strict hostname allowlist, bearer token auth, schema validation (`USDT` `PERPETUAL` `TRADING` only), `15m` cache, circuit breaker, `10s` timeout, zero Binance trading credentials, and no open proxy behavior.
