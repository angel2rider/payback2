# Verification records

These records preserve measured outcomes and reproduction details. Their results are scoped to the artifact, machine, browser and date stated inside each document; they are not automatically current after code changes.

| Record | Coverage |
|---|---|
| [Scene build and instrumentation verification](SCENE_BUILD_REPRODUCIBILITY.md) | Clean scene rebuild, artifact identity, build-mode regressions, runtime instrumentation guard and scoped startup results |
| [Audio, input, mobile and GL completion record](AUDIO_INPUT_COMPLETION.md) | Measured browser/native audio paths, synthetic gamepad, mobile emulation, GL error guard, open work and reproduction commands |

Current milestone status and remaining acceptance criteria live in [the porting roadmap](../PORTING_ROADMAP.md). Add new verification records here when a result is substantial enough to preserve independently.
