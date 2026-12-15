# SmartExit Duplicate Coin Guard Report

**Canonical Key:** `underlyingCoinKey` (`buildUnderlyingCoinKey()` in `lib/scanner-coins.ts` + `normalizeSignalSymbol()` in `lib/signal-quality-supervisor.ts`)

---

## 1. Duplicate Underlying Assets Detected & Eliminated

- In `public.scanner_coin_configs`, `BTC` previously had `5` enabled rows (`BTCUSDT`, `BTCUSDC`, `BTCUSD1`, `BTCU`, `BTCUSD_PERP`), while `AAVE`, `ADA`, `AVAX`, `BCH`, `BNB`, `DOGE`, etc. had `3` enabled rows each (`*USDT`, `*USDC`, `*USD_PERP`).
- With USDT-only filtering + `deduplicateCanonicalScannerCoins()` (`lib/scanner-coins.ts`) + `normalizeSignalSymbol()` deduplication in `executeCoordinatedV2Cycle()` (`lib/scanner-scheduler.ts`):
  - **All `64` non-USDT/COIN-M enabled variants are excluded**, leaving **`517` unique canonical `underlyingCoinKey` instruments** (`1` symbol per underlying coin).

## 2. Pipeline-Wide Deduplication Design

1. **Universe & Scheduler:** `deduplicateCanonicalScannerCoins()` + `executeCoordinatedV2Cycle()` enforce `1` symbol per `underlyingCoinKey`.
2. **Symbol Normalization (`lib/signal-quality-supervisor.ts`):** `normalizeSignalSymbol()` strips `-PERP`/`_PERP`/`:USDT` and `USDT`/`USDC`/`USD1`/`USD` (on `PERP`) suffixes so `BTCUSDT`, `BTCUSDC`, `BTCUSD1`, and `BTCUSD_PERP` all map to `BTC`.
3. **Guardian & Persistence (`lib/signal-quality-gate.ts`):**
   - Acquires transaction advisory lock `pg_advisory_xact_lock(734221, 1)` (race-safe).
   - `evaluateSignalGuardian()` checks `public.market_signals WHERE public.normalize_signal_symbol(symbol) = $1 AND status IN ('ACTIVE', 'TP1_HIT', 'TP2_HIT')` — blocking any second active signal for the same underlying coin across quote variants.
   - Respects `symbol_cooldown_minutes` (`30–60` min) after a trade closes, allowing legitimate re-entry once cooldown expires.
   - Enforces `signal_key` uniqueness (`ON CONFLICT (signal_key) DO NOTHING`) and suppresses duplicate notifications.
- **No Remote Migration Needed:** Existing `public.normalize_signal_symbol(text)` expression indexes + application-level `deduplicateCanonicalScannerCoins()` and `evaluateSignalGuardian()` are sufficient without schema changes.
