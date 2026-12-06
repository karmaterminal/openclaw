import json,sys,collections,re
def load(fn):
    rows=[]
    for line in open(fn):
        try: rows.append(json.loads(line))
        except: pass
    return rows
def short(f): return (f or "").split("/")[-1]
def frames(stack, n=40, skip_probe=True):
    out=[]
    for l in (stack or "").split("\n")[1:]:
        l=l.strip()
        if skip_probe and ("probeEntry" in l): continue
        l=re.sub(r"/tmp/ssrt-wt\.[^/]+/trace-[0-9a-f]+/","",l)
        out.append(l)
    return out[:n]
fn=sys.argv[1]
rows=load(fn)
entries={r["probeId"]:r for r in rows if r.get("event")=="store-entry"}
opens=[r for r in rows if r.get("event")=="owner-open"]
perfile=collections.OrderedDict()
for o in opens:
    perfile.setdefault(short(o.get("file")),[]).append(o)
for f,os_ in perfile.items():
    print(f"{len(os_):3d} {f}")
mode=sys.argv[2] if len(sys.argv)>2 else "summary"
if mode=="detail":
    filt=sys.argv[3]
    for o in opens:
        if filt not in short(o.get("file")): continue
        e=entries.get(o.get("probeId"))
        print("\n== owner-open t=%.0f test=%s entry=%s maint=%s existingOnly=%s cmd=%s"%(o["t"],o.get("test"),o.get("probeEntry"),o.get("maintenance"),o.get("existingOnly"),e and e.get("command")))
        if e:
            print("   entry test=%s t=%.0f"%(e.get("test"),e["t"]))
            print("     "+"\n     ".join(frames(e.get("stack"),int(sys.argv[4]) if len(sys.argv)>4 else 30)))
