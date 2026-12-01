/** Exact floating-comparison function block split, with no game payload embedded. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import MUnicorn from "@alexaltea/unicorn-js/aarch64";
const WEB_DIR=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const elf=fs.readFileSync(path.join(WEB_DIR,"engine","libpayback2.so"));
const start=0x10213d70,end=0x10213f78;
const sites=[0x213db4,0x213ddc,0x213e08,0x213e40,0x213e68,0x213e94,0x213ebc,0x213ee8,0x213f10,0x213f3c,0x213f64];
function original(address,size){
 const phoff=Number(elf.readBigUInt64LE(0x20));
 for(let i=0;i<elf.readUInt16LE(0x38);i++){
  const p=phoff+i*elf.readUInt16LE(0x36);if(elf.readUInt32LE(p)!==1)continue;
  const va=Number(elf.readBigUInt64LE(p+0x10));
  if(address>=va&&address+size<=va+Number(elf.readBigUInt64LE(p+0x20))){
   const off=Number(elf.readBigUInt64LE(p+8))+address-va;return elf.subarray(off,off+size);
  }
 }throw new Error("Instruction range not file-backed");
}
function branch(from,to){const d=to-from;assert.ok(d%4===0&&d>=-0x8000000&&d<0x8000000);const b=new Uint8Array(4);new DataView(b.buffer).setUint32(0,(0x14000000|((d/4)&0x3ffffff))>>>0,true);return b;}
const inputs=[Array(36).fill(0),Array(36).fill(100),Array.from({length:36},(_,i)=>i%2?101:99),Array.from({length:36},(_,i)=>[NaN,Infinity,-Infinity,99.99999,100,-0][i%6])];
const comparisonCode=original(start-0x10000000,end-start);
const weights=[10]; // First MOV/CSEL term; subsequent weights are the native W-ADD immediates.
for(let offset=0;offset<comparisonCode.length;offset+=4){
 const word=new DataView(comparisonCode.buffer,comparisonCode.byteOffset+offset,4).getUint32(0,true);
 if((word&0xff000000)===0x11000000) weights.push(((word>>>10)&0xfff)*(word&(1<<22)?4096:1));
}
assert.equal(weights.length,36);
let expectedNativeFailure=false;
for(let caseIndex=0;caseIndex<inputs.length;caseIndex++){
 let reference;
 for(const mode of ["single-step",...(caseIndex===0?["long-block"]:[]),"split-block"]){
  const uc=await MUnicorn(),e=new uc.Unicorn(uc.ARCH_ARM64,uc.MODE_ARM);const scratch=uc._malloc(16);
  try{
   e.mem_map(0x10213000,0x1000,uc.PROT_ALL);e.mem_write(start,original(start-0x10000000,end-start));
   e.mem_map(0x1245c000,0x2000,uc.PROT_ALL);
   const data=new Uint8Array(36*4),dv=new DataView(data.buffer);inputs[caseIndex].forEach((v,i)=>dv.setFloat32(i*4,v,true));e.mem_write(0x1245ce58,data);
   e.reg_write_i64(uc.ARM64_REG_X0,0x1234n);e.reg_write_i64(uc.ARM64_REG_NZCV,0x80000000n);
   if(mode==="split-block"){
    e.mem_map(0x14000000,0x1000,uc.PROT_ALL);let t=0x14000000;
    for(const raw of sites){const addr=0x10000000+raw,op=original(raw,4),word=new DataView(op.buffer,op.byteOffset,4).getUint32(0,true);
     assert.equal((word&0x7f000000)>>>0,0x11000000,"Only flag-preserving ADD-immediate is relocated");
     e.mem_write(t,op);e.mem_write(t+4,branch(t+4,addr+4));e.mem_write(addr,branch(addr,t));t+=8;
    }
   }
   if(mode==="single-step")for(let pc=start;pc<end;pc+=4){e.emu_start(pc,pc+4,0,1);assert.equal(e.reg_read_i64(uc.ARM64_REG_PC),BigInt(pc+4));}
   else e.emu_start(start,end,0,1000);
   const handle=uc.getValue(e.handle_ptr,"*");
   const gp=Array.from({length:31},(_,i)=>BigInt.asUintN(64,e.reg_read_i64(uc["ARM64_REG_X"+i])).toString(16));
   const q=Array.from({length:32},(_,i)=>{uc.ccall("uc_reg_read","number",["pointer","number","pointer"],[handle,uc["ARM64_REG_Q"+i],scratch]);return[uc.getValue(scratch,"i64"),uc.getValue(scratch+8,"i64")].map(v=>BigInt.asUintN(64,v).toString(16));});
   const result={gp,q,nzcv:e.reg_read_i64(uc.ARM64_REG_NZCV).toString(16),fpcr:e.reg_read_i64(uc.ARM64_REG_FPCR).toString(16),fpsr:e.reg_read_i64(uc.ARM64_REG_FPSR).toString(16),bytes:Array.from(e.mem_read(0x1245ce58,data.length))};
   const expectedScore=inputs[caseIndex].reduce((sum,v,i)=>sum+(Math.fround(v)>=100?weights[i]:0),0);
   assert.equal(Number(e.reg_read_i64(uc.ARM64_REG_X0)),expectedScore);
   if(mode==="single-step")reference=result;else assert.deepEqual(result,reference);
   console.log("[comparison block]",caseIndex,mode,"PASS",{score:expectedScore});
  }catch(error){
   if(mode==="long-block"&&error instanceof WebAssembly.RuntimeError){expectedNativeFailure=true;console.log("[comparison block] native long block reproduces host trap");}
   else throw error;
  }finally{try{uc._free(scratch);e.close();}catch(error){console.warn("[comparison cleanup]",String(error));}}
 }
}
assert.ok(expectedNativeFailure,"Known long-block trap must reproduce");
console.log("[comparison block] All finite, threshold and IEEE cases preserve exact registers/flags/input bytes");
