param(
  [switch]$Dir
)

$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$pkgPath = Join-Path $root "package.json"
$distDir = Join-Path $root "dist-electron"
$builder = Join-Path $root "node_modules\.bin\electron-builder.cmd"

# --- Show current + latest existing versions --------------------------------
$pkgRaw = Get-Content -LiteralPath $pkgPath -Raw
$pkg = $pkgRaw | ConvertFrom-Json
$current = $pkg.version

$latest = $null
if (Test-Path -LiteralPath $distDir) {
  $versions = Get-ChildItem -LiteralPath $distDir -Filter "WhackyDub-Setup-*.exe" -File |
    ForEach-Object {
      if ($_.Name -match 'Setup-(\d+\.\d+\.\d+)\.exe') { $Matches[1] }
    } | Sort-Object -Property { [version]$_ } -Descending
  if ($versions) { $latest = $versions[0] }
}

Write-Host ""
Write-Host "Current version (package.json): $current" -ForegroundColor Cyan
if ($latest) {
  Write-Host "Latest existing build:          $latest" -ForegroundColor Green
} else {
  Write-Host "Latest existing build:          none" -ForegroundColor Yellow
}
Write-Host ""

# --- Prompt for new version (Enter = keep current) --------------------------
$new = $null
while ($true) {
  $input = Read-Host "Enter new version (Enter = keep $current)"
  if ([string]::IsNullOrWhiteSpace($input)) { $new = $current; break }
  if ($input -match '^\d+\.\d+\.\d+$') { $new = $input; break }
  Write-Host "Invalid version. Use the form X.Y.Z (e.g. 0.2.5)." -ForegroundColor Red
}

# --- Auto-update package.json if changed -------------------------------------
if ($new -ne $current) {
  # Target only the "version" line, preserving all other formatting exactly.
  $esc = [regex]::Escape($current)
  $newRaw = $pkgRaw -replace "(?m)(^\s*""version""\s*:\s*"")$esc("")", "`${1}$new`${2}"
  if ($newRaw -ceq $pkgRaw) {
    throw "Could not locate version field in package.json"
  }
  [System.IO.File]::WriteAllText($pkgPath, $newRaw, [System.Text.UTF8Encoding]::new($false))
  Write-Host "package.json version updated: $current -> $new" -ForegroundColor Green
} else {
  Write-Host "Using current version: $new" -ForegroundColor Green
}
Write-Host ""

# --- Build -------------------------------------------------------------------
Write-Host "Running electron-builder..." -ForegroundColor Cyan
if ($Dir) {
  & $builder --win --dir
} else {
  & $builder --win
}
exit $LASTEXITCODE
