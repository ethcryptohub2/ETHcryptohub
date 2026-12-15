# SmartExit Phase 3 — Provider Routing & Normalization Report

**Files Updated:**
- `lib/market-data/alternative-instruments.ts`
- `lib/market-data-hub-client.ts`
- `lib/scanner-provenance.ts`
- `lib/scanner-scheduler.ts`

---

## 1. What `HUB_PRIMARY` Represents
- `resolveMarketDataHubConfig()` (`lib/market-data-hub-client.ts:202-219`) resolves `HUB_PRIMARY` from `SMARTEXIT_MARKET_DATA_HUB_URL || SMARTEXIT_AI_HUB_URL || AI_GATEWAY_URL` + API key (`AI_GATEWAY_URL` on Cloudflare Staging, pointing to `https://smartexit-ai-hub.vercel.app`).
- Previously, when `BYBIT_PUBLIC` / `OKX_PUBLIC` / `GATEIO_PUBLIC` returned `null` for unsupported symbols (`BTCUSD1`, `BTCUSD_PERP`, `BNBUSD_PERP`), `fetchScannerFailoverCandles()` fell through to `HUB_PRIMARY` and retried it, recording `invalid_response` (`retryCount: 4`).

## 2. Routing & Normalization Fixes
1. **Provider-Native Compatibility (`lib/market-data/alternative-instruments.ts`):**
   - Added `isCanonicalUsdtPerpetualSymbol()` and `isProviderCompatibleSymbol()`:
     - `BYBIT_PUBLIC`: allows canonical `USDT` and `USDC` linear perpetuals.
     - `OKX_PUBLIC`: allows canonical `USDT` and `USDC` linear swaps.
     - `GATEIO_PUBLIC`: allows canonical `USDT` perpetuals only.
     - All reject `USD_PERP` (COIN-M), `USD1`, and `U` pairs before any HTTP or instrument-discovery call.
2. **Unsupported Symbol Short-Circuit (`lib/market-data-hub-client.ts`, `lib/scanner-scheduler.ts`):**
   - `fetchAlternativePublicCandles()` checks `isProviderCompatibleSymbol()` before `resolveAlternativeInstrument()` and emits `outcome: 'unsupported'` without making HTTP requests or tripping cooldowns.
   - `fetchScannerFailoverCandles()` checks `isCanonicalUsdtPerpetualSymbol(symbol)` upfront and returns `null` with `outcome: 'unsupported'` (`UNSUPPORTED` in `cycleDiagnostics`) without calling `HUB_PRIMARY`.
3. **Provider Normalization (`lib/scanner-provenance.ts`, `lib/scanner-scheduler.ts`):**
   - Added `normalizeMarketDataProvider()` (`'OKX'` → `'OKX_PUBLIC'`, `'BYBIT'` → `'BYBIT_PUBLIC'`, `'GATE'`/`'GATEIO'` → `'GATEIO_PUBLIC'`, `'BINANCE'` → `'BINANCE'`).
   - Applied to `providerBySymbol`, `cycleDiagnostics`, and `providerDistribution` without altering historical DB rows.
   - `ALT_SHADOW_PUBLIC_CEX` remains research-only (`executionEligible = false`).
