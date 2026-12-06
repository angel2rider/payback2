import pickle, json, re, collections
d=pickle.load(open('tools/cover/.out/full.pkl','rb')); branches, refs = d[0], d[1]
m=json.load(open('tools/cover/.out/cover_map.json')); fns={int(a,16):n for a,n in m['functions'].items()}
h=json.load(open('tools/cover/.out/hits_explore.json')); cov={int(a,16) for a in h}
so=open('/Users/thegt/Downloads/payback/web/engine/libpayback2.so','rb').read()
refs_by=collections.defaultdict(list)
for a,w,r in refs: refs_by[a>>12].append((a,w))
KW=[('network', r'socket|recv|send|http|connect|Network|packet|server|client|onion|peer'),
    ('script',  r'script|Script|trigger|Trigger|Lua|condition|objective|Objective|mission|Mission'),
    ('audio',   r'sound|Sound|audio|Audio|mix|Mix|pcm|PCM|OpenSL|sample|Sample|volume'),
    ('video',   r'video|Video|movie|Movie|mp4|ffmpeg|codec|frame_?de'),
    ('jni',     r'Java_|JNI|jobject|jclass|Exception'),
    ('input',   r'touch|Touch|key|Key|pad|Pad|button|Button|pointer|Pointer'),
    ('render',  r'gl[A-Z]|GL_|shader|Shader|texture|Texture|framebuffer|draw'),
    ('fs',      r'\.pak|\.dat|\.obb|fopen|open|read|asset|Asset|file|File|zip|deflat'),
    ('ui',      r'menu|Menu|button|text|Font|font|hud|HUD|screen|Screen|dialog')]
def classify(a):
    hits=collections.Counter()
    for page in (a>>12, (a>>12)+1, (a>>12)+2):
        for ad,w in refs_by.get(page,()):
            if abs(ad-a)> 4*20000: continue
            if not (0x60000<=w<len(so)-8): continue
            s=so[w:w+48].split(b'\x00')[0]
            if len(s)<4 or not all(32<=c<127 for c in s): continue
            for name,pat in KW:
                if re.search(pat, s.decode('ascii','ignore')): hits[name]+=1
    return hits.most_common(1)[0][0] if hits else 'unknown', dict(hits)
buck=collections.Counter(); bucki=collections.Counter(); rows=[]
for a,n in fns.items():
    if a in cov: continue
    b,_=classify(a); buck[b]+=1; bucki[b]+=n
    rows.append((a,n,b))
tot_i=m['total_instructions']; tot_f=m['total_functions']
print("uncovered fn %d/%d  insns %d/%d" % (tot_f-len(cov),tot_f,sum(n for _,n,_ in rows),tot_i))
for b,c in buck.most_common():
    print("  %-8s fn %5d (%4.1f%%)  insns %7d (%4.1f%% of all)" % (b,c,100*c/(tot_f-len(cov)),bucki[b],100*bucki[b]/tot_i))
json.dump(rows, open('tools/cover/.out/uncovered_buckets.json','w'))
