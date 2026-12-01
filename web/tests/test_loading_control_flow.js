/** Native loading flow/flag ownership must not be overridden by debug shortcuts. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createWorkerFixture,WEB_DIR} from './worker_fixture.js';
const fixture=createWorkerFixture(),{run,engine,hooks,uc}=fixture;
fixture.context.elfBytes=fs.readFileSync(path.join(WEB_DIR,'engine','libpayback2.so'));
run('setupMemory(); installAllShims(); installInputShims(); loadElfAndRelocate(elfBytes);');
const base=0x10000000;
const instruction=new DataView(engine.mem_read(base+0x22a0c4,4).buffer).getUint32(0,true);
assert.equal(instruction,0x3707fef6,'Original loading TBNZ must remain');
const originalCall = new DataView(engine.mem_read(base+0x2298cc,4).buffer).getUint32(0,true);
assert.equal((originalCall & 0xfc000000) >>> 0, 0x94000000, 'Original character initialization BL must remain');
const immediate = originalCall & 0x03ffffff;
assert.equal(base+0x2298cc+(immediate&0x02000000?immediate-0x04000000:immediate)*4,
  base+0xf8ca4, 'Original loader must call the real character initializer');
assert.equal(engine.mem_read(base+0x2464eb8,1)[0],0,'GPU READY must not be forged at boot');
assert.equal(hooks.some(args=>args[0]===uc.HOOK_CODE&&args[3]===base+0x2298cc),false,'No cross-function scene jump hook');
const watched=[0x226404,0x22a384,0x22a3a4,0x229c18].map(a=>base+a);
for(const address of watched){
 const hook=hooks.find(args=>args[0]===uc.HOOK_CODE&&args[3]===address);assert.ok(hook);
 engine.mem_write(base+0x2464eb5,[1]);engine.mem_write(base+0x2464eb8,[0]);engine.reg_write_i64(uc.ARM64_REG_PC,BigInt(address));engine.reg_write_i64(uc.ARM64_REG_SP,0x705fe000n);
 hook[1](engine,BigInt(address),4);
 assert.equal(engine.mem_read(base+0x2464eb5,1)[0],1,'Milestone must not clear BUSY');
 assert.equal(engine.mem_read(base+0x2464eb8,1)[0],0,'Milestone must not publish READY');
 assert.equal(engine.reg_read_i64(uc.ARM64_REG_PC),BigInt(address),'Milestone must not force STOP');
 assert.equal(engine.reg_read_i64(uc.ARM64_REG_SP),0x705fe000n);
}
console.log('[loading flow] Native calls/waits/flags remain intact; all transition diagnostics are read-only');
