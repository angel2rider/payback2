#!/usr/bin/env bash
# Rebuild all translated WASM modules and run their correctness checks.
set -euo pipefail
cd "$(dirname "$0")"
python3 make_test_fixtures.py
if [[ ! -f symbol_map.json ]]; then
  python3 make_symbol_map.py
fi
if [[ ! -f asset_manifest.json && -d ../web/assets ]]; then
  python3 assets_manifest.py
fi
python3 translate.py --address 0xe4f5c --count 6 --out demo.wasm
node validate.mjs
python3 translate.py --address 0xe65b8 --count 6 --out epilogue.wasm
node validate2.mjs
python3 translate.py --address 0x128588 --count 6 --out csel.wasm
node validate3.mjs
python3 translate.py --address 0xe4e6c --count 6 --out branch.wasm
node validate4.mjs
python3 translate.py --file loop.bin --address 0x1000 --count 4 --out loop.wasm
timeout 10 node validate5.mjs
python3 translate_calls.py --file callfuncs.bin --func 0:4 --func 32:2 --out calls.wasm
node validate6.mjs
python3 translate.py --file fpfunc.bin --address 0 --count 4 --out fpfunc.wasm
node validate7.mjs
python3 translate.py --file signedfunc.bin --address 0 --count 3 --out signedfunc.wasm
node validate8.mjs
python3 translate.py --file aliasfunc.bin --address 0 --count 3 --out aliasfunc.wasm
node validate9.mjs
python3 translate.py --file mathfunc.bin --address 0 --count 3 --out mathfunc.wasm
node validate10.mjs
python3 translate.py --file simdfunc.bin --address 0 --count 2 --out simdfunc.wasm
node validate11.mjs
python3 translate.py --address 0xe4d94 --count 5 --out realloop.wasm
node validate12.mjs
python3 translate.py --address 0x2ffc10 --count 40 --out big.wasm
node validate13.mjs
python3 translate.py --file hostcall.bin --address 0 --count 3 --out hostcall.wasm
node validate14.mjs
python3 translate.py --file indirect.bin --address 0 --count 3 --out indirect.wasm
node validate15.mjs
python3 translate.py --address 0x101800 --count 100 --out big100.wasm
node validate16.mjs
python3 translate.py --address 0x101800 --count 200 --out big200.wasm
node validate17.mjs
python3 translate.py --address 0x101800 --count 300 --out big300.wasm
node validate18.mjs
python3 translate.py --address 0x101800 --count 500 --out big500.wasm
node validate19.mjs
python3 translate.py --address 0x101800 --count 1000 --out big1000.wasm
node validate20.mjs
python3 translate.py --file hostmem.bin --address 0 --count 6 --out hostmem.wasm
node validate21.mjs
python3 translate_batch.py --ranges "0xe4f5c:6,0xe65b8:6,0x128588:6,0xe4e6c:6,0x101800:8" --out batch.wasm
node validate_batch.mjs
python3 translate_batch.py --file callfuncs.bin --ranges "0:4,32:2" --out batch_calls.wasm
python3 translate_batch.py --file hostcall.bin --ranges "0:3" --out batch_hostcall.wasm
node validate_batch_calls.mjs
python3 make_forms.py
python3 translate.py --file simdops.bin --address 0 --count 14 --out simdops.wasm
python3 translate.py --file scalarops.bin --address 0 --count 6 --out scalarops.wasm
python3 translate.py --file fmovimm.bin --address 0 --count 2 --out fmovimm.wasm
node validate_forms.mjs
python3 translate_batch.py --ranges "0xeceac:50" --out boot.wasm
node validate_boot.mjs
python3 translate_cfg.py --file brtest.bin --ranges "0:4" --out brtest.wasm
node validate_cfg.mjs
python3 translate_cfg.py --ranges "0xeceac:50" --out boot_cfg.wasm
node validate_boot_cfg.mjs
timeout 300 python3 translate_cfg.py --ranges "0x101800:5000" --out cfg5000.wasm
node validate_cfg_scale.mjs
timeout 300 python3 translate_cfg.py --ranges "0x31c908:1200" --out init.wasm
node validate_init.mjs
timeout 300 python3 translate_cfg.py --ranges "0xeceac:50,0x31c908:1200" --out boot_chain.wasm
timeout 30 node validate_boot_chain.mjs
timeout 300 python3 translate_cfg.py --ranges "0xeceac:50,0x31c908:1200,0x31d0a8:6,0x31d0c0:6,0x31d1dc:8,0x31d1fc:26,0x31d264:76,0x31f290:149,0x320334:95,0xecf84:124,0xeb1f0:120,0x1160e4:2072" --out lifecycle.wasm
timeout 60 node validate_lifecycle.mjs
# Full, reproducible FDE + scene-ABI artifact (default build_scene.py profile).
# Build before the tests that read scene.wasm.
python3 build_scene.py
python3 test_scene_build_modes.py
node --test test_scene_instrumentation.mjs
# Focused scheduler-quantum regression: one genuine translated AArch64 loop.
python3 translate_cfg.py --file scheduler_loop.bin --ranges 0:5 --out scheduler_loop.wasm \
  --scene-abi --preserve-state --internal-calls
node validate_scene_compile.mjs
python3 validate_scene_fp_sem.py
node validate_reloc.mjs
node validate_bridge_browser.mjs
node validate_scene_libc.mjs
node validate_scene_opensl.mjs
SCENE_THREADS_WASM="$PWD/scene.wasm" node validate_scene_threads.mjs
python3 translate_cfg.py --ranges "0xeceac:852" --out jni_full.wasm --preserve-state --trace-pc
python3 translate_cfg.py --file blr_probe.bin --ranges "0:1" --out blr_probe.wasm --preserve-state
python3 translate_cfg.py --file br_probe.bin --ranges "0:1" --out br_probe.wasm --preserve-state
python3 translate_cfg.py --file bl_probe.bin --ranges "0:1" --out bl_probe.wasm --preserve-state
node validate_jni_full.mjs
node validate_scene_boot.mjs
node test_scene_save_roundtrip.mjs
node test_music_bridge.mjs
node test_lifecycle_recovery.mjs
