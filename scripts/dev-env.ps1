# Project-local development environment for the current PowerShell session (no global changes).
# Usage:  . .\scripts\dev-env.ps1
#  - puts a project-local pnpm shim (Corepack) first on PATH, so Turborepo can find pnpm;
#  - disables anonymous telemetry of Turborepo and Next.js;
#  - keeps Playwright browsers inside node_modules.
$repo = Split-Path -Parent $PSScriptRoot
$shimDir = Join-Path $repo '.tools\bin'
if (-not (Test-Path (Join-Path $shimDir 'pnpm.cmd'))) {
  New-Item -ItemType Directory -Force $shimDir | Out-Null
  corepack enable --install-directory $shimDir pnpm
}
if (-not ($env:PATH -split ';' | Where-Object { $_ -eq $shimDir })) {
  $env:PATH = "$shimDir;$env:PATH"
}
$env:TURBO_TELEMETRY_DISABLED = '1'
$env:DO_NOT_TRACK = '1'
$env:NEXT_TELEMETRY_DISABLED = '1'
$env:PLAYWRIGHT_BROWSERS_PATH = '0'
Write-Output "dev-env ready: pnpm $(pnpm --version) from $shimDir; telemetry disabled"
