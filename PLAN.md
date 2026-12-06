# Universal plan

One ordered backlog for the whole port. [PORTING_ROADMAP.md](docs/PORTING_ROADMAP.md)
defines *what complete means* and tracks the target matrix;
[AGENTS.md](AGENTS.md) defines the rules; [docs/AGENT_PLAYBOOK.md](docs/AGENT_PLAYBOOK.md)
explains how to build and measure. This file answers **"what do I do next, and how do I
know it is done?"**

Status labels are the ones defined in AGENTS.md: `NOT STARTED`, `IN PROGRESS`,
`BLOCKED`, `PASS (SCOPED)`, `COMPLETE`. Nothing here is a release sign-off.

---

## How to work an item

1. Take the top item from the **Next work queue** in
   [PORTING_ROADMAP.md](docs/PORTING_ROADMAP.md) — that queue is authoritative for
   priority — and find its row here for the acceptance criterion.
2. Write the hypothesis and the experiment that could falsify it *before* editing code.
3. Make the smallest change that tests it. Keep diagnostics opt-in.
4. Verify with the acceptance criterion listed on the item, not with a proxy.
5. Update the item's status and the roadmap with evidence, artifact hash, and limits.

An item is only `COMPLETE` when its acceptance criterion is demonstrated on every
declared target for that item. Emulator/synthetic evidence is `PASS (SCOPED)`.

---

## Phase 0 — Foundations

| ID | Item | Status | Acceptance |
|---|---|---|---|
| F0.1 | Clean-clone build path | `IN PROGRESS` — head of the roadmap work queue | `build_scene.py` + validators run from a fresh checkout once the (gitignored) engine binary is placed. Mobile/other hosts not yet proven. |
| F0.2 | Automated baseline suite | `PASS (SCOPED)` | `cd web && npm test` runs and its 195-check baseline is reproducible locally |
| F0.3 | Coverage harness reproducible from the repo | `COMPLETE` | `tools/cover/build_index.py` regenerates the indexes; probes import in-repo helpers only; instrumented modules stay outside the shipped artifact |
| F0.4 | Agent documentation set | `COMPLETE` | Playbook, plan, testing, architecture and roadmap agree with each other and with the tree |
| F0.5 | Pinned artifact discipline | `COMPLETE` | `scene.wasm` is byte-identical to the pinned hash after every instrumented run; validators reject instrumented modules |

## Phase 1 — Web desktop completeness

The browser track is the most-advanced target. Close these before claiming web desktop
is complete.

| ID | Item | Status | Acceptance |
|---|---|---|---|
| W1.1 | Save **write** path observed and working | `NOT STARTED` | The engine persists a *changed* save (write → reload → state preserved) in the browser. Currently the port has only ever exercised the **read** path: persistence is achieved by seeding a save that the engine loads at boot. |
| W1.2 | Identify and drive the save serializer | `IN PROGRESS` | The bit-packed serializer at guest `0x1518a0` (2,449 insns) plus `0x16282c` (1,372 insns) executes in a real session. Static analysis says these two functions are the only consumers of the serializer state at `0x1569a60/68`. |
| W1.3 | In-match music | `IN PROGRESS` | Music is audible during a match, not only in menus |
| W1.4 | Match entry under throttling | `IN PROGRESS` | Entering a match does not stall presentation when the tab is throttled |
| W1.5 | Coverage triage of never-executed code | `IN PROGRESS` | Every never-executed function ≥500 instructions carries a named, evidenced bucket. See [bucket_report.md](tools/cover/bucket_report.md); the accounting is complete, one hypothesis measurement is outstanding |
| W1.6 | Remaining reachable coverage | `IN PROGRESS` | Drive the 24 functions / 24,866 instructions that are called from already-executed code — the only class where content can still move the number (~3.7 points) |
| W1.7 | Visual acceptance harness | `BLOCKED` | `web/translated/acceptance.mjs` passes against approved references. Blocked on supplying approved reference images and an artifact-identity configuration; **do not** weaken the gate. |

## Phase 2 — Native parity

| ID | Item | Status | Acceptance |
|---|---|---|---|
| N2.1 | Native boot and playable campaign | `PASS (SCOPED)` | `./play_native.sh`, Campaign → Crook → One Man Army, playable with mouse/keyboard |
| N2.2 | Native GL contract | `PASS (SCOPED)` | `port/tests/verify_gl_errors.sh` passes |
| N2.3 | Native audio contract | `IN PROGRESS` | `port/tests/verify_native_audio.sh` passes and audio is correct in gameplay |
| N2.4 | Native save round trip | `NOT STARTED` | Same criterion as W1.1, on the native track |
| N2.5 | Native reproducibility | `NOT STARTED` | Clean checkout rebuilds `pbnative` with documented toolchain |

## Phase 3 — Mobile browsers

Nothing in this phase can be closed by emulation. All cells are `NOT STARTED`.

| ID | Item | Status | Acceptance |
|---|---|---|---|
| M3.1 | Android Chrome on hardware | `NOT STARTED` | Boots and plays on a physical Android device with touch controls |
| M3.2 | iOS Safari/WebKit on hardware | `NOT STARTED` | Boots and plays on a physical iPhone/iPad |
| M3.3 | Audio unlock on mobile | `NOT STARTED` | Audio starts after a user gesture on both mobile browsers |
| M3.4 | Memory/perf budget on low-end hardware | `NOT STARTED` | Stays within documented budgets on representative low-end devices |
| M3.5 | Lifecycle/background recovery | `IN PROGRESS` | Backgrounding and returning does not lose progress or corrupt state |

## Phase 4 — Release hardening

| ID | Item | Status | Acceptance |
|---|---|---|---|
| R4.1 | No high/critical compatibility defects | `NOT STARTED` | Defect list is empty or every remaining item is documented as out of scope |
| R4.2 | Performance budget on all targets | `NOT STARTED` | Measured frame time / memory within budget on each target |
| R4.3 | Unavailable services scoped explicitly | `IN PROGRESS` | Photon networking, Android cloud save, and other dependants are documented as unsupported or verified reachable — never simulated as working |
| R4.4 | Clean-clone end-to-end | `NOT STARTED` | Fresh checkout → documented setup → playable on each target |
| R4.5 | Regression suite covers claimed behaviour | `IN PROGRESS` | Each `COMPLETE` item links a repeatable regression gate |

---

## Known-bad state (do not "fix" by weakening gates)

- `web/translated/acceptance.mjs` currently rejects. This is a **setup/evidence** gap
  (`no-references`), not a visual pass and not a harness bug to be patched around.
- The engine has never been observed writing a save. Any claim that persistence is
  "done" is unsupported until W1.1 passes.
- Coverage percentage is not a compatibility metric. A patch that raises instruction
  coverage while changing guest-visible behaviour is a regression.

## Out of scope unless explicitly re-scoped

- Android-only integration paths (cloud save merge against the original service,
  APK-coupled JNI entry points) beyond gracefully degrading.
- Photon multiplayer against a live server.
- Desktop/iOS-only asset variants (for example the lossy WebP skydome decoder), which
  this build's assets never request.

Each exclusion above is recorded with evidence in
[bucket_report.md](tools/cover/bucket_report.md) and must be re-examined if the
declared target changes.
