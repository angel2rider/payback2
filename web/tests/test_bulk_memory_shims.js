/** Bulk allocator shims must preserve data instead of silently dropping >32MiB. */
import assert from 'node:assert/strict';
import {createWorkerFixture} from './worker_fixture.js';
const {run,engine,uc}=createWorkerFixture();run('setupMemory(); installAllShims();');
const originalWrite=engine.mem_write.bind(engine),originalRead=engine.mem_read.bind(engine);
const writes=[],reads=[];
let failWrite=false;
engine.mem_write=(address,bytes)=>{
 if(address>=0x20000000&&address<0x60000000){
  if(failWrite)throw new Error('Injected bulk write error');
  writes.push({address,size:bytes.length,first:bytes[0],last:bytes[bytes.length-1]});
  // Sparse endpoints retain relevant values without allocating a huge fixture.
  if(bytes.length){originalWrite(address,bytes.subarray?bytes.subarray(0,1):bytes.slice(0,1));originalWrite(address+bytes.length-1,bytes.subarray?bytes.subarray(bytes.length-1):bytes.slice(bytes.length-1));}
 }else originalWrite(address,bytes);
};
let patternedReads=false;
engine.mem_read=(address,size)=>{
 if(patternedReads&&address>=0x20000000&&address<0x60000000){reads.push({address,size});return new Uint8Array(size).fill(0xa5);}
 return originalRead(address,size);
};
function invoke(name,args){args.forEach((value,i)=>engine.reg_write_i64(uc['ARM64_REG_X'+i],BigInt(value)));return run(`trampMap.get(shims.get(${JSON.stringify(name)})).handler(engine)`);}
const size=40*1024*1024+7;
const pointer=invoke('calloc',[1,size]);assert.ok(pointer);
assert.equal(writes.reduce((sum,w)=>sum+w.size,0),size);
assert.ok(writes.every(w=>w.first===0&&w.last===0));
assert.equal(originalRead(pointer,1)[0],0);assert.equal(originalRead(pointer+size-1,1)[0],0);
const beforeInvalid=run('heapPtr');
assert.equal(invoke('calloc',[Number.MAX_SAFE_INTEGER,2]),0);
assert.equal(invoke('calloc',[-1,4]),0);
assert.equal(run('heapPtr'),beforeInvalid);
assert.equal(invoke('realloc',[pointer,-1]),0);
assert.ok(run(`allocSizes.has(${pointer})`));
writes.length=0;patternedReads=true;
const resized=invoke('realloc',[pointer,80*1024*1024]);assert.ok(resized);
assert.equal(reads.reduce((sum,r)=>sum+r.size,0),64*1024*1024);
assert.equal(writes.reduce((sum,w)=>sum+w.size,0),64*1024*1024);
assert.ok(writes.every(w=>w.first===0xa5&&w.last===0xa5));
assert.equal(run(`allocSizes.has(${pointer})`),false);
patternedReads=false;failWrite=true;
assert.throws(()=>invoke('calloc',[1,32]),/Injected bulk write error/);
console.log('[bulk memory] Large calloc/realloc transfers, overflow bounds and error propagation pass');
