# Research archive

These documents preserve valuable reverse-engineering evidence, historical handoffs, experiments, and superseded plans. They are **not** the source of truth for current project status or instructions. Check [the current roadmap](../PORTING_ROADMAP.md), [architecture](../ARCHITECTURE.md), [the plan](../../PLAN.md) and [agent rules](../../AGENTS.md) first.

Some relative links here point at emulator-era scripts and logs that have since been removed from the tree. A dead link in this directory means "that file no longer exists", not "the evidence is invalid" — what is preserved is the measurement and the reasoning above it.

| Document | What it preserves | How to use it |
|---|---|---|
| [Native port handoff](NATIVE_PORT_HANDOFF.md) | Native execution, JNI, threading, GOT/ABI recovery and historical debugging | Reference exact recovered behaviour; verify against current source before changing code |
| [Web port handoff](WEB_PORT_HANDOFF.md) | Earlier emulator-based browser work, fault investigations and fixes | Historical context only; the current browser path is static AArch64-to-WASM |
| [WASM translation history](WASM_TRANSLATION_HISTORY.md) | Evolution of translator and older status snapshots | Use for design rationale; current status lives in the roadmap |
| [APK analysis](APK_ANALYSIS.md) | Static APK/package, dependency and API analysis | Background and provenance; revalidate any security/dependency claim before relying on it |
| [Phase 1 notes](PHASE1_NOTES.md) | Initial reverse-engineering discoveries and tool notes | Historical research; some early conclusions were superseded |
| [Draw/input audit](WEB_DRAW_INPUT_AUDIT.md) | Scoped static/runtime graphics and input audit | Read its evidence boundary before applying conclusions |
| [Flow audit](WEB_FLOW_AUDIT.md) | Analysis of forced-flow patches and native loader ownership | Useful when revisiting the relevant execution path |

Do not delete a retracted conclusion merely because it is wrong: the correction is part of the evidence trail. Add a dated note explaining what replaced it.
