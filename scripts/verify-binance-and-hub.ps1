param(
  [switch]$OpenNotepad
)

$ErrorActionPreference = 'Stop'
$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$reportPath = Join-Path $env:TEMP "smartexit-binance-hub-diagnostics-$timestamp.txt"

$nodeScript = @'
const endpoints = [
  ['Binance exchangeInfo', 'https://fapi.binance.com/fapi/v1/exchangeInfo'],
  ['Binance ticker/24hr', 'https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=BTCUSDT'],
  ['Binance klines', 'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=15m&limit=5'],
  ['Binance premiumIndex', 'https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT'],
  ['Binance fundingRate', 'https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&limit=3'],
  ['Binance openInterest', 'https://fapi.binance.com/fapi/v1/openInterest?symbol=BTCUSDT'],
  ['Binance depth', 'https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=5'],
  ['Cloudflare Staging /_version', 'https://smartexit-cloudflare-staging.ethcryptohub2.workers.dev/_version'],
  ['Cloudflare Staging /api/health', 'https://smartexit-cloudflare-staging.ethcryptohub2.workers.dev/api/health'],
  ['AI Hub /api/v1/market-data/health', 'https://smartexit-ai-hub.vercel.app/api/v1/market-data/health'],
];

(async () => {
  for (const [label, url] of endpoints) {
    const start = Date.now();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
      const latencyMs = Date.now() - start;
      const body = await res.json().catch(() => null);
      const statusClass = res.status === 200 && body !== null
        ? 'PASS'
        : (res.status === 403 || res.status === 451 ? 'BLOCKED' : 'FAIL');
      console.log(`${statusClass} | ${label} | HTTP ${res.status} | ${latencyMs}ms | json=${body !== null}`);
    } catch (err) {
      console.log(`FAIL | ${label} | ERROR | ${Date.now() - start}ms | ${err instanceof Error ? err.message : String(err)}`);
    }
  }
})();
'@

$lines = New-Object System.Collections.Generic.List[string]
$lines.Add("SmartExit Binance + AI Hub + Cloudflare Staging Diagnostics ($timestamp)")
$lines.Add("=" * 72)
$lines.Add("")
$lines.Add("[Endpoint Checks via Node.js native fetch]")
$nodeOut = node -e $nodeScript
foreach ($l in $nodeOut) { $lines.Add([string]$l) }
$lines.Add("")

foreach ($repo in @('C:\Users\91797\SmartExit-AI-Hub-functional-staging', 'C:\Users\91797\.codex\worktrees\cfstage\Ethcryptohub')) {
  if (Test-Path $repo) {
    $lines.Add("[Git: $repo]")
    $lines.Add("Branch: " + (git -C $repo rev-parse --abbrev-ref HEAD))
    $lines.Add("Commit: " + (git -C $repo rev-parse HEAD))
    $st = git -C $repo status --short
    $lines.Add("Status: " + ($(if ($st) { ($st -join '; ') } else { 'clean' })))
    $lines.Add("")
  }
}

$lines | Set-Content -Path $reportPath -Encoding UTF8
Write-Output "REPORT_PATH=$reportPath"
Get-Content -Path $reportPath

if ($OpenNotepad) {
  Start-Process notepad.exe -ArgumentList $reportPath
}
