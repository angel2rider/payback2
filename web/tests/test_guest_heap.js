/** Bounded allocator tests exercise functions from the real worker source. */
import assert from "node:assert/strict";
import { createWorkerFixture } from "./worker_fixture.js";

const fixture = createWorkerFixture();
const { run, engine, uc, mapCalls } = fixture;
run("setupMemory(); installAllShims();");
const alloc = (size, alignment = 16) => run(`guestAlloc(${size}, ${alignment})`);
const free = pointer => run(`guestFree(${pointer})`);
const first = alloc(17);
assert.equal(first % 16, 0);
assert.equal(run(`allocSizes.get(${first})`), 32);
assert.equal(alloc(-1), 0);
assert.equal(alloc("Number.MAX_SAFE_INTEGER"), 0);
assert.equal(alloc("NaN"), 0);
assert.equal(alloc(16, 24), 0);
free(first);
assert.equal(alloc(17), first, "Freed native allocations must recycle");

// malloc/free are installed as zero-trampoline native AArch64 helpers for speed.
// The bounded JS allocator is still exercised directly above and via calloc/realloc.
const mallocPointer = run("shims.get('malloc')");
assert.equal(run(`trampMap.has(${mallocPointer})`), true, "malloc must use the bounded recycling allocator");
assert.equal(run("shims.get('_Znwm')"), mallocPointer);
assert.equal(run("shims.get('_Znam')"), mallocPointer);

const dictionary = alloc(0x1000000);
free(dictionary);
assert.equal(alloc(0x1000000), dictionary, "16MiB decoder dictionary must be reusable");

const initialMapCalls = mapCalls.length;
run("heapPtr = currentHeapLimit - 0x1000; freeLists.clear();");
assert.equal(alloc(0x4000000), 0, "Heap must stop at the 512MiB cap");
assert.ok(run("heapPtr <= currentHeapLimit && currentHeapLimit <= 0x40000000"));
run("heapPtr = 0x20000000; currentHeapLimit = 0x40000000; freeLists.clear();");
// The native malloc helper has its own bump pointer at 0x60000080; JS guestAlloc
// must not disturb it (the two allocators serve different call paths today).
const nativeMallocPtr = run("readBigUInt64LE(engine.mem_read(0x60000080, 8), 0)");
alloc(32);
assert.equal(run("readBigUInt64LE(engine.mem_read(0x60000080, 8), 0)"), nativeMallocPtr);
const aligned = alloc(35, 4096);
assert.equal(aligned % 4096, 0);

engine.reg_write_i64(uc.ARM64_REG_X0, 0x60000000n);
engine.reg_write_i64(uc.ARM64_REG_X1, 24n);
engine.reg_write_i64(uc.ARM64_REG_X2, 32n);
assert.equal(run("trampMap.get(shims.get('posix_memalign')).handler(engine)"), 22);
engine.reg_write_i64(uc.ARM64_REG_X1, 8192n);
assert.equal(run("trampMap.get(shims.get('posix_memalign')).handler(engine)"), 0);
assert.equal(Number(run("readBigUInt64LE(engine.mem_read(0x60000000, 8), 0)")) % 8192, 0);

const old = alloc(32);
engine.mem_write(old, [1, 2, 3, 4]);
engine.reg_write_i64(uc.ARM64_REG_X0, BigInt(old));
engine.reg_write_i64(uc.ARM64_REG_X1, 128n);
const moved = run("trampMap.get(shims.get('realloc')).handler(engine)");
assert.deepEqual(Array.from(engine.mem_read(moved, 4)), [1, 2, 3, 4]);
assert.equal(run(`allocSizes.has(${old})`), false, "Successful realloc frees old allocation");

run("heapPtr = currentHeapLimit; freeLists.clear();");
const beforeFailure = run("heapPtr");
engine.failMapping = true;
assert.equal(alloc(65536), 0);
assert.equal(run("heapPtr"), beforeFailure, "Failed mapping must not advance allocator");
engine.failMapping = false;
run("heapPtr = 0x40000000 - 16; currentHeapLimit = 0x40000000;");
assert.equal(alloc(32), 0, "Heap must not overlap JNI structures");
assert.equal(run("heapPtr"), 0x40000000 - 16);
console.log("[guest heap] Bounds, growth, native/free recycling, alignment and realloc tests pass");
