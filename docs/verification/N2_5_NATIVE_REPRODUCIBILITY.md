# N2.5 Native reproducibility verification — 2026-12-07

## Claim

A clean `git archive HEAD` snapshot of the repository builds the native port with
the documented command on the documented toolchain, and the generated machine
code is reproducible across clean builds.

## Scope and artifact identity

- Host: Apple M2, macOS 27.2.1 (26B131), Darwin 27.2.0 arm64.
- Toolchain: Apple clang 21.0.0 (`clang-2100.4.1.1`, target
  `arm64-apple-darwin27.2.0`), GNU Make 3.81, CommandLineTools.
- Engine `web/engine/libpayback2.so`: SHA-256
  `400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd`.
- Clean snapshot: `git archive HEAD | tar -x -C <scratch>`; no uncommitted
  changes exist under `port/`, so HEAD represents the native working tree.

## Evidence

| Check | Result |
|---|---|
| `make -C port pbnative` in clean snapshot | exit 0; Mach-O arm64, 255,016 bytes |
| Four independent clean builds | four different whole-file SHA-256 values |
| `__TEXT __text` comparison | byte-identical across all clean builds and the working-tree artifact (26,471 instructions) |
| `-Wl,-no_uuid` trial | still differs (`LC_UUID` removal alone insufficient; `N_OSO` timestamps remain) |

The whole-file differences are linker metadata only: `LC_UUID` (16 bytes),
`N_OSO` stab entries embedding temporary-object timestamps, and the ad-hoc code
signature that hashes them. Path length also changes the debug/string-table size
(255,016 vs 255,064 bytes).

Compiler warnings: 4, one per translation unit (unused `g_keys_once`, unsafe
`__builtin_return_address` with nonzero argument, unused `nonblue`, discarded
qualifier in `opensles_shim.c`). No errors.

## Limitations

- **Not byte-reproducible**: identical inputs produce different artifact hashes
  unless the linker is made deterministic. If N2.5 requires byte-identical
  artifacts it remains `IN PROGRESS`.
- Toolchain versions are not pinned in the docs; one host/toolchain was tested
  (CommandLineTools, not full Xcode).
- The binary was **not run** because it opens a window in this environment, so
  build success says nothing about runtime correctness; native GL/audio tests
  were skipped for that reason.
- Assets are not needed to compile, but a full clean-checkout run still needs
  `web/assets` and the proprietary engine binary.

## Regression gate

In a `git archive HEAD` snapshot: `make -C port clean && make -C port pbnative`,
assert exit 0, and compare the `__TEXT __text` section (not the whole-file hash)
until deterministic-linker flags are adopted.
