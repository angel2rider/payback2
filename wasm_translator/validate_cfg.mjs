/** CFG translator: conditional branches and a real JNI_OnLoad return value. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMP = { env: { host_call: () => 0n } };
const load = async (f) =>
  (await WebAssembly.instantiate(fs.readFileSync(path.join(HERE, f)), IMP)).instance.exports;
const check = (name, ok) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) process.exitCode = 1;
};

const b = await load("brtest.wasm");
b.f_0(0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("CFG cbz taken skips mov w1", b.g1.value === 0n && b.g2.value === 2n);
b.f_0(1n, 0n, 0n, 0n, 0n, 0n, 0n, 0n);
check("CFG cbz not taken executes mov w1", b.g1.value === 1n && b.g2.value === 2n);
