# SmartExit Open Blockers & Next Steps

**Checkpoint:** `fcbd4a695d40c318a40b001e6c7477be92fdb230` deployed on `smartexit-cloudflare-staging` (`56b43c34-a5fa-4354-9645-a07bcefa6f33`)

---

## 1. Open Blockers

1. **Binance Futures HTTP 403 From Cloudflare Worker Egress (OPEN BLOCKER)**
   - **Symptom:** `https://fapi.binance.com/fapi/v1/exchangeInfo` returns `HTTP 403` (`access_restricted, html_block, server=cloudflare`) across all tested Cloudflare Worker POPs (`EWR`, `LIS`, `DFW`, `NRT`, `BOM`), keeping `binance_circuit_breaker = OPEN` and preventing `executionEligible = true` Binance signals.
   - **Why Unresolved Within Current Setup:** Standard Cloudflare Workers do not support geo-pinned or static non-datacenter outbound egress IPs, and Dedicated CDN Egress IPs (Aegis) is an Enterprise-only add-on.
   - **Action Requiring Owner Approval:** Approve either (a) a minimal authenticated non-Cloudflare Binance `exchangeInfo`/candle endpoint in a verified `HTTP 200` region (e.g., Cloud Run `asia-south1` or `asia-southeast1`), or (b) Cloudflare Enterprise Dedicated Egress IPs.

2. **Genuine Live `market_signals` Insert Verification (PENDING)**
   - **Status:** `LIVE INSERT: PENDING — NO QUALIFYING CANDIDATE`.
   - **Detail:** `normalize_signal_symbol` `EXECUTE` permission is granted (`signalPersistencePrivilege: "ok"`, `0` new `signal_persistence_failures`), but no natural `READY` + AI-approved setup has occurred yet since deployment.
   - **Next Step:** Re-check `SELECT id, symbol, side, exchange, created_at FROM public.market_signals WHERE created_at > '2026-12-16T00:00:00Z'` after natural market alignment triggers a `READY` candidate.
