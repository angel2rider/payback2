#!/usr/bin/env bash
# One-shot: regenerate the PLT/GOT symbol map, then run all bridge checks.
set -euo pipefail
cd "$(dirname "$0")"
python3 make_symbol_map.py --so ../web/engine/libpayback2.so --out symbol_map.json
node validate_bridges.mjs
