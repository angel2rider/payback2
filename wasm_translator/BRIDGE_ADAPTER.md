# Host adapter → real web shims

The translator emits `env.host_call(addr, X0..X7) -> i64` for every `bl`
whose target is outside the translated range. This directory now resolves
those targets to imported symbol names and dispatches them to the **real**
`web/*_bridge.js` shims instead of dummy values.

## 1. Generate the PLT/GOT symbol map

```sh
python3 make_symbol_map.py --so ../web/engine/libpayback2.so --out symbol_map.json
```

Pure stdlib ELF64 parser. It decodes each AArch64 PLT stub's `adrp` + `ldr`
immediates to recover the `.got.plt` slot, joins it with dynamic relocations
(`JUMP_SLOT`, `GLOB_DAT`, `IRELATIVE`), and writes a flat JSON map with `0x…`,
bare-hex and decimal keys. Example: `0x378880 -> glClearColor`,
`0x379610 -> powf`, `0x378850 -> android_app_swap_input_buffers`.

## 2. Wire the adapter into a translated instance

`host_call` is called during instantiation only if the module runs code at
startup, so create the adapter just after `WebAssembly.instantiate`:

```js
import { createHostAdapter } from "./host_adapter.mjs";
import { installAllBridges } from "./shim_registry.mjs";

let adapter;
const host = (addr, ...regs) => adapter(addr, ...regs);
const { instance } = await WebAssembly.instantiate(wasmBytes, { env: { host_call: host } });
adapter = createHostAdapter(instance, symbolMap, { /* alloc?, extra?, onError? */ });

const bridges = installAllBridges({
  register: adapter.register,   // == replaceShim(name, fn)
  engine:   adapter.engine,     // WASM-backed Unicorn-like engine
  uc:       adapter.uc,         // lightweight ARM64 register constants
  gl:       myWebGLOrNull,      // null => bridge no-ops / zero queries
});
```

`installBridges` (GLES + math only) and `installInputBridge` can be used
separately. The GLES installer needs the seven resource `Map`s; defaults are
created automatically. AAPCS64 float arguments are read from S0..S7 via the
engine, so translated modules must export their `s0..s31` globals (they do).

`createEngine` maps adapter register IDs to globals as follows:

| register | backing store |
|---|---|
| X0..X30, SP (`0..31`) | exported `g0..g31` i64 globals |
| S0..S31 (`64..95`) | exported `s0..s31` f32 globals, raw-bit access |
| D/Q and PC | JS shadow register file |

`mem_read`/`mem_write` can grow linear memory up to 1 GiB (`maxMemoryBytes`
option). Built-in `memset`/`memcpy`/`malloc`/`free` remain available and are
overridable through `options.extra` or `register()`.

## 3. Validate

```sh
./run_bridge_validation.sh
# or, if symbol_map.json is already current:
node validate_bridges.mjs
```

`validate_bridges.mjs` builds a two-instruction `bl glClearColor@plt;
bl powf@plt` blob, translates it with `translate.py`, instantiates it with the
full adapter + real bridges, and checks that `glClearColor` reaches a mock GL
with S0..S3 args, that `powf(2,10)` writes S0 = 1024, and that the input bridge
swap/clear shims dispatch through `host_call`. No browser is launched.

## Browser-safe path

`browser_shim_registry.mjs` mirrors the Node registry without any `node:`
imports: it `fetch`es the three classic scripts, evaluates each with a private
`self`, and installs their handlers through `adapter.register()`. WebGL is
injected as `gl` (a `null` context is allowed). `installAllBridges` is async;
`fetchImpl` can be injected to serve scripts from another source (used by the
Node validation script).

`host_adapter.mjs` loads `alias_map.json`, which supplies the seven PLT stubs
whose `.got.plt` slots have no dynamic relocation (PairIP oracle holes; names
recovered from `wasm_engine_worker.js`'s oracle table): `sprintf`,
`pthread_mutex_lock/unlock`, `ftell`, `fseek`, `fwrite`, `rename`. `symbol_map.json`
entries always take precedence. Built-in fallbacks for `strlen`, `strcpy`,
`sinf`, and the two Android input filter setters are also registered.

`browser_host.mjs` wraps both pieces: `createBrowserHostAdapter(instance,
symbolMap, { gl })` returns the adapter, its installed bridges, and a ready
`host_call` function.

`node validate_bridge_browser.mjs` checks this path end-to-end (13 checks,
including the default `fetch` path and the one-call helper); it is also appended
to `run_all.sh`. No browser is launched.

## Limitations

- The GL object is supplied by the caller; a `null` GL exercises no-op
  behaviour only. Real rendering still needs a WebGL context in the host.
- PLT map covers imported symbols; direct calls to functions defined inside
  the `.so` are still handled by the translator's internal `call` path.
- `uc` constants are adapter-local IDs, not Unicorn's numeric ABI values; the
  bridges only use them as opaque keys passed back to the engine.
