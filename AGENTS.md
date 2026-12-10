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

## Subagents, providers, and free-model routing

This repository's work often splits into code search, capture analysis, and
multi-step tracing. Use OpenCode V2 subagents for those, with free models by
default. The measured provider/model inventory is in
[`docs/verification/MODEL_FREE_INVENTORY.md`](docs/verification/MODEL_FREE_INVENTORY.md);
re-check availability with `opencode models` and `/models` before relying on an ID.

### Which subagent is most useful

| Agent | Mode | Use it for | Why |
| --- | --- | --- | --- |
| **Explore** (`explore`) | subagent, read-only | Finding a function, ABI constant, test, doc, or call path across this large tree | Fast, fresh context, cannot edit; best default for "where is X / how does Y work" questions. It is the highest-use subagent here. |
| **General** (`general`) | subagent, broad tools | Multi-step investigations that must run commands and correlate captures/logs/memory (for example tracing a guest address or a skinned-draw attribution) | Can inspect evidence and iterate; cannot spawn further subagents. Use when reading alone is insufficient. |
| **Plan** (`plan`) | primary, read-only | Exploring and writing a plan before implementation | Keeps planning out of the working tree. |
| **Build** (`build`) | primary | Default implementation agent | The default session agent; use for edits. |

There is no built-in `scout` agent in V2. Subagents run in the background in
their own child sessions with fresh context; the parent receives a report when
they go idle. Ask the primary agent to "use the explore subagent to ..." or
"use the general subagent to ...", or define a reusable agent file (see below).
Give each task a narrow question and the exact paths/artifacts to inspect.

Custom agents live in `~/.config/opencode/agents/<name>.md` (global) or
`.opencode/agents/<name>.md` (project):

```md
---
description: Read-only guest ABI and capture investigator
mode: subagent
model: opencode/deepseek-v4.1-flash-free
steps: 12
permissions:
  - action: edit
    resource: "*"
    effect: deny
---
Investigate the given guest address or capture. Report evidence and its limits;
never edit source or generated artifacts.
```

A subagent uses its configured model, or inherits the session model if none is
set. Use `steps` to bound long investigations. Deny `edit`/`shell` for review
and search agents; keep broad tool access only for `general`. Do not use legacy
V1 frontmatter fields (`prompt`, `temperature`, `maxSteps`, ...).

### Delegation workflow

1. The parent owns the hypothesis, scope, acceptance criterion, and final
   verification. A subagent report is evidence to check, not a release sign-off.
2. Give each child a narrow brief: exact paths/artifacts, whether it may edit or
   run tests, expected output, and a bounded step/time budget. Tell it not to
   commit, push, install, or change engine/assets unless explicitly required.
3. Fan out independent research and read-only reviews. Do not let two children
   edit the same files; assign disjoint ownership or keep implementation in the
   parent. Do not start children for trivial lookups the parent can do directly.
4. Prefer `explore` for search, `general` for multi-step evidence gathering, and
   narrowly scoped implementation/test children for bounded work. Require
   file:line citations and commands plus exit codes for claimed test results.
5. On `Model unavailable`, rate limiting, or stale aliases, use the next approved
   free route. Never silently fall back to a paid/unknown-priced model and never
   bypass this policy through AgentRouter.
6. Before handoff, inspect the child's diff and rerun the relevant acceptance
   checks. Cancel redundant or runaway children rather than polling them.

### Provider ranking (user requirement)

1. `opencode` — preferred; connected zero-priced IDs, officially offered for a
   limited time rather than as an unlimited free tier.
2. `nvidia` — second choice; zero catalog price for hosted prototyping. Delegated
   requests work in this project despite no dedicated local auth-store entry.
   Confirm per-project availability with `/models`; do not infer production-free
   or unlimited usage.
3. Every other provider, free-first: `numes` `:free` (no paid fallback), then
   `openrouter` free routes, `google` Gemma free-tier IDs (non-sensitive work),
   verified `kilo-free` aliases, `groq` free plan for short tasks, `cerebras`
   (trial/paid only), and `runcrate` only after pricing verification.
4. **Never use `agentrouter` or `agentrouter-chat`.** They are last by explicit
   user instruction and are not a fallback. `agentrouter/gpt-6.2-sol` is the
   global configured default, not this session's selected model. Select another
   model with `/models`; do not change the global default without asking.

### Recommended free models for subagents

User- and project-verified picks (2026-12-06). Capabilities and price are not
quality benchmarks; the notes distinguish observed work from catalog facts.

| Role | Model | Reason and caveat |
| --- | --- | --- |
| Orchestration / parent work | `nvidia/moonshotai/kimi-k3.1-pro#high` | User-reported strong orchestrator and used successfully for root-cause analysis here. 1M context, tools + reasoning; NVIDIA hosted-trial limits apply. Bound broad audits narrowly. |
| Huge-context reading / `explore` | `opencode/subq-savant-1.4-free` | User-reported fast; 4M context/output, tools + reasoning, PDF/image input. **Beta** with its own daily request limit. |
| Fast coding fan-out | `nvidia/minimaxai/minimax-m3.1-flash` | User-reported very fast, with tools and multimodal input. Research/development use only; NVIDIA trial terms apply. |
| Text-only fan-out | `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b` | NVIDIA explicitly lists sub-agent workhorse deployments and up to 1M context. Use after a small availability check. |
| Reverse-engineering / evidence analysis | `opencode/deepseek-v4.1-flash-free#high` | Produced the strongest coverage/static-analysis review in this project. Limited-time free route; verify unsupported claims dynamically. |
| Bounded tests and build checks | `opencode/big-pickle` | Reliably inventoried and executed test/build checks with exact results. Limited-time free route. |
| Broad source/ABI review | `opencode/seaglass-alpha-free#high` | Thorough web/runtime and instrumentation review. Give it narrow ownership to avoid scope expansion. |
| Visual/document work | `opencode/nemotron-3.5-super-vl-free` | Tools, image input and 1M context; use for screenshots/documents, not text-only tasks that faster models handle. |
| Secondary fallback | `numes/deepseek/deepseek-v4.1-flash:free` | Authenticated zero rates and never falls back to paid supply. Verified email and separate opaque rate limits apply. |

Other connected zero-priced options (`opencode/hy4-flash-free`,
`opencode/iceman-free`, `opencode/flint-40b-free`) may be used after the same
availability check. `openrouter/openrouter/free` is a last free fallback: it
selects a variable upstream model and has strict request caps. Do not use
`opencode/tidepool-alpha-free` as a default until a live request succeeds; one
project delegation already failed as unavailable. `opencode/tinsel-alpha-free`
is region-restricted. NVIDIA Riva is translation-only, and Ising is specialized
quantum-calibration analysis; never route general coding work to either.

"Free" above is catalog cost (or a `:free` route), not a guarantee of account
entitlement, quota, or healthy endpoints. Numes `:free` requires a verified
email and has separate rate limits; free OpenRouter traffic is rate-limited.
For a Numes refresh use the `numes-model-refresh` skill, then verify the exact
`numes/<upstream-id>` with `opencode models`. Do not assume a listed free model
is usable without a small live request.
