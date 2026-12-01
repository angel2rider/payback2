/** Adapter-local ARM64 register ids shared by the host adapter and bridge shims.
 *
 * These are *adapter register ids*, chosen so WASM globals stay directly
 * addressable: g0..g31 hold X0..X30/SP, s0..s31 hold S0..S31 (f32), and the
 * D/Q registers are kept in a JS shadow file by the engine. The bridges only
 * use these values as opaque keys passed back to reg_read_i64 / reg_write_i64,
 * so the exact numbers never escape this layer.
 *
 * Kept in a dependency-free module so both shim_registry.mjs (Node) and
 * browser_shim_registry.mjs (browser-safe) can re-export it.
 */
export function createUnicornConstants() {
  const uc = { ARM64_REG_INVALID: -1, UC_ARCH_ARM64: 1, UC_MODE_LITTLE_ENDIAN: 0 };
  for (let i = 0; i <= 30; i++) uc[`ARM64_REG_X${i}`] = i;
  uc.ARM64_REG_SP = 31;
  uc.ARM64_REG_PC = 32;
  uc.ARM64_REG_FP = 29;
  uc.ARM64_REG_LR = 30;
  for (let i = 0; i < 32; i++) {
    uc[`ARM64_REG_W${i}`] = i <= 30 ? i : 31;
    uc[`ARM64_REG_S${i}`] = 64 + i;
    uc[`ARM64_REG_D${i}`] = 96 + i;
    uc[`ARM64_REG_Q${i}`] = 128 + i;
  }
  return Object.freeze(uc);
}
