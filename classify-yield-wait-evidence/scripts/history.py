#!/usr/bin/env python3
"""Read-only: this test's per-case lines in past Mode-B runs (lane classify-yield-wait).

usage: GH_CONFIG_DIR=... python3 -I history.py <workdir> <run-id>...
"""
import io
import json
import os
import re
import subprocess
import sys
import zipfile

R = "karmaterminal/openclaw-bootstrap"
FILE = "src/gateway/server.subagent-yield-wait-scope.product.test.ts"
work = sys.argv[1]


def gh_json(path):
    out = subprocess.run(["gh", "api", "--paginate", path], capture_output=True, text=True, check=True).stdout
    # --paginate concatenates JSON objects; merge artifacts arrays
    objs, dec, i = [], json.JSONDecoder(), 0
    while i < len(out):
        while i < len(out) and out[i].isspace():
            i += 1
        if i >= len(out):
            break
        o, j = dec.raw_decode(out, i)
        objs.append(o)
        i = j
    return objs


def gh_zip(artifact_id):
    data = subprocess.run(["gh", "api", f"repos/{R}/actions/artifacts/{artifact_id}/zip"], capture_output=True, check=True).stdout
    z = zipfile.ZipFile(io.BytesIO(data))
    for n in z.namelist():
        if ".." in n.split("/") or n.startswith("/"):
            raise SystemExit(f"unsafe zip entry {n}")
    return z


for run in sys.argv[2:]:
    run_info = json.loads(subprocess.run(["gh", "api", f"repos/{R}/actions/runs/{run}"], capture_output=True, text=True, check=True).stdout)
    arts = [a for o in gh_json(f"repos/{R}/actions/runs/{run}/artifacts?per_page=100") for a in o["artifacts"]]
    plan_art = next((a for a in arts if a["name"].startswith("openclaw-local-ci-routing-plan-")), None)
    if not plan_art:
        print(f"{run}\tno-routing-plan")
        continue
    z = gh_zip(plan_art["id"])
    pm = json.loads(z.read(next(n for n in z.namelist() if n.endswith("planner-matrix.json"))))
    bundle = None
    for b in pm.get("compact", {}).get("bundles", []):
        for g in b.get("groups", []):
            if FILE in (g.get("includePatterns") or []):
                bundle = (b.get("shard_name"), g.get("shard_name"), (g.get("env") or {}).get("OPENCLAW_VITEST_MAX_WORKERS"))
    if not bundle:
        print(f"{run}\tbundle-not-found")
        continue
    batch = None
    for n in z.namelist():
        if re.search(r"matrix-(hosted|self-hosted|self-hosted-dist)\.json$", n):
            m = json.loads(z.read(n))
            rows = m.get("include", m) if isinstance(m, dict) else m
            for row in rows if isinstance(rows, list) else []:
                if bundle[0] in json.dumps(row):
                    batch = row.get("batch_id") or row.get("batch_name")
                    break
        if batch:
            break
    product = plan_art["name"].rsplit("-", 1)[-1]
    cand = [a for a in arts if a["name"].startswith(f"openclaw-local-ci-batch-{batch}-")] if batch else []
    if cand:
        bz = gh_zip(cand[0]["id"])
    else:
        agg = next((a for a in arts if a["name"].startswith("openclaw-local-ci-aggregate-")), None)
        if not agg:
            print(f"{run}\t{bundle}\tbatch={batch}\tno-batch-or-aggregate")
            continue
        bz = gh_zip(agg["id"])
    log_name = next((n for n in bz.namelist() if n.endswith(f"node-{bundle[0]}/gate-test-shard-{bundle[0]}.log")), None)
    batch_dir = log_name.rsplit("/node-", 1)[0] if log_name else ""
    rr_name = next((n for n in bz.namelist() if n.startswith(batch_dir) and n.endswith("routing-receipt.json")), None) if log_name else None
    arch = runner = "?"
    if rr_name:
        rr = json.loads(bz.read(rr_name))
        arch = rr.get("worker", {}).get("runner_arch")
        runner = rr.get("worker", {}).get("runner_name")
    if not log_name:
        print(f"{run}\t{bundle}\t{batch}\tno-log")
        continue
    text = re.sub(r"\x1b\[[0-9;]*m", "", bz.read(log_name).decode("utf-8", "replace"))
    os.makedirs(f"{work}/{run}", exist_ok=True)
    open(f"{work}/{run}/{os.path.basename(log_name)}", "w").write(text)
    cases = re.findall(r"(✓|×)\s+gateway-server[^\n]*?subagent-yield-wait-scope\.product\.test\.ts > ([^\n]*?) (\d+)ms", text)
    sib = re.findall(r"(✓|×)\s+gateway-server[^\n]*?subagent-stop-followup\.product\.test\.ts > [^\n]*? (\d+)ms", text)
    target = [c for c in cases if "after parking (later turn: false, claimed: false)" in c[1]]
    print("\t".join([run, product, run_info["head_branch"], run_info["created_at"], str(bundle), str(batch), str(arch), str(runner),
                     "target=" + (",".join(f"{c[0]}{c[2]}" for c in target) or "absent"),
                     "file=" + ",".join(f"{c[0]}{c[2]}" for c in cases),
                     "stopfollowup_max=" + (str(max(int(s[1]) for s in sib)) if sib else "-")]))
    sys.stdout.flush()
