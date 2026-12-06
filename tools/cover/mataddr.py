# One pass over .text: materialise adrp+add address pairs. This is the reusable artifact
# every "who reaches this by indirect dispatch" question needs.
import struct,pickle,sys
from elftools.elf.elffile import ELFFile
from capstone import *
f=open('web/engine/libpayback2.so','rb'); elf=ELFFile(f)
sec=elf.get_section_by_name('.text'); base=sec['sh_addr']; data=sec.data()
md=Cs(CS_ARCH_ARM64,CS_MODE_ARM); md.detail=False
pend={}   # reg -> (site, page) from the most recent adrp
out=[]
for ins in md.disasm(data, base):
    mn=ins.mnemonic; ops=ins.op_str
    if mn=='adrp':
        try:
            rd,tgt=ops.split(', ')
            page=int(tgt.replace('#',''),16)
            pend[rd.strip()]=(ins.address,page)
        except Exception: pass
    elif mn=='add':
        try:
            parts=[p.strip() for p in ops.split(',')]
            rd,rn,imm=parts[0],parts[1],parts[2]
            if rd==rn and rd in pend and imm.startswith('#'):
                site,page=pend[rd]; out.append((site, page+int(imm[1:],16), rd))
        except Exception: pass
    elif mn in ('ldr','ldrb','ldrh','ldrsw','str','stp','ldp','strb','strh'):
        pass
pickle.dump(out, open('tools/cover/.out/mataddr.pkl','wb'))
print("materialisations:",len(out))
