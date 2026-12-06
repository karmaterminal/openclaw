import json,sys,re
def short(f): return (f or "").split("/")[-1]
def frames(stack,n):
    out=[]
    for l in (stack or "").split("\n")[1:]:
        l=l.strip()
        if "probeEntry" in l or "openclaw-state-worker-store.ts" in l: continue
        l=re.sub(r"/tmp/ssrt-wt\.[^/]+/trace-[0-9a-f]+/","",l); l=re.sub(r"\(?file://node_modules/\.pnpm/[^ ]*","<pnpm>",l)
        out.append(l)
    return out[:n]
fn=sys.argv[1]; filt=sys.argv[2]; n=int(sys.argv[3]) if len(sys.argv)>3 else 4
rows=[]
for line in open(fn):
    try: rows.append(json.loads(line))
    except: pass
rows.sort(key=lambda r:r["t"])
for r in rows:
    if filt not in short(r.get("file")) and filt not in (r.get("test") or ""): continue
    ev=r["event"]
    if ev=="store-entry":
        print("%9.0f ENTRY %-9s %-28s eo=%s db=%s | %s"%(r["t"],r.get("entry"),(r.get("test") or "")[:28],r.get("existingOnly"),(r.get("databasePath") or "")[-48:-30]," < ".join(frames(r.get("stack"),n))))
    else:
        print("%9.0f %s %s %s eo=%s maint=%s test=%s"%(r["t"],ev.upper(),r.get("probeEntry"),(r.get("databasePath") or "")[-48:-30],r.get("existingOnly"),r.get("maintenance"),(r.get("test") or "")[:40]))
