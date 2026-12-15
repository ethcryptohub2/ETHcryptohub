# SmartExit Phase 2 — Binance HTTP 403 & Circuit-Breaker Report

**Target Endpoint:** `https://fapi.binance.com/fapi/v1/exchangeInfo`  
**Circuit Breaker (`app_settings['binance_circuit_breaker']`):** `OPEN` (`statusCode: 403`, `consecutiveTrips: 2`, `reason: "Binance cooldown recovery probe failed; requests remain blocked temporarily."`)

---

## 1. Cross-Path Comparison

| Environment / Path | HTTP Status | Server / Edge Headers | `cf-ray` / POP | Body Classification | Result |
|---|---|---|---|---|---|
| **Cloudflare Worker Cron (`scheduled()`)** | `403` | `server=cloudflare` | `EWR`, `LIS`, `DFW`, `NRT` | `access_restricted, html_block` | **FAIL** |
| **Cloudflare Worker Manual Scan (from India)** | `403` | `server=cloudflare` | `a6a81c10dd5260b0-BOM` (`2026-12-15T20:13:34Z`) | `access_restricted, html_block` | **FAIL** |
| **Render / Backend Proxy (`lib/backend-proxy.ts`)** | N/A | Suspended by policy | — | Render Staging is suspended and must not be resumed | **NOT USED** |
| **Local Non-Cloudflare Node.js (`BOM78-P3`)** | `200` | `server=nginx`, `x-amz-cf-pop=BOM78-P3` | `null` (`1,204,091` bytes) | Valid Binance JSON (`968` symbols) | **PASS** |

---

## 2. Key Conclusions

1. **Confirmed Global Cloudflare Egress Block:** Even when triggered via an authenticated user session from Mumbai (`cf-ray=...-BOM` at `20:13:34Z`), Cloudflare Worker egress to `fapi.binance.com/fapi/v1/exchangeInfo` still receives `HTTP 403` (`html_block`).
2. **Circuit Breaker Behavior — PASS:** `binance_circuit_breaker` transitions `OPEN` → `HALF_OPEN` after `60s`, runs a single-flight probe (`claimHalfOpenProbe`), and cleanly re-opens on `403` without retry storms, while `scanner_coin_configs` (`1,008` rows) remains safely untouched.
3. **Recovery Design:**
   - **Primary (Binance):** Requires either an approved non-Cloudflare catalog/market-data endpoint in a verified `HTTP 200` region or Cloudflare Enterprise Dedicated Egress IPs (unavailable on standard plans).
   - **Research Fallback (`ALT_SHADOW_PUBLIC_CEX`):** Already operational via `BYBIT_PUBLIC` (`846` USDT linear), `OKX_PUBLIC` (`552` USDT swap), and `GATEIO_PUBLIC` (`1,035` USDT perp) with `executionEligible = false`.
