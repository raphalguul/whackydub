# Cloudflare cleanup script — simulates a first-time wizard run
# Safe to run repeatedly (idempotent)
#
# Credentials are NEVER stored in this file (it is tracked in git). They are read
# from cloudflare-config.json, which is gitignored, unless passed explicitly.

param(
  [string]$ApiToken = "",
  [string]$AccountId = "",
  [string]$ZoneName = "whacky.win"
)

if (-not $ApiToken -or -not $AccountId) {
  $cfgPath = Join-Path (Split-Path -Parent $PSScriptRoot) "cloudflare-config.json"
  if (-not (Test-Path $cfgPath)) {
    throw "No -ApiToken/-AccountId supplied and cloudflare-config.json not found at $cfgPath"
  }
  $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
  if (-not $ApiToken) { $ApiToken = $cfg.ApiToken }
  if (-not $AccountId) { $AccountId = $cfg.AccountId }
  if (-not $ApiToken -or -not $AccountId) {
    throw "cloudflare-config.json is missing ApiToken or AccountId"
  }
}

$headers = @{ "Authorization" = "Bearer $ApiToken"; "Content-Type" = "application/json" }

function Invoke-CfApi {
  param([string]$Method, [string]$Uri, $Body = $null)
  try {
    $params = @{ Uri = $Uri; Headers = $headers; Method = $Method }
    if ($Body) { $params.Body = $Body }
    return Invoke-RestMethod @params
  } catch {
    $err = $_.ErrorDetails.Message
    if ($err) {
      try { return ($err | ConvertFrom-Json) } catch {}
    }
    return @{ success = $false; errors = @(@{ message = $_.Exception.Message }) }
  }
}

function Invoke-CfGet  { param([string]$Path) Invoke-CfApi "GET"  "https://api.cloudflare.com/client/v4/$Path" }
function Invoke-CfDel  { param([string]$Path) Invoke-CfApi "DELETE" "https://api.cloudflare.com/client/v4/$Path" }
function Invoke-CfPost { param([string]$Path, $Body) Invoke-CfApi "POST" "https://api.cloudflare.com/client/v4/$Path" ($Body | ConvertTo-Json -Depth 10) }

function Show-Result {
  param([string]$Label, $Response)
  if ($Response.success) {
    Write-Host "  [OK] $Label" -ForegroundColor Green
  } else {
    $msg = ($Response.errors | ForEach-Object { $_.message }) -join "; "
    Write-Host "  [--] $Label — $msg" -ForegroundColor DarkGray
  }
}

Write-Host ""
Write-Host "=== Cloudflare Cleanup for $ZoneName ===" -ForegroundColor Cyan
Write-Host ""

# --- Get Zone ID ---
Write-Host "Looking up zone $ZoneName..." -ForegroundColor Yellow
$zoneRes = Invoke-CfGet "zones?name=$ZoneName"
$zone = ($zoneRes.result | Where-Object { $_.name -eq $ZoneName }) | Select-Object -First 1
if (-not $zone) {
  Write-Host "  Zone $ZoneName not found. Nothing to clean." -ForegroundColor Red
  exit 0
}
$zoneId = $zone.id
Write-Host "  Zone ID: $zoneId" -ForegroundColor DarkGray
Write-Host ""

# --- Delete DNS records ---
Write-Host "Deleting DNS records..." -ForegroundColor Yellow
$dnsRes = Invoke-CfGet "zones/$zoneId/dns_records?per_page=100"
$records = @($dnsRes.result | Where-Object { $_.name -eq $ZoneName -or $_.name -eq "tunnel.$ZoneName" })
foreach ($rec in $records) {
  $del = Invoke-CfDel "zones/$zoneId/dns_records/$($rec.id)"
  Show-Result "$($rec.type) $($rec.name) -> $($rec.content)" $del
}
if ($records.Count -eq 0) { Write-Host "  (none found)" -ForegroundColor DarkGray }
Write-Host ""

# --- Delete Workers routes ---
Write-Host "Deleting Workers routes..." -ForegroundColor Yellow
$routeRes = Invoke-CfGet "zones/$zoneId/workers/routes"
$routes = @($routeRes.result | Where-Object { $_.pattern -like "*$ZoneName*" })
foreach ($route in $routes) {
  $del = Invoke-CfDel "zones/$zoneId/workers/routes/$($route.id)"
  Show-Result "Route $($route.pattern) -> $($route.script)" $del
}
if ($routes.Count -eq 0) { Write-Host "  (none found)" -ForegroundColor DarkGray }
Write-Host ""

# --- Delete Worker scripts ---
Write-Host "Deleting Worker scripts..." -ForegroundColor Yellow
$scriptsRes = Invoke-CfGet "accounts/$AccountId/workers/scripts"
foreach ($script in ($scriptsRes.result | Where-Object { $_.id -eq 'whackydub' })) {
  $del = Invoke-CfDel "accounts/$AccountId/workers/scripts/$($script.id)"
  Show-Result "Script $($script.id)" $del
}
if (($scriptsRes.result | Measure-Object).Count -eq 0) { Write-Host "  (none found)" -ForegroundColor DarkGray }
Write-Host ""

# --- Delete D1 database ---
Write-Host "Deleting D1 database..." -ForegroundColor Yellow
$d1Id = "749327f2-6752-4400-9589-2e4e11404944"
$d1Del = Invoke-CfDel "accounts/$AccountId/d1/database/$d1Id"
Show-Result "D1 database $d1Id" $d1Del

# Fallback: clear rows if DB deletion failed
if (-not $d1Del.success) {
  Write-Host "  Falling back to clearing table rows..." -ForegroundColor DarkGray
  $d1Clear = Invoke-CfPost "accounts/$AccountId/d1/database/$d1Id/query" @{ sql = "DELETE FROM tunnel_config" }
  Show-Result "DELETE FROM tunnel_config" $d1Clear
}
Write-Host ""

# --- Delete tunnel ---
Write-Host "Deleting cloudflared tunnel..." -ForegroundColor Yellow
$tunnelResult = cloudflared tunnel delete -f whacky-dub 2>&1
$tunnelOut = ($tunnelResult | Out-String).Trim()
if ($tunnelOut -match "not found" -or $tunnelOut -match "No tunnel") {
  Write-Host "  [--] Tunnel 'whacky-dub' not found" -ForegroundColor DarkGray
} elseif ($tunnelOut -match "deleted|success" -or $LASTEXITCODE -eq 0) {
  Write-Host "  [OK] Tunnel 'whacky-dub' deleted" -ForegroundColor Green
} else {
  Write-Host "  [--] $tunnelOut" -ForegroundColor DarkGray
}
Write-Host ""

# --- Clean local cloudflared config ---
Write-Host "Cleaning local cloudflared config..." -ForegroundColor Yellow
$cloudflaredDir = "$env:USERPROFILE\.cloudflared"
$credFiles = Get-ChildItem "$cloudflaredDir\*.json" -ErrorAction SilentlyContinue
$certFile = Get-Item "$cloudflaredDir\cert.pem" -ErrorAction SilentlyContinue

foreach ($f in $credFiles) {
  Remove-Item $f.FullName -Force
  Write-Host "  [OK] Deleted $($f.Name)" -ForegroundColor Green
}
if ($certFile) {
  Remove-Item $certFile.FullName -Force
  Write-Host "  [OK] Deleted cert.pem" -ForegroundColor Green
}

$configPath = "$cloudflaredDir\config.yml"
if (Test-Path $configPath) {
  Remove-Item $configPath -Force
  Write-Host "  [OK] Deleted config.yml" -ForegroundColor Green
}
Write-Host ""

# --- Clean cloudflare-config.json files ---
Write-Host "Cleaning cloudflare-config.json files..." -ForegroundColor Yellow
$configs = @(
  "$env:APPDATA\whacky-dub\cloudflare-config.json"
)
foreach ($cfg in $configs) {
  if (Test-Path $cfg) {
    $empty = @{ } | ConvertTo-Json
    Set-Content -Path $cfg -Value $empty -Force
    Write-Host "  [OK] Cleared $cfg" -ForegroundColor Green
  } else {
    Write-Host "  [--] Not found: $cfg" -ForegroundColor DarkGray
  }
}
Write-Host ""

Write-Host "=== Cleanup complete ===" -ForegroundColor Cyan
Write-Host "You can now run the setup wizard from scratch." -ForegroundColor Cyan
Write-Host ""
