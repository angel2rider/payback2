/** Discover which SIMD opcodes are available in this Node's WASM engine. */
const U = n => { const o=[]; do { let b=n&127; n>>>=7; if(n)b|=128; o.push(b);} while(n); return o; };
const sec = (id, p) => [id, ...U(p.length), ...p];
const v128 = [0xfd, 0x0c, ...new Array(16).fill(0)];
const i32c = [0x41, 1];

function tryBody(body) {
  const t = sec(1, [1, 0x60, 0, 0]);
  const f = sec(3, [1, 0]);
  const m = sec(4, [1, 0x70, 0, 0]);
  const e = sec(7, [1, 3, ...new TextEncoder().encode("run"), 0, 0]);
  const locals = [0];
  const c = sec(10, [1, ...U(locals.length + body.length + 1), ...locals, ...body, 0x0b]);
  const bytes = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, ...t, ...f, ...m, ...e, ...c]);
  try { new WebAssembly.Module(bytes); return true; } catch { return false; }
}

const found = {};
for (let op = 0; op <= 0xff; op++) {
  for (let drops = 0; drops <= 3; drops++) {
    const body = [...v128, ...v128, ...i32c, 0xfd, op, ...Array(drops).fill(0x1a)];
    if (tryBody(body)) {
      found[op.toString(16).padStart(2, "0")] = drops;
      break;
    }
  }
}
console.log("SIMD opcode -> extra drops needed:", JSON.stringify(found));
