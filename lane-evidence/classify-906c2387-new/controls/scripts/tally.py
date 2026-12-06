# tally.py : focused-control table (controls/results.log) + probe latency table (probe/cwt-probe.jsonl)
import json, re, statistics, sys
E = "/tmp/classify-906c2387-evidence.zWRKXf"
rows = {}
for line in open(f"{E}/controls/results.log"):
    if not line.startswith("RESULT "):
        continue
    kv = dict(re.findall(r"(\w+)=(\[[^\]]*\]|\S+)", line))
    if kv["iter"] == "0":
        continue  # harness probe, reported separately
    key = (kv["test"], kv["sha"], kv["mode"])
    r = rows.setdefault(key, {"runs": 0, "green": 0, "red": 0, "other": 0, "ms": [], "load": []})
    r["runs"] += 1
    mark = kv["mark"]
    if mark == "✓" and kv["rc"] == "0":
        r["green"] += 1
    elif mark == "×":
        r["red"] += 1
    else:
        r["other"] += 1
    m = re.match(r"(\d+)ms", kv["test_ms"])
    if m:
        r["ms"].append(int(m.group(1)))
    for k in ("load_before", "load_after"):
        r["load"].append(float(kv[k].strip("[]").split()[0]))
names = {"cwt": "continue-work-token", "amc": "agent-model-catalog"}
print("| test | sha | mode | runs | green | red | other | target-case ms min/median/max | 1-min loadavg (min–max) |")
print("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
for (t, s, m) in sorted(rows, key=lambda k: (k[0], ["906c2387", "16d33a13", "7e596ee0"].index(k[1]), k[2])):
    r = rows[(t, s, m)]
    ms = r["ms"]
    msd = f"{min(ms)}/{int(statistics.median(ms))}/{max(ms)}" if ms else "-"
    print(f"| {names[t]} | {s} | {'CI=true' if m == 'ci' else 'no CI'} | {r['runs']} | {r['green']} | {r['red']} | {r['other']} | {msd} | {min(r['load']):.2f}–{max(r['load']):.2f} |")
print()
probes = [json.loads(l) for l in open(f"{E}/probe/cwt-probe.jsonl")]
groups = {}
for p in probes:
    q, mode, it = p["label"].split("-")
    if it == "0":
        q = q + "(harness)"
    groups.setdefault((q, mode), []).append(p)
print("| quota | mode | samples | hop-2 after runTurnOne ms (each) | min/median/max | red at 150 ms (callsAt150=0) | runTurnOne ms min/median/max |")
print("| --- | --- | --- | --- | --- | --- | --- |")
for (q, mode), ps in sorted(groups.items()):
    lat = [p["hop2AfterTurnMs"] for p in ps]
    turn = [p["turnMs"] for p in ps]
    red = sum(1 for p in ps if p["callsAt150"] == 0)
    print(f"| {q} | {mode} | {len(ps)} | {', '.join(map(str, lat))} | {min(lat)}/{int(statistics.median(lat))}/{max(lat)} | {red}/{len(ps)} | {min(turn)}/{int(statistics.median(turn))}/{max(turn)} |")
