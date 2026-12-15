# SmartExit Full Local Backup Manifest

**Backup Timestamp (Local):** 2026-12-16 01:15 IST  
**Backup Root:** `D:\SmartExit-Forensic-Backups\2026-12-16_0115`  
**Verification Status:** **PASS** (Verified before any Phase F/H file writes)

---

## 1. Source Repositories & Git State at Backup Time

| Target | Path | Branch | HEAD Commit | Remote Origin (Redacted) |
|---|---|---|---|---|
| **Main Repository** | `C:\Users\91797\Ethcryptohub` | `functional-staging` | `f8570697` (`docs(progress): pin scanner deployment blocker`) | `https://github.com/ethcryptohub2/ETHcryptohub.git` |
| **Active Staging Worktree** | `C:\Users\91797\.codex\worktrees\cfstage\Ethcryptohub` | `cloudflare-staging` (ahead 1 of `origin/cloudflare-staging`) | `7aafac70` (`Record Binance HTTP 403 diagnostics and fail closed when market data is not from Binance.`) | `https://github.com/ethcryptohub2/ETHcryptohub.git` |

### Staging Worktree Uncommitted Changes Preserved
- Modified (`M`):
  - `app/admin/page.tsx`
  - `cloudflare/worker.js`
  - `lib/notifications.ts`
  - `lib/scanner-coins.ts`
  - `lib/scanner-scheduler.ts`
  - `smartexit/apps/api/src/services/binance-futures-markets.ts`
- Untracked (`??`):
  - `app/admin/system-diagnostics/`
  - `app/api/admin/system-diagnostics/`
  - `lib/system-diagnostics-store.ts`
  - `lib/system-diagnostics.ts`
  - `supabase/migrations/202612160001_grant_normalize_signal_symbol_execute_staging.sql`
  - `tests/system-diagnostics.test.mjs`

---

## 2. Backup Structure & Verification Metrics

| Artifact / Directory | Source | Destination | Verification |
|---|---|---|---|
| **Main Repo Working Copy** | `C:\Users\91797\Ethcryptohub` | `D:\SmartExit-Forensic-Backups\2026-12-16_0115\main-repo` | `4,634` files |
| **Staging Worktree Working Copy** | `C:\Users\91797\.codex\worktrees\cfstage\Ethcryptohub` | `D:\SmartExit-Forensic-Backups\2026-12-16_0115\staging-worktree` | `1,061` files |
| **Git Bundle (`--all`)** | `C:\Users\91797\Ethcryptohub` | `D:\SmartExit-Forensic-Backups\2026-12-16_0115\git-bundles\ethcryptohub-all.bundle` | `git bundle verify` PASS (`310` refs) |
| **Uncommitted Diffs & Lists** | Main + Staging | `D:\SmartExit-Forensic-Backups\2026-12-16_0115\patches\` | `main-status.txt`, `main-unstaged.diff`, `main-staged.diff`, `main-untracked.txt`, `staging-status.txt`, `staging-unstaged.diff`, `staging-staged.diff`, `staging-untracked.txt` |
| **Local Env Files (Redacted Inventory)** | Main + Staging | `D:\SmartExit-Forensic-Backups\2026-12-16_0115\env-files-local\` + `env-inventory.txt` | `5` files (`main/.env.example`, `main/.env.local`, `main/.env.staging.local`, `main/.env.staging.real.local`, `staging/.env.example`) |
| **Total Backup Totals** | All artifacts | `D:\SmartExit-Forensic-Backups\2026-12-16_0115` | **`5,710` files**, **`234.44 MB`** |

### Excluded Reproducible Directories
- `node_modules`, `.next`, `.open-next`, `coverage`, `.turbo`, `dist`, `.vercel`, `.wrangler`, `.git\objects\pack_tmp`

---

## 3. SHA256 Checksums

- `D:\SmartExit-Forensic-Backups\2026-12-16_0115\git-bundles\ethcryptohub-all.bundle`:
  `8A40355FEDC92196CDBACECA3BAB9947C9A9C4A2204ECC522E1074C6AA7799D8`
- `D:\SmartExit-Forensic-Backups\2026-12-16_0115\patches\staging-unstaged.diff`:
  `943D163043A4EA1F7D3F0534BC0D93501AC6B63D26F5A166C068DDEC831AC22C`
- `D:\SmartExit-Forensic-Backups\2026-12-16_0115\patches\main-unstaged.diff`:
  `6ED819B791B4960A87B3602C5FE8929ED6EC8F35E1CDE286BBF8D0C244B1A257`
- `D:\SmartExit-Forensic-Backups\2026-12-16_0115\staging-worktree\cloudflare\worker.js`:
  `5D7CF498FBEC5675827823D6CD84B7148101D70005F55A2D7718AD1D9DBF25F9`
- `D:\SmartExit-Forensic-Backups\2026-12-16_0115\staging-worktree\wrangler.jsonc`:
  `6804DD9DB8A94466F1A36AC36C9E284E81D2B95BDA39621652A5412026BC21A9`
