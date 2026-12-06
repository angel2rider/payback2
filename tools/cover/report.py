import json,sys
m=json.load(open('tools/cover/.out/cover_map.json')); h=json.load(open(sys.argv[1]))
fns=m['functions']; cov=set(h)
ci=sum(fns.get(a,0) for a in cov); ti=m['total_instructions']
print("fn %d/%d = %.1f%%   insn %d/%d = %.1f%%" % (len(cov),m['total_functions'],100*len(cov)/m['total_functions'],ci,ti,100*ci/ti))
for lo in (500,2000):
    sel=[a for a in fns if fns[a]>=lo]; c=sum(1 for a in sel if a in cov)
    ii=sum(fns[a] for a in sel); cii=sum(fns[a] for a in sel if a in cov)
    print("insn>=%-4d fn %d/%d = %.1f%%  insn %d/%d = %.1f%%" % (lo,c,len(sel),100*c/len(sel),cii,ii,100*cii/ii))
miss=sorted(((fns[a],a) for a in fns if a not in cov), reverse=True)[:15]
print("biggest never-called:", [(a,n) for n,a in miss])
