# Testing and verification

Run commands from the repository root unless a working directory is shown. Record the host, browser/device, engine artifact identity, command, exit status, and limitations with every acceptance result.

## Core automated suite

```bash
cd web && npm test
```

Runs JavaScript syntax checks, unit/regression tests, and the Unicorn ELF loader check. The latest recorded baseline was 195 passing checks/assertions; the number is not a substitute for inspecting the current run output.

## Static browser build

```bash
python3 wasm_translator/build_scene.py
python3 wasm_translator/test_scene_build_modes.py
node --test wasm_translator/test_scene_instrumentation.mjs
node wasm_translator/validate_scene_compile.mjs
node wasm_translator/validate_scene_boot.mjs
node wasm_translator/test_scene_save_roundtrip.mjs
node wasm_translator/test_music_bridge.mjs
node wasm_translator/test_lifecycle_recovery.mjs
```

Requires Python dependencies used by the translator (including Capstone and pyelftools) and a Node version supporting the JSPI path. The boot validator checks translated startup and lifecycle; it does not prove full gameplay or feature parity.

Normal scene validation and launchers reject coverage/watch instrumentation. Use `PB_ALLOW_INSTRUMENTED=1` only for a deliberate Node coverage/probe validation, or `?allowInstrumented=1` only for the coverage browser harness. `scene_manifest.json` records the effective instrumentation configuration and artifact hash.

Serve the browser build:

```bash
python3 -m http.server 8011 --bind 127.0.0.1
```

Open `http://127.0.0.1:8011/web/translated/` in a supported Chrome build. For the full route, use PLAY → Campaign → Crook → One Man Army and verify the match, not only the menu.

## Focused browser checks

```bash
node wasm_translator/test_opensl_audio.mjs
node web/translated/test_desktop_controls.mjs
node web/translated/mobile_acceptance.mjs
```

The mobile harness is browser/device emulation. It does not establish Android hardware or iOS Safari/WebKit compatibility. Synthetic gamepad tests do not establish physical controller compatibility.

## Native checks

```bash
bash port/tests/verify_gl_errors.sh
bash port/tests/verify_native_audio.sh
PB_HEADLESS=1 port/tests/verify_native_save.sh
PB_HEADLESS=1 PB_NATIVE_HOLD=8 port/tests/verify_native_audio.sh
```

These build/run the native track and verify the specific GL/audio/save contracts named by each script (the `PB_HEADLESS=1` forms run without opening a window; see `docs/verification/N2_4_NATIVE_SAVE_ROUNDTRIP.md` and `docs/verification/N2_3_NATIVE_AUDIO_HEADLESS.md`). Launch the actual native game with `./play_native.sh` for manual gameplay acceptance.

## Visual acceptance

`node web/translated/acceptance.mjs` is the strict visual acceptance harness. It requires approved reference images and an artifact hash configuration. A `no-references` rejection is an environment/setup failure, not a pass and not evidence that the scene is visually correct. Do not weaken the gate to make it green; supply approved references and the expected artifact identity.

## Coverage investigations

See `tools/cover/README.md` and `tools/cover/bucket_report.md`. The coverage harness is for identifying executed/unexecuted guest code and testing reachability hypotheses. Dynamic coverage is session-dependent. Negative reachability claims require a proven instrumentation point and a positive control in the same session; follow the evidence standard documented in the report.

## Acceptance evidence checklist

- [ ] Exact engine and generated artifact identity (SHA-256 where applicable)
- [ ] Host OS/architecture and browser/device version
- [ ] Test command or repeatable manual route
- [ ] Exit status and relevant measured output
- [ ] Real device vs emulator/synthetic distinction
- [ ] Known limitations and untested conditions
- [ ] Regression gate linked from the roadmap
