"""Dump the engine's own symbol table and cross-reference it with coverage.
The .so carries 2,532 named symbols; naming the never-executed functions turns the
'unknown' bucket into evidence (JNI bridges vs engine code vs platform)."""
import struct, sys, json, bisect
def load(path):
    b=open(path,'rb').read()
    e_shoff=struct.unpack_from('<Q',b,0x28)[0]; e_shentsize=struct.unpack_from('<H',b,0x3a)[0]
    e_shnum=struct.unpack_from('<H',b,0x3c)[0]; shstrndx=struct.unpack_from('<H',b,0x3e)[0]
    secs=[]
    for i in range(e_shnum):
        o=e_shoff+i*e_shentsize
        name,typ,flags,addr,off,size,link,info,align,entsize=struct.unpack_from('<IIQQQQIIQQ',b,o)
        secs.append(dict(nmoff=name,addr=addr,off=off,size=size,entsize=entsize))
    ss=secs[shstrndx]; st0=b[ss['off']:ss['off']+ss['size']]
    def gs(tab,o):
        e=tab.index(b'\0',o); return tab[o:e].decode('ascii','ignore')
    for s in secs: s['name']=gs(st0,s['nmoff'])
    byname={s['name']:s for s in secs}
    out={}
    for sn,stn in (('.symtab','.strtab'),('.dynsym','.dynstr')):
        sx=byname.get(sn); stx=byname.get(stn)
        if not sx or not stx: continue
        tab=b[stx['off']:stx['off']+stx['size']]
        for o in range(sx['off'], sx['off']+sx['size'], sx['entsize'] or 24):
            name,info,other,shndx,value,size=struct.unpack_from('<IBBHQQ',b,o)
            if not name or not value: continue
            out.setdefault(value,(gs(tab,name),size))
    return out
if __name__=="__main__":
    so=sys.argv[1]; hits=sys.argv[2]; cmap=sys.argv[3]
    syms=load(so)
    m=json.load(open(cmap)); fns={int(a,16):n for a,n in m['functions'].items()}
    cov={int(a,16) for a in json.load(open(hits))}
    json.dump({hex(k):v for k,v in syms.items()}, open('tools/cover/symbols.json','w'))
    addrs=sorted(fns)
    def owner(x):
        i=bisect.bisect_right(addrs,x)-1
        if i<0: return None
        a=addrs[i]; return a if x<a+fns[a]*4 else None
    named_by_owner={}
    for v,(nm,sz) in syms.items():
        o=owner(v)
        if o is not None: named_by_owner.setdefault(o,(nm,sz))
    def bucket(nm):
        if nm is None: return "unnamed"
        if nm.startswith("Java_"): return "jni-bridge"
        if nm.startswith(("pthread","sem_","clock_","localtime","strftime","time","getenv","srand","rand","qsort","malloc","free","mem","str","printf","snprintf","fprintf","sprintf","fopen","fread","fwrite","fclose","ftell","fseek","sprintf")): return "libc"
        if "_ZN" in nm or "_ZL" in nm or nm.startswith("_Z"): return "engine-cxx"
        return "engine-c"
    agg={}
    for a,n in fns.items():
        if a in cov: continue
        nm=named_by_owner.get(a,(None,None))[0]
        b=bucket(nm); e=agg.setdefault(b,[0,0,[]]); e[0]+=1; e[1]+=n
        if len(e[2])<6: e[2].append((nm,n))
    print("uncovered: %d fn / %d insns" % (len(fns)-len(cov), sum(n for a,n in fns.items() if a not in cov)))
    for b,(c,i,ex) in sorted(agg.items(), key=lambda kv:-kv[1][1]):
        print("  %-12s fn %5d  insns %7d" % (b,c,i))
        if b in ("engine-cxx","engine-c"): print("       e.g.", [(x[0][:60] , x[1]) for x in ex[:4]])
