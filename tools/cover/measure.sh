#!/bin/sh
# Swap in the instrumented wasm, run a session, swap the pinned artifact back, verify.
set -e
cd /Users/thegt/Downloads/payback
cp /tmp/pbtools-c/scene_cover.wasm wasm_translator/scene.wasm
node /tmp/pbtools-c/session.mjs "${1:-{\"matches\":1,\"seconds\":60\}}" "${2:-/tmp/pbtools-c/hits.json}"
cp /tmp/pbtools/scene_pinned_backup.wasm wasm_translator/scene.wasm
cmp -s wasm_translator/scene.wasm /tmp/pbtools/scene_pinned_backup.wasm && echo "RESTORED IDENTICAL_TO_PINNED" || echo "RESTORE FAILED"
