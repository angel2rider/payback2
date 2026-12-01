/** Real native map-table transform: long-block vs byte-identical Q-store splits. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import MUnicorn from '@alexaltea/unicorn-js/aarch64';
const WEB=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const elf=fs.readFileSync(path.join(WEB,'engine','libpayback2.so'));
const start=0x10260088,end=0x10260494;
function original(address,size){const phoff=Number(elf.readBigUInt64LE(0x20));for(let i=0;i<elf.readUInt16LE(0x38);i++){const p=phoff+i*elf.readUInt16LE(0x36);if(elf.readUInt32LE(p)!==1)continue;const va=Number(elf.readBigUInt64LE(p+0x10));if(address>=va&&address+size<=va+Number(elf.readBigUInt64LE(p+0x20))){const off=Number(elf.readBigUInt64LE(p+8))+address-va;return elf.subarray(off,off+size);}}throw new Error('Range not file backed');}
function branch(from,to){const delta=to-from;assert.ok(delta%4===0&&delta>=-0x8000000&&delta<0x8000000);const out=new Uint8Array(4);new DataView(out.buffer).setUint32(0,(0x14000000|((delta/4)&0x3ffffff))>>>0,true);return out;}
const code=original(start-0x10000000,end-start),stores=[];
for(let off=0;off<code.length;off+=4){const word=new DataView(code.buffer,code.byteOffset+off,4).getUint32(0,true);if(((word&0xffc00000)>>>0)===0xad000000)stores.push(start+off);}
assert.equal(stores.length,48);
const splits=stores.filter((_,i)=>i%2===1);
console.log('[map-table] Exact Q-store split sites:',splits.map(address=>'0x'+(address-0x10000000).toString(16)).join(','));
let reproduced=false;
for(const pattern of [0,1,2,3]){let reference;for(const mode of ['single-step',...(pattern===0?['long-block']:[]),'split-block']){
 const uc=await MUnicorn(),e=new uc.Unicorn(uc.ARCH_ARM64,uc.MODE_ARM),scratch=uc._malloc(16);
 try{
  e.mem_map(0x10260000,0x1000,uc.PROT_ALL);e.mem_write(start,code);
  e.mem_map(0x10063000,0x2000,uc.PROT_ALL);e.mem_write(0x10063000,original(0x63000,0x2000));
  e.mem_map(0x20000000,0x1000,uc.PROT_ALL);
  e.mem_map(0x12495000,0x4000,uc.PROT_ALL);
  const input=new Uint8Array(0x180),view=new DataView(input.buffer);
  for(let i=0;i<input.length/2;i++)view.setUint16(i*2,pattern===0?0:pattern===1?65535:pattern===2?(i*997)&65535:(i*131+i*i*17+23)&65535,true);
  e.mem_write(0x20000000,input);e.reg_write_i64(uc.ARM64_REG_X0,0x20000000n);e.reg_write_i64(uc.ARM64_REG_NZCV,0x80000000n);
  if(mode==='split-block'){e.mem_map(0x14000000,0x1000,uc.PROT_ALL);let thunk=0x14000000;for(const address of splits){const op=original(address-0x10000000,4);e.mem_write(thunk,op);e.mem_write(thunk+4,branch(thunk+4,address+4));e.mem_write(address,branch(address,thunk));thunk+=8;}}
  if(mode==='single-step')for(let pc=start;pc<end;pc+=4){e.emu_start(pc,pc+4,0,1);assert.equal(e.reg_read_i64(uc.ARM64_REG_PC),BigInt(pc+4));}
  else e.emu_start(start,end,0,2000);
  const handle=uc.getValue(e.handle_ptr,'*');
  const state={gp:Array.from({length:31},(_,i)=>BigInt.asUintN(64,e.reg_read_i64(uc['ARM64_REG_X'+i])).toString(16)),q:Array.from({length:32},(_,i)=>{uc.ccall('uc_reg_read','number',['pointer','number','pointer'],[handle,uc['ARM64_REG_Q'+i],scratch]);return [uc.getValue(scratch,'i64'),uc.getValue(scratch+8,'i64')].map(v=>BigInt.asUintN(64,v).toString(16));}),nzcv:e.reg_read_i64(uc.ARM64_REG_NZCV).toString(16),fpcr:e.reg_read_i64(uc.ARM64_REG_FPCR).toString(16),fpsr:e.reg_read_i64(uc.ARM64_REG_FPSR).toString(16),output:Array.from(e.mem_read(0x12495000,0x4000)),input:Array.from(e.mem_read(0x20000000,input.length)),constants:Array.from(e.mem_read(0x10063000,0x2000))};
  assert.deepEqual(state.input,Array.from(input));assert.equal(e.reg_read_i64(uc.ARM64_REG_X0),0x20000180n);
  if(mode==='single-step')reference=state;else assert.deepEqual(state,reference);
  console.log('[map-table]',pattern,mode,'PASS');
 }catch(error){if(mode==='long-block'&&error instanceof WebAssembly.RuntimeError){reproduced=true;console.log('[map-table] Native long block reproduces host trap');}else throw error;}
 finally{try{uc._free(scratch);e.close();}catch(error){console.warn('[map-table cleanup]',String(error));}}
}}
assert.ok(reproduced,'Observed long-block failure must reproduce');
console.log('[map-table] All GP/Q/flags and complete tables preserve exact native initialization');
