#!/usr/bin/env bash
# Play Payback 2 natively on Apple Silicon using the real ARM64 engine binary.
# No browser, no WASM, no Unicorn: this executes libpayback2.so directly via
# port/pbnative with ANGLE (Metal) rendering and native mouse/keyboard input.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PB_ASSETS="${PB_ASSETS:-$ROOT/web/assets}"
export PB_DATA_DIR="${PB_DATA_DIR:-$ROOT/save_native}"
mkdir -p "$PB_DATA_DIR"

SO="${1:-$ROOT/web/engine/libpayback2.so}"
if [[ ! -f "$SO" ]]; then
  echo "Engine binary not found: $SO" >&2
  exit 1
fi
if [[ ! -d "$PB_ASSETS/Data" ]]; then
  echo "Assets not found under $PB_ASSETS (expected Data/...)" >&2
  exit 1
fi

make -s -C "$ROOT/port" pbnative

echo "Starting Payback 2 (native ARM64 / ANGLE)..."
echo "Assets: $PB_ASSETS"
echo "Engine: $SO"
echo "Click PLAY. In a match, press F8 to capture the mouse. WASD or arrows to move, hold right-click to aim, left-click to fire."
echo "Press Escape to release capture. Close the window or press Cmd+Q to quit."
exec "$ROOT/port/pbnative" "$SO" engine
