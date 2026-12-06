import pickle, sys, json, bisect
d=pickle.load(open('tools/cover/.out/full.pkl','rb'))
branches, refs = d[0], d[1]
m=json.load(open('tools/cover/.out/cover_map.json')); fns={int(a,16):n for a,n in m['functions'].items()}
h=json.load(open(sys.argv[2] if len(sys.argv)>2 else 'tools/cover/.out/hits_a.json')); cov={int(a,16) for a in h}
addrs=sorted(fns)
def owner(x):
    i=bisect.bisect_right(addrs,x)-1
    if i<0: return None
    a=addrs[i]
    return a if x < a+fns[a]*4 else None
def strings_in(lo,hi,limit=6):
    out=[]
    so=open('/Users/thegt/Downloads/payback/web/engine/libpayback2.so','rb').read()
    for a,w,r in refs:
        if lo<=a<hi and 0x60000<=w<len(so):
            s=so[w:w+60].split(b'\x00')[0]
            if len(s)>=4 and all(32<=c<127 for c in s):
                out.append(s.decode())
                if len(out)>=limit: break
    return out
for f in sys.argv[1].split(','):
    a=int(f,16); n=fns.get(a)
    if not n: print("%#x not a function entry"%a); continue
    hi=a+n*4
    calls=[(s,t) for s,k,t in branches if a<=s<hi and k in ('bl','b')]
    tg={}
    for s,t in calls:
        o=owner(t); tg[o]=tg.get(o,0)+1
    named=[(v, hex(k) if k else None, (k in cov) if k else None, fns.get(k))
           for k, v in sorted(tg.items(), key=lambda x: -x[1])[:6]]
    print("\n== %#x size=%d insns  calls=%d distinct=%d" % (a,n,len(calls),len(tg)))
    print("   callees:", named)
    print("   strings:", strings_in(a,hi))
