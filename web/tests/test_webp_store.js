/** Narrow Unicorn regressions for the exact WebP add/store pair. */
import assert from "node:assert/strict";
import MUnicorn from "@alexaltea/unicorn-js/aarch64";

const uc = await MUnicorn();
const engine = new uc.Unicorn(uc.ARCH_ARM64, uc.MODE_ARM);
const codeAddress = 0x10301000;
const storeAddress = codeAddress + 0x404;
const destination = 0x22000000;
const code = [
  0x29, 0x06, 0x00, 0x91, // add x9, x17, #1
  0x48, 0x6b, 0x31, 0x38, // strb w8, [x26, x17]
  0xc0, 0x03, 0x5f, 0xd6  // ret
];
try {
  engine.mem_map(codeAddress, 0x1000, uc.PROT_ALL);
  engine.mem_map(destination, 0x1000, uc.PROT_ALL);
  engine.mem_write(storeAddress, code);
  engine.reg_write_i64(uc.ARM64_REG_LR, BigInt(codeAddress + 0x800));
  engine.reg_write_i64(uc.ARM64_REG_X26, BigInt(destination));
  engine.reg_write_i64(uc.ARM64_REG_X17, 0x55n);
  engine.reg_write_i64(uc.ARM64_REG_X8, 0x1234n);
  engine.emu_start(storeAddress, codeAddress + 0x800, 0, 100);
  assert.equal(engine.reg_read_i64(uc.ARM64_REG_X9), 0x56n);
  assert.equal(engine.mem_read(destination + 0x55, 1)[0], 0x34);
  console.log("[WebP store] Exact add/strb pair executes and writes a mapped destination");

  let invalidAccess;
  const invalidHook = uc.HOOK_MEM_INVALID || uc.HOOK_MEM_UNMAPPED;
  assert.ok(invalidHook, "Unicorn invalid-memory hook must exist");
  engine.hook_add(invalidHook, (handle, type, address, size, value) => {
    invalidAccess = { type, address: Number(address), size, value };
    return false;
  });
  engine.reg_write_i64(uc.ARM64_REG_X26, 0x40000000n);
  assert.throws(() => engine.emu_start(storeAddress, codeAddress + 0x800, 0, 100));
  assert.equal(invalidAccess?.address, 0x40000055);
  assert.equal(invalidAccess?.size, 1);
  console.log("[WebP store] Invalid-memory hook reports guest write address and size");
} finally {
  engine.close();
}
