#!/bin/sh
# Run an instrumented session, then restore the exact pinned scene and manifest
# on success, failure, or interruption. The repository launcher opts into the
# diagnostic runtime explicitly; normal launchers never receive that bypass.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

COVER_WASM="${PB_COVER_WASM:-tools/cover/.out/scene_cover.wasm}"
[ -f "$COVER_WASM" ] || { echo "missing instrumented scene: $COVER_WASM" >&2; exit 1; }
[ -f wasm_translator/scene.wasm ] || { echo "missing pinned scene" >&2; exit 1; }
[ -f wasm_translator/scene_manifest.json ] || { echo "missing pinned scene manifest" >&2; exit 1; }

BACKUP="$(mktemp -d "${TMPDIR:-/tmp}/pb_cover_restore.XXXXXX")"
cp wasm_translator/scene.wasm "$BACKUP/scene.wasm"
cp wasm_translator/scene_manifest.json "$BACKUP/scene_manifest.json"

restore() {
    status=$?
    trap - EXIT INT TERM
    set +e
    cp "$BACKUP/scene.wasm" wasm_translator/scene.wasm
    cp "$BACKUP/scene_manifest.json" wasm_translator/scene_manifest.json
    cmp -s wasm_translator/scene.wasm "$BACKUP/scene.wasm"
    wasm_ok=$?
    cmp -s wasm_translator/scene_manifest.json "$BACKUP/scene_manifest.json"
    manifest_ok=$?
    rm -rf "$BACKUP"
    if [ "$wasm_ok" -ne 0 ] || [ "$manifest_ok" -ne 0 ]; then
        echo "RESTORE FAILED" >&2
        exit 1
    fi
    echo "RESTORED IDENTICAL_TO_PINNED"
    exit "$status"
}
trap restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cp "$COVER_WASM" wasm_translator/scene.wasm
node tools/cover/session.mjs "${1:-{\"matches\":1,\"seconds\":60}}" \
    "${2:-tools/cover/.out/hits.json}"
