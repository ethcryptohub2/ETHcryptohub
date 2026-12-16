param(
  [ValidateSet('start-once', 'status', 'diagnostics')]
  [string]$Action = 'diagnostics'
)

$ErrorActionPreference = 'Stop'
$aiHubDir = 'C:\Users\91797\SmartExit-AI-Hub-functional-staging'
$cfDir = 'C:\Users\91797\.codex\worktrees\cfstage\Ethcryptohub'

switch ($Action) {
  'start-once' {
    Push-Location $aiHubDir
    try { npm run market-data:bridge -- --once } finally { Pop-Location }
  }
  'status' {
    try {
      $res = Invoke-RestMethod -Uri 'http://127.0.0.1:8788/health' -TimeoutSec 3
      $res | ConvertTo-Json -Depth 4
    } catch {
      Write-Output 'Bridge daemon not listening on 127.0.0.1:8788 (use npm run market-data:bridge in AI Hub to start continuously).'
    }
  }
  'diagnostics' {
    & (Join-Path $cfDir 'scripts\verify-binance-and-hub.ps1') -OpenNotepad
  }
}
