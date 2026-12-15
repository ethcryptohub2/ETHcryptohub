# SmartExit Phase 3 Deployment Report

**Target Worker:** `smartexit-cloudflare-staging`  
**Target URL:** `https://smartexit-cloudflare-staging.ethcryptohub2.workers.dev`  
**Deployed Git Commit:** `fcbd4a695d40c318a40b001e6c7477be92fdb230` (`cloudflare-staging`)  
**Cloudflare Version ID:** `56b43c34-a5fa-4354-9645-a07bcefa6f33`  
**Deployment Timestamp:** `2026-12-15T20:42:11Z` (`2026-12-16 02:12:11 IST`)

---

## 1. Build & Deployment Commands
- `npm run cf:build` (`node cloudflare/build.mjs`) — **PASS** (Next.js 16.4.5 + OpenNext bundle saved to `.open-next\worker.js`)
- `npx wrangler deploy --dry-run --keep-vars` — **PASS** (`Total Upload: 18101.73 KiB / gzip: 3522.94 KiB`)
- `npm run cf:deploy` (`wrangler deploy --keep-vars`) — **PASS** (`Current Version ID: 56b43c34-a5fa-4354-9645-a07bcefa6f33`, `schedule: */2 * * * *`)

## 2. Live Runtime Verification
- **`GET /_version`:** `{"commit":"fcbd4a695d40c318a40b001e6c7477be92fdb230","ready":true,"automation":true}`
- **`GET /api/health`:** `ready: true`, `workerRuntime: "healthy"`, `signalPersistencePrivilege: "ok"`, `scanUniverse: "517"`, `readerVisibleSymbols: 517`, `aiHub: 200`, `demoOrderDispatchEnabled: false`, `liveOrderDispatchEnabled: false`, `authDatabaseRoute: "pooler"`, `readerDatabaseRoute: "direct"`
- **Safety Gates Confirmed:**
  - `BINANCE_FUTURES_TRADING_ENABLED`: `"false"`
  - `BINANCE_FUTURES_LIVE_TRADING_ENABLED`: `"false"`
  - `BINANCE_FUTURES_DEMO_TRADING_ENABLED`: `"false"`
  - `DEMO_ORDER_DISPATCH_ENABLED`: `"false"`
  - `SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED`: `"false"`
  - `high_risk_scalping_settings.enabled`: `false` (`highRiskStatus: "DISABLED"`)
