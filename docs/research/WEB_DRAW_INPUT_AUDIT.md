# Payback 2 Draw/Input Audit — Read-only Runtime Review

> **Historical scoped audit (2026-11-07).** This is evidence from a limited investigation, not a current implementation status report. Re-check current source and [the roadmap](../PORTING_ROADMAP.md) before acting on it.

Updated: 2026-11-07. This is an independent scoped audit, **not a playable-scene
claim**. The parent owns shared runtime/map fixes. This pass only creates this
note, [the client-index adapter](<../../web/client_index_bridge.js>) and
[its tests](<../../web/tests/test_client_index_bridge.js>).

## Evidence and boundary

Target [patched native engine](<../../web/engine/libpayback2.so>): 38,570,288 bytes,
ELF64 little-endian AArch64, SHA-256:

```text
400228b627c15ce24bd04b7fd77d391ede3b25147ac3d2df2e313ee27466b7fd
```

Addresses below are **raw ELF virtual addresses**; guest = raw + `0x10000000`.
Observed evidence: existing [browser log](<../../web/comparison_fixed_browser.log>) /
[report](<../../web/comparison_fixed_report.log>), local source reads, `objdump`, Python
pyelftools and Capstone 5.0.7. The REA skill/recovery guide was loaded; MCP is
absent and native providers were already reported unavailable. No installation,
configuration repair, browser/server launch, native engine execution, commit,
reset, or proprietary artifact edit was performed. There are no REA retained
Evidence IDs for these ordinary shell/source observations.

The direct B/BL census scans all file-backed `SHF_EXECINSTR` sections and decodes
actual PLT ADRP/LDR GOT targets against RELA symbol names. It does **not** assume
PLT ordinal equals relocation ordinal or trust nearest objdump labels. Indirect,
generated or exception-driven paths remain outside the direct-call claim.

## 1. Zero dispatched draws is not yet a GL rejection

The latest parent capture reaches map6, compiles 58 shaders/links 29 programs,
and calls `eglSwapBuffers` repeatedly before a map initializer fault at guest
`0x10260088`. It records **zero actual draw dispatches**. A loading swap is not
proof of rendered game geometry.

The active [worker draw handlers](<../../web/wasm_engine_worker.js>) increment
`drawCallCount` before invoking `gl.drawArrays` / `gl.drawElements`. The
[GLES bridge](<../../web/gles_bridge.js>) does not replace those draw handlers. Its
replacement for `glClearColor` prevents the old worker's clear-color increment
from being active. Thus a rejected WebGL draw would still increment the counter;
zero points to **unreached draw dispatch**, not demonstrated attribute/texture
rejection. An unexamined indirect/native alternate path remains possible.

Verified PLT addresses and direct calls:

| API | PLT raw | Direct B/BL sites |
|---|---:|---:|
| glBindBuffer | `0x378e30` | 106 |
| glVertexAttribPointer | `0x378e60` | 231 |
| glDrawArrays | `0x378ed0` | 19 |
| glDrawElements | `0x378f10` | 19 |
| glEnableVertexAttribArray | `0x378e50` | 231 |
| glDisableVertexAttribArray | `0x378ee0` | 231 |

These APIs resolve to named shims; there is no evidence that the draw functions
are merely missing no-op imports. The current CPU/map fault can prevent entry to
the renderer even though resources and loading frames are ready.

## 2. Client vertices are not established — normal paths are VBOs

Every one of the 231 direct attribute callsites writes X5 as zero or an immediate
byte offset `8..44` in its immediately preceding setup. None uses a guest-pointer
load, register copy or pointer ADD into X5 in that census. Native samples:

- `0x116228..0x1163a4`: binds ARRAY_BUFFER `0x8892` from W26/W25/W24/W23;
  attribute offsets 0,12,16,20,24,28,32,36,40; interleaved stride44; separate
  four-byte color streams. FLOAT/BYTE/SHORT normalized layouts are compatible
  with the current WebGL2 attribute dispatcher when the bound buffers exist.
- `0x11729c..0x117324`: bind generated/global VBO, `glBufferData` uploads the
  CPU pointer from X22, then attributes use offsets0,8,12 with stride16. The
  CPU pointer is a **buffer upload source**, not a client vertex pointer.
- `0x118884..0x118968`: ARRAY_BUFFER and ELEMENT_ARRAY_BUFFER are bound; vertex
  stride28, offsets0,12,16,20,24; unsigned-short indexed draw at offset0.
- `0x11d758..0x11d7c8`: VBO/EBO pair, stride28, offsets0/16, indexed offset0.

The [worker's attribute dispatcher](<../../web/wasm_engine_worker.js>) passing X5 as a
WebGL offset is appropriate for these paths. A general client-vertex adapter
would be speculative now. Watch actual bindings on first use rather than
staging every low/zero pointer or confusing a buffer-upload pointer with a
vertex-array pointer.

## 3. Two client-index paths ARE established

Seventeen direct indexed sites set X3=0 and have explicit EBO paths. Two differ:

| Wrapper entry | Pointer ownership | Draw argument |
|---:|---|---|
| `0x11f044` | incoming X5 saved to X19 at `0x11f07c` | X3=X19 at `0x11f324`, draw `0x11f328` |
| `0x11f38c` | incoming X5 saved to X19 at `0x11f3c4` | X3=X19 at `0x11f66c`, draw `0x11f670` |

Caller `0xf9a1c/0xf9a20` builds X5 as raw `0xdba100` (guest `0x10dba100`),
a native memory array, then selects wrapper `0x11f38c` at `0xf9a2c` or
`0x11f044` at `0xf9aa8`. Both wrappers upload vertices into VBOs and use attribute
offsets, but their **only** glBindBuffer calls (`0x11f100` / `0x11f448`) bind
ARRAY_BUFFER, not ELEMENT_ARRAY_BUFFER. They pass unsigned-short type and
triangleCount*3 with that native index pointer.

The caller's dynamic prior EBO binding has not been observed. A non-null EBO
would make GLES itself interpret the pointer as an offset; a 0x10dba100 offset
is inconsistent with the evident native-array source. The supported conclusion
is an intended client-index path requiring **EBO-null** at runtime. Verify the
binding on entry; do not presume every indexed call is client memory.

The [current draw handler](<../../web/wasm_engine_worker.js>) passes native X3 directly
to WebGL, which only accepts an EBO offset. This is a concrete compatibility gap
when those two routes execute. It does not explain current zero dispatches,
because the routes have not yet been observed executing.

### Safe isolated adapter

[client_index_bridge.js](<../../web/client_index_bridge.js>) exposes:

```js
const indices = self.installClientIndexBridge({
  engine, uc, gl, replaceShim,
  getShimHandler: name => trampMap.get(shims.get(name))?.handler,
  maxTransferBytes: 16 * 1024 * 1024,
  onClientDraw: metadata => console.log('[client index]', metadata),
});
```

Load as a classic script and install **after GLES**, before first draw. It wraps
only glDrawElements, captures the existing handler and preserves its draw counter
and return convention. With an EBO bound it passes through unchanged. With no
EBO, positive count and supported unsigned index type, it reads exactly
count*1/2/4 guest bytes, uploads one owned private EBO, and calls the old handler
with a host read-proxy returning X3=0. **Guest registers, PC/LR, shader state,
VAOs, VBOs and guest resource maps are not changed.** The previous EBO binding on
the current VAO is restored in finally, including upload/draw failure.

It neither queries/consumes glGetError nor invents GL success. Invalid counts/
types and zero draws delegate normal validation without guest reads. Invalid,
null, imprecise, oversized or unmapped client pointers fail before binding.
`dispose()` retires the private buffer. Transfer-size bound is deliberate; other
instanced/draw variants and client vertices are not implemented by this adapter.

Observed `node --check` for both source files +
`node --test web/tests/test_client_index_bridge.js`: **12/12 passing**. These are
VM/GL-model tests, not a browser/GPU/real-game execution claim. They check all
index widths, existing-EBO offset preservation, host-only X3 proxy, original
counter/return chaining, buffer reuse/disposal, failure restoration, invalid
pointers/size/short reads and no-context pass-through.

## 4. Reachability probes before rewriting rendering

All 38 direct draw sites have recovered `.eh_frame` FDE wrapper ranges. Useful
entry/caller checkpoints (raw):

| Work category (inferred) | Wrapper entries | Direct callers observed |
|---|---|---|
| glyph/image VBO stream | `0x117200` | `0x1408cc,0x140918,0x140980,0x140ac0,0x140b0c` |
| glyph variants | `0x117410,0x117684` | `0x123cc0,0x123cb0` |
| indexed native array | `0x11f044,0x11f38c` | `0xf9aa8,0xf9a2c` |
| particles | `0x1208d8,0x120fb0` | `0x1d40d4/0x1d411c/0x1d4150/0x1d4184`, `0x1d4098` |
| world draw variants | `0x1160e4,0x1165f4,0x116ae4,0x116e84,0x117924,0x117d14` | `0x225bdc,0x225b18,0x225d54,0x225d3c,0x225fb8,0x226248` |

Use read-only/one-shot hooks or host-shim diagnostics; never mutate memory at a
code hook or force the render PC past initialization. After the parent's map
fault is fixed:

1. Count real glVertexAttribPointer/glDrawArrays/glDrawElements dispatches.
   If attributes/draws remain zero, investigate renderer entry/geometry-count or
   scene-mode guards. Shader success alone cannot prove these wrappers execute.
2. On first draw log caller LR, mode/count/type/index pointer; current program,
   framebuffer, VAO (if supported), ARRAY/ELEMENT bindings and their guest IDs.
3. For enabled attributes log index/type/size/normalized/stride/offset and
   captured VBO binding. Check count/fetch extent against tracked buffer sizes.
   For EBO paths check indexOffset+count*indexBytes; actual maximum vertex index
   remains unknown without observing the uploaded index stream.
4. Watch native glGetError results without consuming/discarding errors solely
   for diagnostics. WebGL calls often signal GL errors rather than throwing.
5. Confirm EGL presentation corresponds to the default canvas framebuffer and
   inspect canvas pixels. Reading the **currently bound offscreen FBO** or seeing
   a loading swap/cumulative draw counter is not a presented-scene milestone.

## 5. Current GLES state, resources and shader handling

The [GLES bridge](<../../web/gles_bridge.js>) fixes S0..S3 floats, uniform vectors,
image ninth-on-stack args, ETC1->ETC2/CPU fallback, mipmaps, typed/aligned transfers,
shader/query/log lengths and binding reverse IDs. Its version strings truthfully
advertise GLES2/GLSL1.00 over WebGL. Existing resource maps are reused.

Core/OES VAO handlers share one map and return proper WebGL objects. No direct
named VAO or eglGetProcAddress PLT calls were found in the bounded import/direct
census; this does not exclude indirect routes. Default-VAO VBO paths are valid.
The [worker](<../../web/wasm_engine_worker.js>) resolves known extension names through
its shim map and rejects autogenerated fallback names. Fragment default precision
keeps leading #version/#extension/comments ahead of precision; existing float
precision is retained. All58 observed shaders compiled, so do not treat those
already-fixed ABI/preamble paths as the current first blocker.

Remaining lower-priority limits: client vertices are absent (not evidenced here),
program relink invalidates uniform locations but their generation is not tracked,
and deferred shader/program deletion is not modeled completely. Bind helpers
silently turn unknown guest IDs into null; log unexpected IDs if a normal VBO
path unexpectedly appears unbound. Do not preemptively rewrite working resources.

The latest [browser log](<../../web/comparison_fixed_browser.log>) contains
`[GLES bridge glTexSubImage2D] Negative image dimensions` before map loading.
The bridge correctly reads width X4/height X5 as signed32 and ninth pointer [SP].
A one-shot diagnostic should retain GP/W0..7, SP/[SP], LR/PC and exact source
callsite. Relaxing validation or guessing RGBA/size would hide corrupt state.
The parent reports it already added this diagnostic; this audit does not modify
that shared handler.

## 6. Input coverage and responsiveness boundary

The [app transport](<../../web/app.js>) captures pointer IDs, pressure/buttons/tool,
modifiers and timestamps; scales CSS canvas coordinates to logical width/height;
filters hover without capture; handles UP/CANCEL/lostcapture plus window blur and
hidden visibility. Canvas is focusable, touchAction none. The canvas is currently
1920x1080 and [native-window shims](<../../web/wasm_engine_worker.js>) are hardcoded to
that size; no resized-surface/device-scale correctness claim is made.

Main timeOrigin is passed on INIT and the [worker](<../../web/wasm_engine_worker.js>)
normalizes DOM timeStamp into worker monotonic epoch. Pointer/key handling queues
only, not fake Java or reentrant emu_start. The [input buffer bridge](<../../web/input_bridge.js>)
uses two bounded owned buffers and correct recovered byte layouts; UP includes
the released contact and CANCEL fans out per contact. Both motion/key counts
must clear before buffer reuse. Unknown/overflow input returns false rather than
corrupting a header. Detailed [ABI evidence](<../reference/WEB_INPUT_ABI.md>) is corroborated:

- `0xea3b4` calls PLT `0x378850` / GOT `0x38f9d0` swap.
- `0xeb158` calls clear-motion `0x378860` / GOT `0x38f9d8`.
- `0xeb1b4` calls clear-key `0x378870` / GOT `0x38f9e0`.
- Motion loop `0xea44c..0xea478` reads count, stride0x6e0, pointer stride0xd0,
  action-index bits8..15, ID and float X/Y at pointer+8/+0xc.
- Key loop `0xeb18c..0xeb1a4` accepts **only Android BACK4 + UP1**, then calls
  `0x1ac498`. No WASD/arrow/Enter driving consumer is established. Canonical
  key encoding is not a keyboard-control implementation.

Actual native touch observables for parent smoke test: raw `0x3b09d0..0x3b09d7`
slot-active bytes, raw `0x3b09e4` indexed IDs and raw `0x3b07d8` pressed count;
press common tail `0xeae18..0xeae5c` stores flags/ID/coordinates and increments
count. Release/cancel decrements count (`0xea404..0xea428`). Trace DOWN/MOVE/UP
and two-contact cancellation through the native pump, not just host queue stats.
`inputBridge.state.stats.batches` shows a swap dispatch, header count clearing
shows return of buffer ownership; neither alone proves correct gameplay action.

Optional native coordinate transform: GOT raw `0x38dab8` points to byte raw
`0x19e8d10`; GOT `0x38dac0` points to float raw `0x13f6c88`. When enabled, the
pump flips Y using height-1-y then calls raw `0x1404c8` and converts coordinates.
Log these globals/current orientation along with source canvas X/Y before
compensating a second time in JS. A direct unit test cannot establish rotation.

[runEngineLoop](<../../web/wasm_engine_worker.js>) currently executes TWO main slices of
10,000,000 instructions plus active background slices in one worker task. Logs
show main slices around1.1s when fast and much slower under load. Incoming input
cannot be handled until that task returns, so this is a concrete seconds-scale
latency risk. After load, adapt to small count/wall-time quanta (e.g. ~10–30ms),
then measure accepted event -> native state update/present latency. Do not use a
HOOK_CODE memory/PC mutation as a yield point. The current looper returns wake
(-1) when no pipe events, so periodic native input pumping is available; it is
not blocked permanently on a host OS poll in this implementation.

## 7. Completion boundary and files

This audit identifies one compelling isolated compatibility implementation:
**client index staging**, not speculative client vertices. The parent may
integrate its new adapter and tests. No shared source or proprietary artifacts
were changed. No browser/gameplay/input response was exercised by this child.

Outstanding verification: scene-mode/geometry guards after map initialization,
first real draw and GL validation, actually presented scene, touch native-state
and gameplay response, clock/rotation under resize and latency with shorter
quanta. The playable milestone remains **a real native scene plus responsive
input**, not READY, shader links, texture uploads, synthetic frontend fallback,
audio test ping or eglSwapBuffers alone.

Without OffscreenCanvas, the [frontend](<../../web/app.js>) currently renders only
[GraphicsBackend](<../../web/webgpu_renderer.js>)'s synthetic fullscreen WGSL pattern
or animated clear. The worker then has no GL canvas/context. This fallback must
be labeled unsupported/demo or replaced with actual native draw transport;
it is not a native game display and should never establish completion.
