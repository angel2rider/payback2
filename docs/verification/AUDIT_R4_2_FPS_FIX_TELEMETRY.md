# R4.2 FPS fix F3/H3 — host-call ring buffer telemetry — 2026-12-10

## Claim

`recordCall` in `wasm_translator/scene_runtime.mjs` no longer allocates a
new call object per host call and no longer calls `Array.shift()` on the
8,192-entry `stats.calls` array. It writes into a preallocated slot of a
true ring buffer (head index, wrap at 8,192) and reuses a single per-thread
`lastHost` object. `stats.calls` remains observable in exactly the old
chronological (oldest -> newest) order for every existing reader.

## Scope

- Engine build: `wasm_translator/scene.wasm` unchanged, SHA-256
  `6543e22b250dc554b1e92fb749db88f6c1d825b123cf940e1c0c9c1a8423189f`
  (re-verified after the change; matches the R4.2 audit identity).
- Host: Node (same machine family as the audit); no browser run and no
  on-screen window in this change. Native track untouched.
- Changed file: `wasm_translator/scene_runtime.mjs` only. No test file
  needed updating (no existing test read `stats.calls` storage layout).
- Consumers inspected (all keep their previous semantics):
  - `web/translated/acceptance.mjs` — `slice(-12)`, `slice(-20)`,
    `filter(...).slice(0,12)`, `slice(-1)[0]`, and chronological
    `for...of` grouping into per-thread tails.
  - `web/translated/run_v2.mjs` — `filter(...).slice(-12).map(...)` on
    first error.
  - `wasm_translator/validate_scene_boot.mjs` — `map(...)`,
    `slice(-12)`, `slice(-16)` into the failure report.
  - Thread records — `thread.lastHost` (same fields: addr/name/pc/stage/
    caller/threadTag/callIndex/lr/x0).

## Implementation notes (observable-semantics details)

- `stats.calls` is now a read-only chronological view (Proxy over the ring
  storage): `length`, numeric indexing, iteration, `slice/map/filter/at/
  ...` (delegated to an on-demand chronological snapshot) and
  `JSON.stringify` all behave as before. Diagnostic reads materialise a
  snapshot array; `recordCall` never does.
- Intentional storage-visible differences, none exercised by in-repo
  consumers (grep-verified): the view is read-only (mutating methods act on
  a snapshot, index assignment is rejected); a retained reference to a ring
  entry is overwritten in place once the ring wraps (8,192 calls later);
  a retained `thread.lastHost` reference is the same per-thread object,
  mutated to the latest call. `stats.bootCalls` entries are copies and
  remain immutable, preserving boot-order evidence exactly as before.
- Unchanged, deliberately out of scope for this smallest fix: the
  per-call `stats.threads.find(...)` linear scan (~8 thread records) and
  all other audit hypotheses (H1/H4/H5/H6).

## Evidence

Commands (all exit 0):

    node --check wasm_translator/scene_runtime.mjs
    node wasm_translator/test_scene_save_roundtrip.mjs   # 4/4 PASS
    node wasm_translator/test_music_bridge.mjs           # 8/8 PASS
    node wasm_translator/test_lifecycle_recovery.mjs     # 8/8 PASS
    cd web && npm test                                   # exit 0 (195 unit tests + loader)
    git diff --check                                     # exit 0
    shasum -a 256 wasm_translator/scene.wasm             # 6543e22b...3189f (expected)

Real-runtime probe (scratch, outside repo; boots the pinned scene.wasm via
`createSceneRuntime()` in Node, strict, mock GL): after 25,514 host calls
(ring wrapped) and 5 presents — `Array.isArray(stats.calls) === true`,
`length === 8192`, `calls[0].callIndex === callCount - 8191`,
`calls.at(-1)/slice(-12)` tails chronological and contiguous ending at
`callCount`, `filter` and `for...of` chronological (1,367 GL-named
entries in the live window), full `JSON.stringify(stats.calls)` parses
back to 8,192 ordered entries, `bootCalls` = 218 immutable entries
(callIndex 1..218), and a thread `lastHost` with string `lr`/`x0` is
present. Probe exit 0.

Isolated micro-benchmark (scratch Node loop, monomorphic shapes; NOT a
runtime FPS measurement): old allocate+shift+push, 500,000 calls in
21.1-21.4 ms (~23M calls/s) vs ring-slot write 2.8-2.9 ms (~175M calls/s),
~7.5x for the snippet, with full-array equivalence verified over 9,000
calls in a companion check. Before/after reasoning: the old path paid one
object allocation plus an 8,192-element memmove per call at in-match rates
(~101-106k calls/s per the R4.2 audit); the new path pays one indexed
store and seven field writes, with zero hot-path allocation.

## Limitations

- This proves the telemetry bookkeeping change and its test suite; it does
  NOT measure a real-window or headless-Chrome FPS delta. The isolated
  Node numbers are a lower bound on the snippet cost only — in the real
  runtime the saving also removes ~100k objects/s of GC churn, which the
  micro-benchmark does not reproduce. A headless presents/s A/B (same
  probe as the audit, <=25 s, ephemeral port) remains the follow-up gate
  for any FPS claim.
- Retained-reference mutation after ring wrap (above) is a deliberate,
  documented storage change; consumers that map/serialise immediately
  (all in-repo readers) are unaffected.

## Regression gate

Re-run the five commands above plus the scratch-probe assertions
(wrap/ordering/bootCalls immutability). Any future change to
`stats.calls` consumers must keep chronological `slice(-N)`/`filter`/
iteration semantics or update this record.

## Status

F3/H3 (per-host-call allocation + O(8192) shift in the shipped path) is
resolved as a code defect in the web runtime telemetry path, scoped to
Node-verified behaviour. Overall FPS impact is `PASS (SCOPED)` pending
the headless-browser A/B above; H1/H4/H5 remain open per the audit.
