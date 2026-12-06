<#
Runs the LHC Digital Twin v1 simulator delivered by the LHC side (python -m digital_twin.mock, http://127.0.0.1:8765).
The zip is third-party: it is extracted to .runtime/lhc-simulator (gitignored) with its own venv and never copied into the repo.
Token files are created by the simulator in a temp directory (paths printed below, deleted on exit); never commit or print their contents.
  ./scripts/lhc-simulator.ps1 [-Zip <path to LHC-Digital-Twin-v1.zip>] [-Python <python 3.10-3.13>] [-Refresh]
#>
param(
    [string]$Zip = $(if ($env:LHC_SIMULATOR_ZIP) { $env:LHC_SIMULATOR_ZIP } else { Join-Path $PSScriptRoot "..\docs\LHC-Digital-Twin-v1.zip" }),
    [string]$Python = "",
    [switch]$Refresh
)
$ErrorActionPreference = "Stop"
$root = Join-Path (Resolve-Path (Join-Path $PSScriptRoot "..")) ".runtime\lhc-simulator"
$package = Join-Path $root "package"
$venv = Join-Path $root "venv"
if (-not (Test-Path $Zip)) { throw "Simulator zip not found: $Zip (pass -Zip or set LHC_SIMULATOR_ZIP)" }
New-Item -ItemType Directory -Force $root | Out-Null
if ($Refresh -or -not (Test-Path (Join-Path $package "digital_twin\mock.py"))) {
    if (Test-Path $package) { Remove-Item -Recurse -Force $package -Confirm:$false }
    Expand-Archive -Path $Zip -DestinationPath $package -Force
}
$venvPython = Join-Path $venv "Scripts\python.exe"
if (-not (Test-Path $venvPython)) {
    if ($Python) { & $Python -m venv $venv }
    elseif (Get-Command py -ErrorAction SilentlyContinue) {
        $installed = & py -0 | Out-String
        $picked = "3.13", "3.12", "3.11", "3.10" | Where-Object { $installed -match [regex]::Escape($_) + "\b" } | Select-Object -First 1
        if ($picked) { & py "-$picked" -m venv $venv } else { & python -m venv $venv }
    } else { & python -m venv $venv }
    if ($LASTEXITCODE -ne 0) { throw "Could not create the simulator venv" }
}
$marker = Join-Path $venv "lhc-simulator.installed"
if (-not (Test-Path $marker)) {
    & $venvPython -m pip install --disable-pip-version-check -q "Django>=5.2,<5.3" "requests>=2.32,<3"
    if ($LASTEXITCODE -ne 0) { throw "pip install failed" }
    New-Item -ItemType File $marker | Out-Null
}
Write-Host "LHC simulator: http://127.0.0.1:8765/  API base: http://127.0.0.1:8765/api/digital-twin/v1"
Write-Host "Token files are printed below ('demo' = all scopes, 'limited' = no snapshot -> 403); valid 1 h, removed on exit. Ctrl+C stops."
Write-Host "Client check (second terminal): `$env:LHC_API_BASE_URL='http://127.0.0.1:8765/api/digital-twin/v1'; `$env:LHC_TOKEN_FILE='<demo token file>'; & '$venvPython' '$package\docs\digital-twin\client.py'"
Push-Location $package
try { & $venvPython -m digital_twin.mock } finally { Pop-Location }
