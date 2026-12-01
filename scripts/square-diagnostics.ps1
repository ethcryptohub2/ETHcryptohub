$reportPath = Join-Path $env:TEMP 'SMARTEXIT_SQUARE_IMPLEMENTATION_REPORT.txt'
$lines = @(
  'SMARTEXIT Square Implementation Diagnostic',
  ('Generated: ' + (Get-Date -Format 'o')),
  ('Repository: ' + (git rev-parse --show-toplevel)),
  ('Branch: ' + (git branch --show-current)),
  ('Commit: ' + (git rev-parse HEAD)),
  ('Status: ' + ((git status --porcelain) -join '; ')),
  'Public posting: DISABLED',
  'Migration application: NOT PERFORMED',
  'API key: NOT CONFIGURED OR PRINTED',
  'Sample chart files:',
  '  artifacts/SQUARE_ACCEPTANCE/square-long-sample.png',
  '  artifacts/SQUARE_ACCEPTANCE/square-short-sample.png'
)
$lines | Set-Content -Encoding UTF8 $reportPath
Start-Process notepad.exe -ArgumentList $reportPath
