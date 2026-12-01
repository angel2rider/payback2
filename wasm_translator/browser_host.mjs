/** One-call browser wiring for a translated AArch64 -> WASM instance.
 *
 * Instantiation order note: `host_call` is needed while the module is being
 * instantiated, but the adapter needs the instance's globals/memory. Use a
 * closure like the one below, then call createBrowserHostAdapter with the
 * resolved instance:
 *
 *   let adapter;
 *   const host = (addr, ...regs) => adapter(addr, ...regs);
 *   const { instance } = await WebAssembly.instantiate(bytes, { env: { host_call: host } });
 *   ({ adapter } = await createBrowserHostAdapter(instance, symbolMap, {
 *     gl: canvas.getContext("webgl2"),
 *   }));
 *
 * No `node:` imports and no browser launch; scripts are fetched by the
 * browser-safe registry.
 */
import { createHostAdapter } from "./host_adapter.mjs";
import { installAllBridges } from "./browser_shim_registry.mjs";

export async function createBrowserHostAdapter(instance, symbolMap = {}, options = {}) {
  const adapter = createHostAdapter(instance, symbolMap, options);
  const bridges = await installAllBridges({
    register: adapter.register,
    engine: adapter.engine,
    uc: adapter.uc,
    gl: options.gl ?? null,
    fetchImpl: options.fetchImpl,
    webUrl: options.webUrl,
    options: options.bridgeOptions || {},
  });
  return { adapter, bridges, host_call: adapter };
}
