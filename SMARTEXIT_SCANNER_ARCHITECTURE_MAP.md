# SmartExit Scanner Architecture Map

**Audited Worktree:** `C:\Users\91797\.codex\worktrees\cfstage\Ethcryptohub` (`cloudflare-staging`, HEAD `7aafac70`)  
**Runtime:** Cloudflare Worker (`smartexit-cloudflare-staging`) + OpenNext + Neon (`smartexit_clean_staging`)

---

## 1. Entry Points & Scheduling

| Entry Point | Source File & Function | Trigger / Auth | Action |
|---|---|---|---|
| **Cloudflare Cron** | `wrangler.jsonc:11-15` → `cloudflare/worker.js:446-498` (`worker.scheduled`) → `app/api/internal/scanner-cron/route.ts:61` (`POST`) | `*/2 * * * *`; checks `x-smartexit-internal-cron: cloudflare-worker`, `DISABLE_BACKGROUND_SCANNER !== 'true'` | Hydrates Binance CB → `acquireExecutionLock()` → `triggerCoordinatedV2Scan({ timeframe: '15m', deliverNotifications: true })` → saves `app_settings['scanner_cron_state']` |
| **Customer Manual Scan** | `app/api/scanner/scan/route.ts:27` (`POST`) | CSRF (`guardedPost`), `requirePremiumUser()`, Worker capability gate | `STANDARD` → `triggerCoordinatedV2Scan()`; `HIGH_RISK` → `runHighRiskScalpingScan()` |
| **Admin Scanner Refresh** | `app/api/admin/scanner-management/route.ts:95` (`POST`) | Admin session + `SMARTEXIT_ADMIN_SCANNER_REFRESH_ENABLED === 'true'` | `scan_now` → `runSignalScan('15m')`; `sync_now` → `syncBinanceScannerUniverse(admin.id)` |
| **Scanner Dashboard Read** | `app/api/scanner/route.ts:116` (`GET`) | Customer/Admin session + capability gate | Reads `scanner_coin_configs`, `scanner_candidate_snapshots`, `scanner_v2_state`, `scanner_rotation_state`, `market_signals`, `signal_quality_decisions` |
| **Signals Dashboard Read** | `app/api/signals/dashboard/route.ts:18` → `app/api/signals/_dashboard.ts:263` | Customer/Admin session | Returns Final Signals, Awaiting Review, Active Trades, Signal History |
| **High-Risk Read** | `app/api/scalping/route.ts` → `lib/high-risk-scalping.ts:666` | Customer/Admin session | Lists `high_risk_scalping_signals` / High-Risk `market_signals` |
| **Legacy Vercel Crons** | `app/api/cron/signal-scan/route.ts`, `app/api/cron/high-risk-scalping/route.ts` | `Bearer ${CRON_SECRET}`; disabled when `VERCEL_ENV === 'preview'` | Calls `runSignalScan()` / `runHighRiskScalpingScan()` |
| **Staging Pilot / Eval** | `app/api/jobs/staging-scanner/route.ts`, `app/api/admin/scanner-evaluation/route.ts` | Strictly gated (`SMARTEXIT_SCANNER_PILOT_ENABLED`, `SCANNER_EVALUATION`) | Bounded 3-symbol pilot / read-only preview evaluation |

---

## 2. Exact End-to-End Call Chain (Standard V2 Cycle)

```
Cloudflare Cron (*/2 * * * *) OR POST /api/scanner/scan
  └─> app/api/internal/scanner-cron/route.ts (or app/api/scanner/scan/route.ts)
       ├─> ensureBinanceCooldownHydrated()          [lib/binance-rate-limit-db.ts:69]
       ├─> acquireExecutionLock()                   [lib/scanner-lock.ts:31 -> app_settings['scanner_execution_lock']]
       └─> triggerCoordinatedV2Scan()               [lib/scanner-scheduler.ts:469]
            └─> executeCoordinatedV2Cycle()         [lib/scanner-scheduler.ts:494]
                 ├─> Load app_settings['market_data_failover_settings'] & ['coinapi_daily_quota']
                 ├─> acquireGlobalV2Lock()          [app_settings['scanner_v2_lock']]
                 ├─> If !failoverActive & sync stale (>15m):
                 │     syncBinanceScannerUniverse(null)  [lib/scanner-coins.ts:102]
                 │       └─> GET https://fapi.binance.com/fapi/v1/exchangeInfo
                 │       └─> On failure: updates public.scanner_sync_state (ERROR), leaves scanner_coin_configs unchanged
                 ├─> getEnabledScannerSymbols()     [lib/scanner-coins.ts:380 -> public.scanner_coin_configs]
                 ├─> If !failoverActive: markets.list() (Binance exchangeInfo + ticker/24hr); on 403/418/429 -> switches to failoverActive if backup enabled
                 ├─> selectScannerCycleSymbols()    [lib/scanner-scheduler.ts:67 -> max 6 symbols/cycle in failover via cycleCursor]
                 ├─> Candle Fetch:
                 │     ├─ Normal: BinanceMarketScannerService.getCandles() -> https://fapi.binance.com/fapi/v1/klines
                 │     └─ Failover (alternativeEnabled=true): fetchScannerFailoverCandles() -> sharedCandleCache -> Bybit -> OKX -> Gate.io -> Hub
                 │     └─ Failover (CoinAPI): fetchCandlesWithFailover() -> CoinAPI BINANCEFTS
                 ├─> Standard Strategy Evaluation: BinanceMarketScannerService.analyzeMarket() [smartexit/apps/api/src/services/market-scanner.ts:885]
                 ├─> Provenance Tagging: describeScannerCandidateProvenance() [lib/scanner-provenance.ts:30 -> executionEligible=false for non-Binance]
                 ├─> Snapshot Persistence: saveScannerCandidates() -> public.scanner_candidate_snapshots
                 └─> Signal Approval & Persistence: persistSignalScan() [lib/notifications.ts:549]
                      ├─> requestAiHubSignalAdvisories() [lib/ai-hub-signal-supervisor.ts -> https://smartexit-ai-hub.vercel.app/api/v1/signals/supervise]
                      ├─> evaluateSharedSignalApproval() [lib/signal-quality-gate.ts:245 -> public.signal_quality_decisions + signal_quality_decision_events]
                      │     ├─> evaluateSignalGuardian() (calls public.normalize_signal_symbol(symbol))
                      │     ├─> Duplicate check (market_signals.signal_key + signal_quality_decisions)
                      │     └─> Post-AI revalidation + fail-closed AI_HUB APPROVE requirement
                      └─> insertSignalWithOutcome() [lib/notifications.ts:401 -> public.market_signals, signal_events, signal_research_snapshots]
                           └─> On DB failure: records to public.signal_persistence_failures
```

---

## 3. High-Risk Strategy Path
- **Inside V2 cycle** (`lib/scanner-scheduler.ts:979-1043`): Evaluates `analyzeHighRiskScalpingSetup()` (`lib/high-risk-scalping.ts:205`) using `sharedCandleCache.assess('BINANCE', ...)` only; skips symbols when Binance cache is missing (such as during non-Binance failover).
- **Standalone** (`runHighRiskScalpingScan` at `lib/high-risk-scalping.ts:515`): Fetches `https://fapi.binance.com/fapi/v1/klines` (10-symbol batches, limit 100), runs `analyzeHighRiskScalpingSetup()`, requests AI Hub High-Risk advisories, and writes via `insertHighRiskSignal()` (`lib/high-risk-scalping.ts:365`) to `public.market_signals` and `public.high_risk_scalping_signals`.

---

## 4. Admin UI Controls & Target Tables

| Admin Page / Component | API Route | Tables / Keys Modified |
|---|---|---|
| `/admin` (`AdminScannerManagement`) | `/api/admin/scanner-management` | `scanner_coin_configs`, `scanner_sync_state`, `scanner_coin_audit_log`, `app_settings['scanner_configuration']` |
| `/admin` (`AdminMarketData`) | `/api/admin/market-data` | `app_settings['market_data_failover_settings']`, CoinAPI probe |
| `/admin` (`AdminNotifications`) | `/api/admin/notifications` | Standard scanner/notification settings |
| `/admin` (`AdminScalping`) | `/api/admin/scalping` | `high_risk_scalping_settings` |
| `/admin` (`AdminMarketResearch`) | `/api/admin/market-research` | `market_research_credentials` |
| `/admin/exchanges` | `/api/admin/exchanges` | `exchange_provider_settings`, `admin_exchange_audit_log` |
| `/admin/trade-performance` | `/api/admin/signal-quality/settings` | `signal_quality_settings` |
| `/admin/system-diagnostics` *(local, undeployed)* | `/api/admin/system-diagnostics` | Read-only probes (`normalize_signal_symbol`, `market_signals`, `scanner_sync_state`, `app_settings['system_diagnostic_events']`) |
