#!/usr/bin/env bash
# Runs the LHC Digital Twin v1 simulator delivered by the LHC side (python -m digital_twin.mock, http://127.0.0.1:8765).
# The zip is third-party: extracted to .runtime/lhc-simulator (gitignored) with its own venv, never copied into the repo.
# Token files are created by the simulator in a temp dir (paths printed below, deleted on exit); never commit or print their contents.
#   scripts/lhc-simulator.sh [path/to/LHC-Digital-Twin-v1.zip]   (REFRESH=1 re-extracts, PYTHON=python3.12 picks the interpreter)
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
zip="${1:-${LHC_SIMULATOR_ZIP:-$repo/docs/LHC-Digital-Twin-v1.zip}}"
root="$repo/.runtime/lhc-simulator"; package="$root/package"; venv="$root/venv"
[ -f "$zip" ] || { echo "Simulator zip not found: $zip (pass it as the first argument or set LHC_SIMULATOR_ZIP)" >&2; exit 1; }
mkdir -p "$root"
if [ "${REFRESH:-0}" = 1 ] || [ ! -f "$package/digital_twin/mock.py" ]; then
  rm -rf "$package"; mkdir -p "$package"
  if command -v unzip >/dev/null; then unzip -q -o "$zip" -d "$package"; else python3 -m zipfile -e "$zip" "$package"; fi
fi
if [ ! -d "$venv" ]; then
  py="${PYTHON:-}"
  if [ -z "$py" ]; then for c in python3.13 python3.12 python3.11 python3.10 python3 python; do command -v "$c" >/dev/null && { py="$c"; break; }; done; fi
  "$py" -m venv "$venv"
fi
vpy="$venv/bin/python"; [ -x "$vpy" ] || vpy="$venv/Scripts/python.exe"
if [ ! -f "$venv/lhc-simulator.installed" ]; then
  "$vpy" -m pip install --disable-pip-version-check -q 'Django>=5.2,<5.3' 'requests>=2.32,<3'
  touch "$venv/lhc-simulator.installed"
fi
echo "LHC simulator: http://127.0.0.1:8765/  API base: http://127.0.0.1:8765/api/digital-twin/v1"
echo "Token files are printed below ('demo' = all scopes, 'limited' = no snapshot -> 403); valid 1 h, removed on exit. Ctrl+C stops."
echo "Client check (second terminal): LHC_API_BASE_URL=http://127.0.0.1:8765/api/digital-twin/v1 LHC_TOKEN_FILE=<demo token file> $vpy $package/docs/digital-twin/client.py"
cd "$package"
exec "$vpy" -m digital_twin.mock
