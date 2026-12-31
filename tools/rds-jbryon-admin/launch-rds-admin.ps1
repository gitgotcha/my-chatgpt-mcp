$ErrorActionPreference = "Stop"

$port = if ($env:RDS_ADMIN_PORT) { [int]$env:RDS_ADMIN_PORT } else { 17890 }
$url = "http://127.0.0.1:$port"

try {
  $health = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 1 -ErrorAction Stop
  if ($health -and $health.ok) {
    Start-Process $url
    exit 0
  }
} catch {
  # Not running yet; start a fresh local server below.
}

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$repositoryRoot = (Resolve-Path (Join-Path $scriptDirectory "..\..")).Path
$secretFile = Join-Path $repositoryRoot "services\rds-jbryon\.dev.vars"

if (-not (Test-Path -LiteralPath $secretFile -PathType Leaf)) {
  [Console]::Error.WriteLine("RDS-JBryon local secret file is missing.")
  exit 2
}

$secretText = [System.IO.File]::ReadAllText($secretFile)
$tokenMatch = [regex]::Match($secretText, "(?m)^RDS_TOKEN=([0-9a-f]{64})\r?$")
if (-not $tokenMatch.Success) {
  [Console]::Error.WriteLine("RDS-JBryon local secret file is malformed.")
  exit 2
}

$node = Get-Command "node.exe" -ErrorAction SilentlyContinue
if (-not $node) {
  [Console]::Error.WriteLine("Node.js was not found on PATH.")
  exit 2
}

$env:RDS_URL = "https://rds-jbryon.qiaobingyuan886.workers.dev"
$env:RDS_TOKEN = $tokenMatch.Groups[1].Value
$env:RDS_ADMIN_PORT = "$port"
if (-not $env:RDS_OUTBOX) {
  $outboxDirectory = Join-Path $env:LOCALAPPDATA "ReliableDriveSync"
  $env:RDS_OUTBOX = Join-Path $outboxDirectory "rds-jbryon-outbox.sqlite"
}

$serverScript = Join-Path $scriptDirectory "server.mjs"
Start-Process -FilePath $node.Source -ArgumentList @($serverScript) -WorkingDirectory $scriptDirectory -WindowStyle Hidden
Remove-Item Env:RDS_TOKEN -ErrorAction SilentlyContinue

for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Milliseconds 200
  try {
    $health = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 1 -ErrorAction Stop
    if ($health -and $health.ok) {
      Start-Process $url
      exit 0
    }
  } catch {
    # Wait for listener.
  }
}

[Console]::Error.WriteLine("RDS-JBryon Admin failed to start on $url.")
exit 1
