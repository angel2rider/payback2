/** Check every ABS64 relocation against the real patched ELF symbol table. */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createWorkerFixture, WEB_DIR } from "./worker_fixture.js";

const fixture = createWorkerFixture();
const { run, engine, constructorCalls } = fixture;
const bytes = fs.readFileSync(path.join(WEB_DIR, "engine", "libpayback2.so"));
fixture.context.elfBytes = bytes;
run("setupMemory(); installAllShims(); installInputShims(); loadElfAndRelocate(elfBytes);");
const base = 0x10000000n;
const shoff = Number(bytes.readBigUInt64LE(0x28));
const shentsize = bytes.readUInt16LE(0x3a);
const shnum = bytes.readUInt16LE(0x3c);
let symtab, strtab;
for (let index = 0; index < shnum; index++) {
  const off = shoff + index * shentsize;
  if (bytes.readUInt32LE(off + 4) !== 11) continue;
  const symOffset = Number(bytes.readBigUInt64LE(off + 0x18));
  symtab = bytes.subarray(symOffset, symOffset + Number(bytes.readBigUInt64LE(off + 0x20)));
  const link = bytes.readUInt32LE(off + 0x28);
  const strOffset = Number(bytes.readBigUInt64LE(shoff + link * shentsize + 0x18));
  strtab = bytes.subarray(strOffset);
}
let checked = 0;
for (let index = 0; index < shnum; index++) {
  const off = shoff + index * shentsize;
  if (bytes.readUInt32LE(off + 4) !== 4) continue;
  const start = Number(bytes.readBigUInt64LE(off + 0x18));
  const length = Number(bytes.readBigUInt64LE(off + 0x20));
  const stride = Number(bytes.readBigUInt64LE(off + 0x38));
  for (let cursor = start; cursor < start + length; cursor += stride) {
    const info = bytes.readBigUInt64LE(cursor + 8);
    if (Number(info & 0xffffffffn) !== 257) continue;
    const symbol = Number(info >> 32n);
    const shndx = symtab.readUInt16LE(symbol * 24 + 6);
    const symbolValue = symtab.readBigUInt64LE(symbol * 24 + 8);
    const addend = bytes.readBigInt64LE(cursor + 16);
    const nameOffset = symtab.readUInt32LE(symbol * 24);
    const name = strtab.subarray(nameOffset, strtab.indexOf(0, nameOffset)).toString();
    let resolved = 0n;
    if (symbol && shndx) resolved = shndx === 0xfff1 ? symbolValue : base + symbolValue;
    else if (name) resolved = BigInt(run(`shims.get(${JSON.stringify(name)})`));
    const address = Number(base + bytes.readBigUInt64LE(cursor));
    const actual = new DataView(engine.mem_read(address, 8).buffer).getBigUint64(0, true);
    assert.equal(actual, BigInt.asUintN(64, resolved + addend), `ABS64 relocation at 0x${address.toString(16)} (${name})`);
    checked++;
  }
}
assert.equal(checked, 1511);
assert.equal(new DataView(engine.mem_read(Number(base + 0x38f3f0n), 8).buffer).getBigUint64(0, true), 0x78000028n);
assert.equal(new DataView(engine.mem_read(0x78000028, 8).buffer).getBigUint64(0, true), 0xdeadbeefcafebaben);
assert.equal(constructorCalls.length, 9);
for (const [name, slot] of [
  ["android_app_swap_input_buffers", 0x38f9d0],
  ["android_app_clear_motion_events", 0x38f9d8],
  ["android_app_clear_key_events", 0x38f9e0]
]) {
  const actual = new DataView(engine.mem_read(Number(base) + slot, 8).buffer).getBigUint64(0, true);
  assert.equal(actual, BigInt(run(`shims.get(${JSON.stringify(name)})`)), `Defined ${name} must bind to browser input bridge`);
}
console.log(`[ELF] All ${checked} ABS64 relocations, canary indirection, nine constructor calls and input overrides pass`);
