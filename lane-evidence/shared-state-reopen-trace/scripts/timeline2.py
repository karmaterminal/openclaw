import json,sys,re
def short(f): return (f or "").split("/")[-1]
def frames(stack,n):
    out=[]
    for l in (stack or "").split("\n")[1:]:
        l=l.strip()
        if "probeEntry" in l or "openclaw-state-worker-store.ts" in l: continue
        l=re.sub(r"/tmp/ssrt-wt\.[^/]+/[a-z]+-[0-9a-f]+/","",l); l=re.sub(r"\(?file://node_modules/\.pnpm/[^ ]*","<pnpm>",l)
        l=re.sub(r"^at ","",l)
        out.append(l)
    return out[:n]
fn=sys.argv[1]; files=sys.argv[2].split(","); n=int(sys.argv[3]) if len(sys.argv)>3 else 3
rows=[]
for line in open(fn):
    try: rows.append(json.loads(line))
    except: pass
rows.sort(key=lambda r:r["t"])
t0=None
for r in rows:
    f=short(r.get("file"))
    if not any(x in f for x in files) and r.get("event") not in ("owner-opened",) : continue
    if r.get("event")=="owner-opened": 
        # print only if db matches a recent catalog/shutdown db
        pass
    ev=r["event"]; db=(r.get("databasePath") or "")
    dbs=re.sub(r".*gateway-home-([A-Za-z0-9]+).*",r"\1",db) if "gateway-home" in db else db[-30:]
    t=r["t"]
    if ev=="store-entry":
        print("%9.0f ENTRY  %-6s %-22s %-34s | %s"%(t,dbs,f[7:29],(r.get("test") or "")[:34]," < ".join(frames(r.get("stack"),n))))
    elif ev=="owner-open":
        print("%9.0f OPEN   %-6s %-22s %-34s eo=%s"%(t,dbs,f[7:29],(r.get("test") or "")[:34],r.get("existingOnly")))
    elif ev=="owner-opened":
        print("%9.0f OPENED %-6s"%(t,dbs))
    else:
        print("%9.0f %-6s %-6s %-22s %-34s job=%s eo=%s ownLease=%s maint=%s %s"%(t,ev[:6].upper(),dbs,f[7:29],(r.get("test") or "")[:34],r.get("job"),r.get("existingOnly"),r.get("ownLease"),r.get("maintenanceScope"),r.get("error") or ""))
