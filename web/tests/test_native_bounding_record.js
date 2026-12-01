/** Native triangle bounding-record block: preserve metadata, FP flags and all bytes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import MUnicorn from '@alexaltea/unicorn-js/aarch64';
const WEB=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),elf=fs.readFileSync(path.join(WEB,'engine','libpayback2.so'));
const start=0x1026e8d0,end=0x1026e9e0;
const sites=[0x26e928,0x26e938,0x26e958,0x26e97c,0x26e98c,0x26e99c,0x26e9bc,0x26e9dc];
function original(address,size){const ph=Number(elf.readBigUInt64LE(0x20));for(let i=0;i<elf.readUInt16LE(0x38);i++){const p=ph+i*elf.readUInt16LE(0x36);if(elf.readUInt32LE(p)!==1)continue;const va=Number(elf.readBigUInt64LE(p+0x10));if(address>=va&&address+size<=va+Number(elf.readBigUInt64LE(p+0x20))){const off=Number(elf.readBigUInt64LE(p+8))+address-va;return elf.subarray(off,off+size);}}throw new Error('Not file backed');}
function branch(from,to){const d=to-from;assert.ok(d%4===0&&d>=-0x8000000&&d<0x8000000);const b=new Uint8Array(4);new DataView(b.buffer).setUint32(0,(0x14000000|((d/4)&0x3ffffff))>>>0,true);return b;}
const inputs=[[[0,0,0],[1,2,3],[-1,-2,-3]],[[20,10,5],[20,10,5],[20,10,5]],[[NaN,-Infinity,-0],[Infinity,7,0],[6,NaN,Infinity]],[[1.23456,-5.23,19],[10,-20,30],[-20,40,-50]]];
let trapped=false;
for(let caseIndex=0;caseIndex<inputs.length;caseIndex++){let reference;for(const mode of ['single-step',...(caseIndex===0?['long-block']:[]),'split-block']){
 const uc=await MUnicorn(),e=new uc.Unicorn(uc.ARCH_ARM64,uc.MODE_ARM),scratch=uc._malloc(16);
 try{
  e.mem_map(0x1026e000,0x1000,uc.PROT_ALL);e.mem_write(start,original(start-0x10000000,end-start));e.mem_map(0x20000000,0x4000,uc.PROT_ALL);
  const out=0x20000000,a=0x20001000,b=0x20001020,c=0x20001040,sp=0x20003000;
  e.mem_write(out,new Uint8Array(0x58).fill(0xab));
  inputs[caseIndex].forEach((v,i)=>{const bytes=new Uint8Array(12),dv=new DataView(bytes.buffer);v.forEach((f,j)=>dv.setFloat32(j*4,f,true));e.mem_write([a,b,c][i],bytes);});
  const pointer=new Uint8Array(8);new DataView(pointer.buffer).setBigUint64(0,BigInt(c),true);e.mem_write(sp,pointer);
  const args=[out,3,123456,5,a,7,b,9];args.forEach((v,i)=>e.reg_write_i64(uc['ARM64_REG_X'+i],BigInt(v)));e.reg_write_i64(uc.ARM64_REG_SP,BigInt(sp));e.reg_write_i64(uc.ARM64_REG_NZCV,0x80000000n);
  if(mode==='split-block'){e.mem_map(0x14000000,0x1000,uc.PROT_ALL);let thunk=0x14000000;for(const raw of sites){const addr=0x10000000+raw,op=original(raw,4),word=new DataView(op.buffer,op.byteOffset,4).getUint32(0,true);assert.equal((word&0xbf000000)>>>0,0xbd000000);e.mem_write(thunk,op);e.mem_write(thunk+4,branch(thunk+4,addr+4));e.mem_write(addr,branch(addr,thunk));thunk+=8;}}
  if(mode==='single-step')for(let pc=start;pc<end;pc+=4){e.emu_start(pc,pc+4,0,1);assert.equal(e.reg_read_i64(uc.ARM64_REG_PC),BigInt(pc+4));}else e.emu_start(start,end,0,1000);
  const handle=uc.getValue(e.handle_ptr,'*');const state={gp:Array.from({length:31},(_,i)=>BigInt.asUintN(64,e.reg_read_i64(uc['ARM64_REG_X'+i])).toString(16)),q:Array.from({length:32},(_,i)=>{uc.ccall('uc_reg_read','number',['pointer','number','pointer'],[handle,uc['ARM64_REG_Q'+i],scratch]);return[uc.getValue(scratch,'i64'),uc.getValue(scratch+8,'i64')].map(v=>BigInt.asUintN(64,v).toString(16));}),nzcv:e.reg_read_i64(uc.ARM64_REG_NZCV).toString(16),fpcr:e.reg_read_i64(uc.ARM64_REG_FPCR).toString(16),fpsr:e.reg_read_i64(uc.ARM64_REG_FPSR).toString(16),bytes:Array.from(e.mem_read(0x20000000,0x4000))};
  const record=e.mem_read(out,0x58),dv=new DataView(record.buffer);assert.equal(record[3],3);assert.equal(dv.getUint32(0x3c,true),123456);assert.equal(dv.getUint16(0x34,true),5);assert.equal(dv.getUint16(0x36,true),7);assert.equal(dv.getUint16(0x38,true),9);
  if(mode==='single-step')reference=state;else assert.deepEqual(state,reference);console.log('[bounding record]',caseIndex,mode,'PASS');
 }catch(error){if(mode==='long-block'&&error instanceof WebAssembly.RuntimeError){trapped=true;console.log('[bounding record] Native long block reproduces host trap');}else throw error;}
 finally{try{uc._free(scratch);e.close();}catch(error){console.warn('[bounding cleanup]',String(error));}}
}}
assert.ok(trapped);console.log('[bounding record] All metadata/bounds, registers, flags and input/output bytes preserved');
