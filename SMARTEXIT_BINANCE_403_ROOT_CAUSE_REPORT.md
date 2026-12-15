# SmartExit Binance USD-M Futures HTTP 403 Root-Cause Report

**Target Endpoint:** `https://fapi.binance.com/fapi/v1/exchangeInfo` (Official weight: `1`, public REST, no auth required)  
**Deployed Baseline:** `smartexit-cloudflare-staging`, commit `fcbd4a695d40c318a40b001e6c7477be92fdb230`, version `56b43c34-a5fa-4354-9645-a07bcefa6f33`

---

## 1. Confirmed Cause & Evidence

- **Confirmed Primary Cause:** **Shared Cloudflare Worker egress IP reputation + edge/WAF policy blocking `fapi.binance.com` from Cloudflare Worker egress** (High confidence).
- **Controlled Comparison Evidence:**
  - **Cloudflare Worker Cron & Manual Scan (`EWR`, `LIS`, `DFW`, `NRT`, `BOM`):** Every tested Cloudflare POP returned **`HTTP 403`**, `server=cloudflare`, HTML security/block page (`access_restricted, html_block`), with zero Binance JSON.
  - **Non-Cloudflare Local Node.js (`BOM78-P3` CloudFront POP):** Returned **`HTTP 200`**, `server=nginx`, `Content-Type: application/json`, `x-amz-cf-pop: BOM78-P3`, `1,204,091` bytes, `968` symbols (`520` trading USDT perpetuals).
  - **Existing Vercel AI Hub (`https://smartexit-ai-hub.vercel.app/api/health`):** Returned `404` HTML (no public Binance health/relay route exposed).

---

## 2. Hypothesis Evaluation

| Hypothesis | Evidence For | Evidence Against | Confidence |
|---|---|---|---|
| **1. Shared Cloudflare Worker egress IP reputation** | `HTTP 403` occurs across 5 distinct Cloudflare POPs (`EWR`, `LIS`, `DFW`, `NRT`, `BOM`), including India (`BOM`), while non-Cloudflare Node.js in India gets `HTTP 200`. | None. | **High (Confirmed)** |
| **2. Binance WAF / Edge Policy** | Response is `HTTP 403` `html_block` (`server=cloudflare`) rather than Binance JSON (`-1003` / `418` / `429`). | — | **High (Confirmed)** |
| **3. Geographic restrictions** | US-East (`EWR`) and US-Central (`DFW`) are restricted for Binance Futures. | `BOM` (Mumbai) and `LIS` (Lisbon) on Cloudflare Workers also got `403`, proving geography alone is insufficient on shared Worker egress. | **Medium** |
| **4. Request rate / retry storm** | Prior to Phase 4 fix, `fetchBinanceUsdtPerpetuals()` lacked single-flight dedupe and `fetchBinanceRest()` did not trip cooldown on `403` from `CLOSED` state, allowing `syncBinanceScannerUniverse()` + `markets.list()` to call `exchangeInfo` back-to-back. | Even isolated first requests after 15m+ intervals get `403`. | **Low (Contributing factor fixed)** |
| **5. Incorrect headers / malformed URL** | Exact URL `https://fapi.binance.com/fapi/v1/exchangeInfo` works (`200`) in Node.js with standard headers. | No malformed query params or auth headers sent. | **Low (Ruled out)** |
| **6. TLS / DNS / Binance outage** | Non-Cloudflare Node.js resolves `fapi.binance.com` (`TLSv1.3`, `*.binance.com`) and gets `HTTP 200` concurrently. | — | **Low (Ruled out)** |
