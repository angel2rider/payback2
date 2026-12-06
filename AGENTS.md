# Agent instructions

This file is the repository's operating contract for coding agents. If a task conflicts with it, explain the conflict before proceeding.

## Mission

Port the original Payback 2 Android ARM64 engine to the declared macOS and browser targets with behavioural compatibility. Preserve the original engine's behaviour; prefer understanding and fixing the underlying cause over patching symptoms.

## Before changing anything

1. Read this file, `PLAN.md` (the ordered backlog), `docs/AGENT_PLAYBOOK.md` (build/run/measure and the known traps), `CONTRIBUTING.md`, `docs/ARCHITECTURE.md`, and the relevant roadmap item in `docs/PORTING_ROADMAP.md`.
2. Inspect `git status --short`, recent history, and the exact files/call paths involved. Preserve pre-existing user changes.
3. Read the nearest subsystem tests and any applicable reference documents. Treat `docs/research/` as historical evidence, not as current instructions.
4. State the hypothesis, scope, expected behaviour, and how success will be measured. For multi-step work, maintain a short task plan.

## Engineering rules

- Do not silently change the target engine binary, original assets, or generated artifacts. Explain provenance and reproducibility for any required change.
- Do not add a workaround until the upstream cause has been investigated. If a temporary workaround is unavoidable, isolate it, document the reason, and add a test that makes the limitation visible.
- Preserve ABI details exactly: calling convention, register/stack state, memory layout, ownership, alignment, error behaviour, and thread semantics.
- Do not assume that a host API is equivalent to Android merely because its name looks similar. Verify the guest's actual use and compare against the original runtime where possible.
- Keep native and browser implementations aligned where they represent the same guest contract. Keep platform-specific adapters at the host boundary.
- Avoid broad refactors during a focused compatibility fix. Do not overwrite or revert unrelated work.
- Generated coverage reports and probe logs are evidence, not specifications. Reproduce measurements before relying on them.
- Do not claim a feature is complete from a boot, mock, unit test, synthetic controller, emulated device, or static analysis alone when real runtime behaviour is required.

## Evidence standard

Every roadmap status change must include:

1. **Claim:** the exact behaviour believed to work.
2. **Scope:** engine build, host, browser/device, configuration, and relevant feature path.
3. **Evidence:** command or reproducible manual route, test output, logs/capture, and artifact identity where relevant.
4. **Limitations:** what the evidence does not prove (for example, emulation is not real-device validation).
5. **Regression gate:** the automated test or repeatable procedure that will catch a regression.

Use only these status labels: `NOT STARTED`, `IN PROGRESS`, `BLOCKED`, `PASS (SCOPED)`, and `COMPLETE`. `PASS (SCOPED)` means the tested configuration passed but the full acceptance scope is not closed. `COMPLETE` requires every acceptance criterion for the declared target to pass. Never infer overall completion from instruction coverage.

## Validation and delivery

- Run the narrowest relevant test while iterating, then the full documented suite before finalizing when practical.
- Inspect test output and exit codes; do not report success when a command was skipped, timed out, or failed.
- Review `git diff --check`, `git diff`, and `git status` before handoff.
- Update the roadmap and relevant docs in the same change as the implementation. Keep documentation concise and link to detailed evidence rather than copying long logs.
- Do not commit, push, publish, or deploy unless the user explicitly asks.
- Final handoff: summarize changed files, behaviour, tests actually run, results, known limitations, and the next unblocked roadmap item.

## Documentation ownership

- `README.md`: short current overview and entry points only.
- `PLAN.md`: the ordered backlog — what to do next and each item's acceptance criterion.
- `docs/AGENT_PLAYBOOK.md`: operational how-to (build, run, measure) and measured traps. Not a status source.
- `docs/PORTING_ROADMAP.md`: single source of truth for goals, milestones, status, and acceptance gates.
- `docs/ARCHITECTURE.md`: current architecture only.
- `docs/TESTING.md`: current commands and test scope.
- `docs/research/`: historical findings; retain corrections and retractions.
- `docs/reference/`: durable ABI and symbol facts; update only with new evidence.
- `docs/verification/`: measured verification records; date and identify the tested artifact/environment.

## Stop and ask

Ask the user before destructive operations on source/assets, changing the declared compatibility target, removing a feature from scope, accepting a permanent behaviour regression, or performing external actions such as publishing/deploying. Routine local inspection, tests, and reversible documentation/code changes within the task may proceed.
