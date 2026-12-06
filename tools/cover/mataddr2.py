# adrp+add pairing that does NOT require rd==rn: track the last adrp per register and
# resolve any add whose source register still holds a page. This catches the common
# "adrp x8,page; add x0,x8,#off" dispatch form my first pass silently dropped.
import pickle
from elftools.elf.elffile import ELFFile
from capstone import *
f=open('web/engine/libpayback2.so','rb'); elf=ELFFile(f)
sec=elf.get_section_by_name('.text'); base=sec['sh_addr']; data=sec.data()
md=Cs(CS_ARCH_ARM64,CS_MODE_ARM); md.detail=False
page={}   # reg -> (site, page)
out=[]
for ins in md.disasm(data, base):
    mn=ins.mnemonic; ops=ins.op_str
    if mn=='adrp':
        try:
            rd,tgt=ops.split(', ')
            page[rd.strip()]=(ins.address, int(tgt.replace('#',''),16))
        except Exception: pass
    elif mn=='add':
        try:
            p=[x.strip() for x in ops.split(',')]
            rd,rn=p[0],p[1]
            imm = p[2] if len(p)>2 else None
            if imm and imm.startswith('#') and rn in page:
                site,pg=page[rn]
                # a real materialisation: the base reg was loaded nearby (within 64 insns)
                if ins.address-site<=256:
                    out.append((site, pg+int(imm[1:],16), rd))
        except Exception: pass
    elif mn in ('bl','b','ret'):
        page.clear()
pickle.dump(out, open('tools/cover/.out/mataddr2.pkl','wb'))
print("materialisations (rd!=rn allowed):", len(out))
