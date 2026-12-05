# Contributing

This project is reverse-engineering and compatibility engineering around a real ARM64 game engine. Contributions should be small, reproducible, and tied to a behavioural requirement.

## 1. Choose a task

- Start with [the porting roadmap](docs/PORTING_ROADMAP.md).
- Prefer the highest-priority unblocked item with a clear acceptance test.
- Check open issues/notes in the relevant subsystem and current `git status` before taking ownership.
- Avoid parallel changes to the same runtime boundary unless the work is explicitly coordinated.

## 2. Write a small investigation brief

Before implementation, record:

- **Observed behaviour:** what happens on the port and what should happen on the original.
- **Hypothesis:** the likely cause, with evidence and confidence.
- **Boundary:** exact files, functions, guest API, and platform affected.
- **Experiment:** the smallest test that can falsify the hypothesis.
- **Acceptance:** observable behaviour and a regression test.

Do not begin with a speculative patch. If evidence contradicts the hypothesis, update the brief and investigate the new result.

## 3. Implementation expectations

- Keep guest ABI contracts exact and host adapters explicit.
- Prefer one root-cause fix over multiple address-specific patches.
- Keep diagnostics opt-in, bounded, and removable without changing behaviour.
- Add regression tests for the bug and a positive control where a negative result could be caused by broken instrumentation.
- Compare native and browser behaviour when both implement the same guest-facing contract.
- Keep generated files out of commits unless they are required deliverables and reproducibly generated.

## 4. Verification

Use the commands in [docs/TESTING.md](docs/TESTING.md). At minimum:

1. Run the focused test for the changed subsystem.
2. Run `cd web && npm test` for changes affecting shared runtime/translation behaviour.
3. Run native or browser acceptance gates when the change affects those tracks.
4. Record the exact environment, artifact hash, result, and limitations.

Never describe Chrome emulation as Android-device validation, an iPad user agent as Safari validation, or a synthetic gamepad as physical-controller validation.

## 5. Update the roadmap

Update `docs/PORTING_ROADMAP.md` in the same contribution:

- Move a milestone only when all its exit criteria have evidence.
- Link to a focused verification record or test rather than pasting large logs.
- Keep `PASS (SCOPED)` separate from `COMPLETE`.
- Add newly discovered work to the appropriate milestone and explain whether it blocks the overall goal.
- Preserve retracted findings and explain why they were retracted; do not silently erase them.

## 6. Before handoff

```bash
git diff --check
git status --short
git diff --stat
git diff
```

The handoff should say what changed, why, what was tested (and what was not), any remaining risk, and the next actionable task. Do not commit or push unless requested.
