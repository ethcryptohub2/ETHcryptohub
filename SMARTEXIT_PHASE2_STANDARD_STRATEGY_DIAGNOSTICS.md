# SmartExit Phase 2 — Standard Strategy Diagnostics

**Strategy:** Standard `15m` (`BinanceMarketScannerService` thresholds: `minimumScore = 70`, `minimumVolume = $5,000,000`, `ADX >= 20`, full EMA `9/20/50/100/200` directional stack + Supertrend + RSI + MACD + VWAP + 24h momentum + S/R room)  
**Probe Timestamp:** `2026-12-15T20:17Z` (last closed `15m` candle: `2026-12-15T20:14:59.999Z`)

---

## 1. Per-Provider Indicator & Decision Matrix (`15m`)

| Provider | Symbol | Close Price | 24h Quote Vol (est.) | EMA 9 / 20 / 50 / 100 / 200 | EMA Align | ADX 14 | Supertrend | RSI 14 | VWAP 20 | Decision & Exact Reason |
|---|---|---|---|---|---|---|---|---|---|---|
| **BYBIT_PUBLIC** | `BTCUSDT` | `45356.5` | `$7.35B` | `45399 / 45301 / 45237 / 45471 / 46226` | `MIXED` | `22.56` | `BEARISH` | `52.51` | `45244.4` | **WAIT** — EMA 9/20/50/100/200 not stacked (`ema50 < ema100 < ema200`) |
| **OKX_PUBLIC** | `BTCUSDT` | `45355.6` | `$10.72B` | `45398 / 45302 / 45239 / 45473 / 46227` | `MIXED` | `21.88` | `BEARISH` | `52.48` | `45194.1` | **WAIT** — EMA 9/20/50/100/200 not stacked |
| **GATEIO_PUBLIC** | `BTCUSDT` | `45354.7` | `$5.20B` | `45398 / 45301 / 45238 / 45472 / 46227` | `MIXED` | `22.47` | `BEARISH` | `52.49` | `45155.0` | **WAIT** — EMA 9/20/50/100/200 not stacked |
| **BYBIT_PUBLIC** | `ETHUSDT` | `1406.12` | `$2.20B` | `1405.0 / 1399.2 / 1393.5 / 1400.0 / 1425.3` | `MIXED` | `29.71` | `BULLISH` | `58.61` | `1397.6` | **WAIT** — EMA `100 < 200` conflicts with `9 > 20 > 50` |
| **OKX_PUBLIC** | `ETHUSDT` | `1406.05` | `$2.58B` | `1405.0 / 1399.2 / 1393.4 / 1400.0 / 1425.3` | `MIXED` | `29.70` | `BULLISH` | `58.60` | `1396.5` | **WAIT** — EMA `100 < 200` conflicts with `9 > 20 > 50` |
| **GATEIO_PUBLIC** | `ETHUSDT` | `1406.16` | `$4.05B` | `1405.0 / 1399.2 / 1393.4 / 1400.0 / 1425.3` | `MIXED` | `29.99` | `BULLISH` | `58.89` | `1394.0` | **WAIT** — EMA `100 < 200` conflicts with `9 > 20 > 50` |
| **BYBIT_PUBLIC** | `SOLUSDT` | `56.12` | `$446M` | `56.02 / 55.86 / 55.76 / 55.92 / 56.52` | `MIXED` | `18.77` | `BEARISH` | `56.21` | `55.76` | **WAIT** — `MIXED` EMA stack & `ADX < 20` |
| **OKX_PUBLIC** | `SOLUSDT` | `56.12` | `$703M` | `56.02 / 55.86 / 55.75 / 55.92 / 56.52` | `MIXED` | `19.47` | `BEARISH` | `56.37` | `55.68` | **WAIT** — `MIXED` EMA stack & `ADX < 20` |
| **GATEIO_PUBLIC** | `SOLUSDT` | `56.11` | `$359M` | `56.01 / 55.86 / 55.75 / 55.92 / 56.52` | `MIXED` | `19.32` | `BEARISH` | `56.23` | `55.67` | **WAIT** — `MIXED` EMA stack & `ADX < 20` |
| **BYBIT_PUBLIC** | `BRETTUSDT` | `0.002559` | `$944k` | `0.0026 / 0.0025 / 0.0025 / 0.0025 / 0.0025` | — | `27.29` | `BULLISH` | `60.25` | `0.0025` | **WAIT** — 24h quote volume `< $5,000,000` |
| **OKX_PUBLIC** | `BRETTUSDT` | `0.002557` | `$163k` | `0.0026 / 0.0025 / 0.0025 / 0.0025 / 0.0025` | — | `28.79` | `BULLISH` | `58.91` | `0.0025` | **WAIT** — 24h quote volume `< $5,000,000` |
| **GATEIO_PUBLIC** | `BRETTUSDT` | `0.00256` | `$45.9k` | `0.0026 / 0.0025 / 0.0025 / 0.0025 / 0.0025` | — | `21.99` | `BULLISH` | `62.05` | `0.0025` | **WAIT** — 24h quote volume `< $5,000,000` |

---

## 2. Diagnosis: Why Zero `READY` Signals Occurred in `V2-1797365613528`

- **Primary Cause: Genuine Market Conditions (Not Strategy/Indicator Bugs).**
  - On `15m` candles across all three independent exchanges, major pairs are in a short-term rebound (`ema9 > ema20 > ema50`) inside a broader downtrend (`ema100 < ema200`), producing `MIXED` EMA alignment and `WAIT` decisions.
  - Lower-cap pairs (`BRETTUSDT`) fail the `$5,000,000` 24h quote volume gate.
  - Note: Earlier on `2026-12-15`, `PNUTUSDT` on `BYBIT_PUBLIC` **did** evaluate to `READY` in `scanner_candidate_snapshots` (`executionEligible = false`), confirming the Standard strategy pipeline produces `READY` candidates when market structure aligns.
- **Thresholds Preserved:** Standard strategy thresholds (`minimumScore = 70`, `minimumVolume = 5,000,000`, `ADX >= 20`) were **not** weakened.
