# SmartExit Phase 2 — Provider-Native Symbol Universe Audit

**Audited Adapters:** `lib/market-data/alternative-instruments.ts` & `lib/market-data-hub-client.ts`  
**Live Probe Timestamp:** 2026-12-15T20:17Z

---

## 1. Live Provider Instrument Comparison

| Provider | Endpoint | Total Returned | Active USDT Perpetual / Swap | Active USDC Linear | Sample Native IDs | Status |
|---|---|---|---|---|---|---|
| **BYBIT_PUBLIC** | `https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000` | `950` | **`846`** (`status=Trading`, `contractType=LinearPerpetual`, `quoteCoin=USDT`) | `64` (`quoteCoin=USDC`) | `0GUSDT`, `1000000BABYDOGEUSDT`, `10000SATSUSDT` | **PASS** |
| **OKX_PUBLIC** | `https://www.okx.com/api/v5/public/instruments?instType=SWAP` | `567` | **`552`** (`state=live`, `settleCcy=USDT`) | `0` | `BTC-USDT-SWAP`, `ETH-USDT-SWAP`, `SOL-USDT-SWAP` | **PASS** |
| **GATEIO_PUBLIC** | `https://api.gateio.ws/api/v4/futures/usdt/contracts` | `1,035` | **`1,035`** (`in_delisting=false`) | `0` (USDT endpoint) | `0G_USDT`, `1INCH_USDT`, `BTC_USDT` | **PASS** |

---

## 2. Mapping, Normalization & Gap Analysis

- **How SmartExit Currently Maps Symbols (`lib/market-data/alternative-instruments.ts`):**
  - `resolveAlternativeInstrument()` caches each provider's live instrument list for `10` minutes (`INSTRUMENT_CACHE_TTL_MS`), parses `1000*` / `10000*` / `1M*` unit multipliers (`parseUnitBase()`), and resolves Binance symbol → native provider ID (`BTCUSDT`, `BTC-USDT-SWAP`, `BTC_USDT`) with `priceMultiplier` adjustment.
- **Confirmed Gaps:**
  1. **Binance COIN-M (`20` enabled `BINANCE_COINM` rows, e.g. `BNBUSD_PERP`):** Alternative providers in `fetchAlternativePublicCandles()` only query linear USDT/USDC instruments, so COIN-M symbols fail in failover (`DATA_UNAVAILABLE`).
  2. **Binance `USDC` / `USD1` / `U` (`44` enabled rows, e.g. `1000BONKUSDC`, `FILUSDC`, `CRVUSDC`):** OKX and Gate.io USDT endpoints have `0` USDC linear perpetuals; Bybit has `64` USDC linear perpetuals, so missing USDC pairs fail over to `HUB_PRIMARY` and report `DATA_UNAVAILABLE`.
  3. **No Provider-Native Research Universe:** Failover still iterates Binance's `579`-symbol list (`scanner_coin_configs`) rather than filtering out COIN-M / unsupported quote pairs during `failoverActive` cycles.

---

## 3. Candle Availability, Volume, Price & Freshness Verification

Live `15m` candle probes (`limit=260`) via `fetchAlternativePublicCandles()` succeeded on all 3 providers for `BTCUSDT`, `ETHUSDT`, `SOLUSDT`, and `BRETTUSDT`:
- **Latest closed candle timestamp:** `2026-12-15T20:14:59.999Z` across all 3 providers (`100%` fresh).
- **Price consistency (`BTCUSDT`):** Bybit `45356.5`, OKX `45355.6`, Gate.io `45354.7` (tight `< 0.004%` spread).
- **Volume validity:** Major pairs (`BTCUSDT`, `ETHUSDT`, `SOLUSDT`) exceed `$350M–$10.7B` 24h quote volume across all 3 exchanges; small caps like `BRETTUSDT` show `< $1M` (`$944k` Bybit, `$163k` OKX, `$45.9k` Gate.io) and are correctly gated out by the `$5M` minimum volume threshold.
