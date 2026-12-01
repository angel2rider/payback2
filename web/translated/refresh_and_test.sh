#!/usr/bin/env bash
# Build, deploy (loopback only) and smoke-test the statically translated
# Payback 2 browser scene.
#
# The HTTP root is the REPOSITORY ROOT, not web/. That is deliberate:
#   /web/translated/index.html          -> the static runner page
#   /wasm_translator/scene.wasm         -> translated engine module
#   /wasm_translator/scene_runtime.mjs  -> runtime API consumed by run_v2.mjs
#   /wasm_translator/{symbol,alias}_map.json, asset_manifest.json
#   /web/engine/libpayback2.so, /web/assets/...
# serve the relative imports from run_v2.mjs without copying or duplicating
# artifacts into web/translated/ (no stale lifecycle.wasm / symbol_map copies).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${PB_STATIC_PORT:-0}"
SCRATCH="${PB_SCRATCH_DIR:-}"
if [[ -z "$SCRATCH" ]]; then
  SCRATCH_ROOT="${TMPDIR:-/tmp}/opencode"
  mkdir -p "$SCRATCH_ROOT"
  SCRATCH="$(mktemp -d "$SCRATCH_ROOT/payback-static.XXXXXX")"
fi
mkdir -p "$SCRATCH" "$SCRATCH/refs" "$SCRATCH/shots"
SCRATCH="$(cd "$SCRATCH" && pwd)"

# Only frames from the approved native captures may prove a named guest state.
# Sources are supplied via env, never hardcoded, and recorded in a manifest
# that acceptance.mjs enforces (stale/unapproved PNGs are rejected, not matched).
REF_TSV="$SCRATCH/refs/reference_sources.tsv"
: > "$REF_TSV"
# kind is native-capture (a frame from a real ANGLE capture directory with its
# own native.log) or explicit-supplied (user-named reference). Provenance is
# grounded in the capture and a SHA-256, never in a scratch pathname alone.
stage_ref() {
  local src="$1" file="$2" kind="${3:-native-capture}" label="${4:-$2}"
  [[ -f "$src" ]] || return 0
  cp -f "$src" "$SCRATCH/refs/$file.png"
  printf '%s\t%s\t%s\t%s\n' "$file" "$src" "$kind" "$label" >> "$REF_TSV"
}
MATCH_DIR="${PB_MATCH_REFERENCE_DIR:-}"
INPUT_DIR="${PB_INPUT_REFERENCE_DIR:-}"
STEER_DIR="${PB_STEERING_REFERENCE_DIR:-}"
CONTROL_DIR="${PB_CONTROL_REFERENCE_DIR:-}"
DRAG_DIR="${PB_CONTROLS_DRAG_DIR:-}"
stage_ref "$MATCH_DIR/frame_000250.png" welcome_back
stage_ref "$MATCH_DIR/frame_000375.png" play_submenu_transition native-capture play_submenu
stage_ref "$INPUT_DIR/frame_000500.png" play_submenu_clean native-capture play_submenu
stage_ref "$MATCH_DIR/frame_000500.png" campaign_list
stage_ref "$MATCH_DIR/frame_000625.png" mission_list_0625 native-capture mission_list
stage_ref "$MATCH_DIR/frame_000750.png" mission_list_0750 native-capture mission_list
stage_ref "$MATCH_DIR/frame_000875.png" brawl_match
stage_ref "$MATCH_DIR/frame_001000.png" how_to_play_match native-capture how_to_play
# Clean post-Welcome-dismiss main menu: native input-reference frame 375
# (PLAY / CUSTOMISE / OPTIONS / EXTRAS / HELP), or an explicit user supply.
stage_ref "$INPUT_DIR/frame_000375.png" main_menu
stage_ref "${PB_MAIN_MENU_REFERENCE:-}" main_menu_supplied explicit-supplied main_menu
stage_ref "${PB_HOW_TO_PLAY_REFERENCE:-}" how_to_play_supplied explicit-supplied how_to_play
# Steering/control raw frames are top-down RGBA with a small ASCII header
# (port/src/egl_shim.c:1433-34 GL_RGBA; rows flipped at 1597-1635).
python3 - "$STEER_DIR" "$CONTROL_DIR" "$SCRATCH/refs" "$REF_TSV" "$DRAG_DIR" <<'PY' || true
import os, sys
try:
    from PIL import Image
except Exception:
    sys.exit(0)
steer, control, dst, tsv = sys.argv[1:5]
drag = sys.argv[5] if len(sys.argv) > 5 else ""
def decode(raw, name, src_dir, label=None):
    path = os.path.join(src_dir, raw)
    if not os.path.isfile(path):
        return
    data = open(path, "rb").read()
    header_end = data.index(b"\n") + 1
    width, height, _ = map(int, data[:header_end - 1].decode().split())
    Image.frombytes("RGBA", (width, height), data[header_end:], "raw", "RGBA") \
        .convert("RGB").resize((640, 360)).save(os.path.join(dst, name + ".png"))
    with open(tsv, "a") as f:
        f.write(f"{name}\t{path}\tnative-capture\t{label or name}\n")
if steer:
    decode("frame_001600.raw", "live_hud", steer)
    # Same snowy Brawl tank/minimap/HUD family; steering response is proven by
    # region change above idle, not by inventing a second visual state label.
    decode("frame_001680.raw", "steered_hud", steer, "live_hud")
if control:
    # Complete HOW TO PLAY panel (match frame 1000 shows only the title).
    decode("frame_001200.raw", "how_to_play", control)
    # Native two-drag run: TANK CONTROLS is a distinct panel still visible at
    # frames 1500-1600 and dismissed during the first drag, not HOW TO PLAY.
    # Its raw frames live in payback-controls (PB_CONTROLS_DRAG_DIR).
    for src_dir in ((drag,) if drag else (control,)):
        decode("frame_001500.raw", "tank_controls_1500", src_dir, "tank_controls")
        decode("frame_001600.raw", "tank_controls_1600", src_dir, "tank_controls")
PY
# Never delete other files in a user-supplied PB_SCRATCH_DIR: stale PNGs are
# simply ignored by the provenance manifest enforced in acceptance.mjs.
python3 - "$REF_TSV" "$SCRATCH/refs/reference_sources.json" "$SCRATCH/refs" <<'PY'
import hashlib, json, os, sys
tsv, out, dst = sys.argv[1:4]
sources = {}
for line in open(tsv):
    name, source, kind, label = line.rstrip("\n").split("\t", 3)
    if not os.path.isfile(source):
        continue
    staged = os.path.join(dst, name + ".png")
    if not os.path.isfile(staged):
        continue
    sources[name] = {
        "source": os.path.abspath(source),
        "sourceSha256": hashlib.sha256(open(source, "rb").read()).hexdigest(),
        "stagedSha256": hashlib.sha256(open(staged, "rb").read()).hexdigest(),
        "kind": kind,
        "label": label,
        "nativeLog": os.path.isfile(os.path.join(os.path.dirname(source), "native.log")),
    }
json.dump(sources, open(out, "w"), indent=2, sort_keys=True)
print(f"[refs] provenanced manifest: {', '.join(sorted(sources)) or 'NONE'}")
PY

BUILD_SCRIPT="$ROOT/wasm_translator/build_scene.py"
BUILD_LOG="$SCRATCH/build.log"
SCENE="$ROOT/wasm_translator/scene.wasm"

echo "[build] repo root: $ROOT"
echo "[build] scratch:   $SCRATCH"

# Deterministic build: invoke build_scene.py with no --out so its declared
# default output (wasm_translator/scene.wasm) is what the browser fetches.
if [[ "${PB_STATIC_SKIP_BUILD:-0}" == "1" ]]; then
  echo "[build] PB_STATIC_SKIP_BUILD=1: reusing existing scene.wasm" | tee "$BUILD_LOG"
elif [[ -f "$BUILD_SCRIPT" ]]; then
  echo "[build] running wasm_translator/build_scene.py (default output)"
  ( cd "$ROOT" && python3 wasm_translator/build_scene.py ) 2>&1 | tee "$BUILD_LOG"
else
  echo "[build] WARNING: $BUILD_SCRIPT is not present yet." | tee "$BUILD_LOG"
  echo "[build] Interim: using existing $SCENE (no regeneration)." | tee -a "$BUILD_LOG"
fi

if [[ ! -f "$SCENE" ]]; then
  echo "[build] FATAL: $SCENE is missing; cannot run the static scene." >&2
  exit 1
fi
SHASUM="$(shasum -a 256 "$SCENE" | awk '{print $1}')"
echo "[build] scene.wasm sha256=$SHASUM size=$(wc -c < "$SCENE")" | tee -a "$BUILD_LOG"
EXPECTED_SHA="$(printf '%s' "${PB_EXPECTED_SHA:-$SHASUM}" | tr '[:upper:]' '[:lower:]')"
if [[ "$EXPECTED_SHA" != "$SHASUM" ]]; then
  echo "[build] scene.wasm SHA mismatch: expected=$EXPECTED_SHA measured=$SHASUM" >&2
  exit 1
fi
NODE_REPORT="${PB_SCENE_BOOT_REPORT:-$SCRATCH/boot.json}"
if [[ -z "${PB_SCENE_BOOT_REPORT:-}" ]]; then
  echo "[build] validating the scene in strict Node"
  if ! PB_SCENE_WASM="$SCENE" PB_SCENE_BOOT_REPORT="$NODE_REPORT" \
    node "$ROOT/wasm_translator/validate_scene_boot.mjs" >"$SCRATCH/node.log" 2>&1; then
    echo "[build] strict Node validation failed; see $SCRATCH/node.log" >&2
    exit 1
  fi
fi
echo "[build] strict Node evidence: $NODE_REPORT"
# Reject an incomplete, failed, or stale report before starting the owned
# server. Pin the runtime and manifest from the same Node run as the Wasm.
NODE_PARAMS="$(python3 - "$NODE_REPORT" "$ROOT/wasm_translator" "$EXPECTED_SHA" <<'PY'
import hashlib
import json
import sys
from pathlib import Path

report_path, translator, expected_wasm = sys.argv[1:]
translator = Path(translator)
try:
    with open(report_path) as file:
        report = json.load(file)
    checks = report["checks"]
    if (report["passed"] is not True or report.get("firstFailure") or
        len(checks) != 15 or any(check["ok"] is not True for check in checks)):
        raise ValueError("strict boot did not pass all 15 checks")
    wasm, runtime, assets = report["artifact"], report["runtime"], report["assets"]
    if wasm["sha256"] != expected_wasm or wasm["bytes"] != (translator / "scene.wasm").stat().st_size:
        raise ValueError("scene.wasm differs from the strict report")
    runtime_source = (translator / "scene_runtime.mjs").read_bytes()
    runtime_sha = hashlib.sha256(runtime_source).hexdigest()
    if runtime["sha256"] != runtime_sha or runtime["bytes"] != len(runtime_source):
        raise ValueError("scene_runtime.mjs differs from the strict report")
    manifest_sha = hashlib.sha256((translator / "asset_manifest.json").read_bytes()).hexdigest()
    if assets["manifestSha256"] != manifest_sha or assets["declared"] != 841 or assets["loaded"] != 841:
        raise ValueError("the 841-asset manifest differs from the strict report")
except (KeyError, TypeError, OSError, ValueError) as error:
    sys.exit(f"[build] invalid strict Node report {report_path}: {error}")

sys.stdout.write(f"&expectedRuntimeSha256={runtime_sha}&expectedManifestSha256={manifest_sha}")
PY
)"

# --- Deploy: owned loopback server from the repo root ---
cd "$ROOT"
HTTP_LOG="$SCRATCH/http.log"
: > "$HTTP_LOG"
python3 -u -m http.server "$PORT" --bind 127.0.0.1 >"$HTTP_LOG" 2>&1 &
SERVER=$!
cleanup() { kill "$SERVER" 2>/dev/null || true; wait "$SERVER" 2>/dev/null || true; }
trap cleanup EXIT

# Read the port from our server after it binds. A successful request to a
# pre-existing server on the requested port would not establish ownership.
BOUND_PORT=""
for _ in $(seq 1 30); do
  if ! kill -0 "$SERVER" 2>/dev/null; then break; fi
  BOUND_PORT="$(sed -n 's/^Serving HTTP on 127\.0\.0\.1 port \([0-9][0-9]*\) .*/\1/p' "$HTTP_LOG")"
  if [[ -n "$BOUND_PORT" ]]; then break; fi
  sleep 0.2
done
if [[ -z "$BOUND_PORT" ]] || ! kill -0 "$SERVER" 2>/dev/null; then
  echo "[test] owned server did not start (requested port $PORT); see $HTTP_LOG" >&2
  exit 1
fi

# --- Acceptance harness (Puppeteer driver is env-driven, never hardcoded) ---
# The page receives the measured SHA so the launcher itself refuses a stale
# artifact; the harness independently re-checks the served bytes/config/ABI.
STATIC_URL="http://127.0.0.1:$BOUND_PORT/web/translated/index.html?expectedSha256=$EXPECTED_SHA$NODE_PARAMS"
echo "[test] acceptance harness -> $STATIC_URL"
set +e
PB_SCRATCH_DIR="$SCRATCH" \
PB_STATIC_URL="$STATIC_URL" \
PB_SCENE_SHA256="$EXPECTED_SHA" \
PB_SCENE_BOOT_REPORT="$NODE_REPORT" \
node "$ROOT/web/translated/acceptance.mjs" "$@"
STATUS=$?
set -e
# A run that spans an artifact replacement is never usable, even if Chrome
# happened to report a clean route before the swap.
AFTER_SHA="$(shasum -a 256 "$SCENE" | awk '{print $1}')"
if [[ "$AFTER_SHA" != "$SHASUM" ]]; then
  echo "[build] FATAL: artifact changed during acceptance: $SHASUM -> $AFTER_SHA" >&2
  STATUS=1
fi
exit "$STATUS"
