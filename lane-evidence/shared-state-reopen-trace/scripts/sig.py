import json,sys,collections,re
def load(fn):
    rows=[]
    for line in open(fn):
        try: rows.append(json.loads(line))
        except: pass
    return rows
def short(f): return (f or "").split("/")[-1]
def frames(stack):
    out=[]
    for l in (stack or "").split("\n")[1:]:
        l=l.strip()
        if "probeEntry" in l or "openclaw-state-worker-store.ts" in l: continue
        l=re.sub(r"/tmp/ssrt-wt\.[^/]+/trace-[0-9a-f]+/","",l)
        l=re.sub(r":\d+:\d+\)?$","",l)
        out.append(l)
    return out
def sig(e, depth):
    if not e: return "<unlinked>"
    return " < ".join(frames(e.get("stack"))[:depth])
depth=int(sys.argv[1])
res={}
for fn in sys.argv[2:]:
    rows=load(fn)
    entries={r["probeId"]:r for r in rows if r.get("event")=="store-entry"}
    c=collections.Counter()
    for o in rows:
        if o.get("event")!="owner-open": continue
        c[(short(o.get("file")), sig(entries.get(o.get("probeId")),depth))]+=1
    res[fn]=c
keys=sorted(set(k for c in res.values() for k in c))
print("\t".join(["/".join(fn.split("-")[2:4]) for fn in sys.argv[2:]]))
for k in keys:
    vals=[res[fn].get(k,0) for fn in sys.argv[2:]]
    if len(set(vals))>1 or (len(sys.argv)>3 and False):
        print("\t".join(map(str,vals)), "|", k[0], "|", k[1])
