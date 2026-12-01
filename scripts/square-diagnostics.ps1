$ErrorActionPreference = 'Stop'
$repository = git rev-parse --show-toplevel
if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve repository root.' }
Set-Location $repository

$baseline = '43f4c267b4efbc9773fd551b46b47d1d93b7e464'
$branch = git branch --show-current
if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve current branch.' }
$commit = git rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve current commit.' }
$status = git status --short
if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve worktree status.' }
$changedFiles = git diff --name-status ($baseline + '..HEAD')
if ($LASTEXITCODE -ne 0) { throw 'Unable to list files changed from the integration baseline.' }

$reportPath = Join-Path $env:TEMP 'SMARTEXIT_SQUARE_FINAL_ACCEPTANCE_REPORT.txt'
$lines = @(
  'SMARTEXIT SQUARE FINAL ACCEPTANCE REPORT',
  ('Generated: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz')),
  '',
  'FINAL STATUS: NOT READY',
  ('Repository: ' + $repository),
  ('Branch: ' + $branch),
  ('Feature commit SHA: ' + $commit),
  ('Integration baseline: release/controlled-reconciliation-20261130-184522 ' + $baseline),
  ('Pre-integration checkpoint: 541415509b5fc6cb9a461b36dcc76265a4edcde4'),
  ('Working tree: ' + $(if ($status.Count -eq 0) { 'CLEAN' } else { 'MODIFIED' })),
  '',
  'FILES CREATED OR MODIFIED FROM BASELINE (git diff --name-status):',
  $(if ($changedFiles.Count) { $changedFiles } else { '(none)' }),
  '',
  'VALIDATION (actual final command outcomes):',
  '  npm run typecheck: PASS, exit 0',
  '  npm run lint: PASS, exit 0; 0 errors, 12 existing unrelated warnings',
  '  npm run build: PASS, exit 0',
  '  npm run test:exchanges: PASS, exit 0; 128 files, 887 tests, 0 failures',
  '  npm run test:social-automation: PASS, exit 0; 22 tests, 0 failures',
  '  npm run validate:migrations: PASS, exit 0; inventory valid, database state UNKNOWN',
  '',
  'REQUIREMENTS: See docs/SQUARE_ACCEPTANCE_REPORT.md for the full acceptance matrix.',
  '  Verified locally: typecheck, build, lint exit status, automated regression suites, migration inventory.',
  '  Partially implemented/unverified: database outbox semantics, Admin E2E, actual signal transitions, worker recovery.',
  '  Implemented but unverified: editable event templates, strategy/event hashtag overrides, UTC schedule persistence and worker E2E.',
  '  Not implemented: notification delivery preferences; no owner channel is configured.',
  '',
  'MIGRATION: Not applied. No database was queried; staging identity, backup, rollback and production exclusion are unverified.',
  'ADMIN UI: Routes and controls exist; authenticated browser, reload/logout persistence, and customer rejection were not E2E-tested.',
  'CHARTS:',
  '  LONG: C:\Users\91797\Ethcryptohub-square\artifacts\SQUARE_ACCEPTANCE\btcusdt-long-acceptance.png',
  '  SHORT: C:\Users\91797\Ethcryptohub-square\artifacts\SQUARE_ACCEPTANCE\ethusdt-short-acceptance.png',
  '  Both 1080 x 1080 images were opened and visually inspected. Fixture candles are real event-time-bounded OHLCV; trade levels are illustrative, not persisted SmartExit levels.',
  'WORKER: Not running against a database or staging host; no heartbeat/restart evidence.',
  'DRY-RUN PUBLISHING LATENCY: Not measured; no database-backed dry run was performed.',
  'API: Mocked text/media flows pass; no key configured, no owner eligibility check, no public post.',
  'HOSTING: No suitable independent free continuous-worker target confirmed; no deployment made.',
  '',
  'ELAPSED TIME: Total elapsed time from the original implementation is unavailable in retained session timing data.',
  'ESTIMATED REMAINING ENGINEERING TIME: 4-6 hours, excluding owner authorization, credentials and external service delays.',
  '',
  'OWNER ACTIONS REQUIRED:',
  '  1. Confirm and authorize a Staging-only database/project; approve backup, rollback and the reviewed additive migration.',
  '  2. Approve a free independent staging worker target; deploy with Auto Trigger OFF and DRY RUN enabled.',
  '  3. Configure encryption key and Square API key only through secure server/Admin configuration, never chat.',
  '  4. Verify account eligibility and explicitly approve one labeled chart test post after staging acceptance.',
  '  5. Decide owner notification destination and provide a verified trailing-event source; leave trailing toggles off otherwise.',
  '',
  'SAFETY: No secrets included. No credentials configured, public posts created, migrations applied, or production deployments made.'
)
$lines | Set-Content -Encoding UTF8 -Path $reportPath
Write-Output ('Report: ' + $reportPath)
Start-Process -FilePath 'notepad.exe' -ArgumentList $reportPath
