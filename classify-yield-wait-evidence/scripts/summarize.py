#!/usr/bin/env python3
"""Summarize lane classify-yield-wait control results.

usage: python3 -I summarize.py <results.tsv>...
"""
import csv
import statistics
import sys
from collections import OrderedDict, defaultdict

CASES = ["waitFor-child", "before/F/T", "after/F/T", "before/T/T", "after/F/F*", "adopted"]
rows = []
for path in sys.argv[1:]:
    with open(path) as fh:
        rows += list(csv.DictReader(fh, delimiter="\t"))


def parse_cases(text):
    out = []
    for item in [x for x in text.split(",") if x][:6]:
        failed = item.startswith("x")
        out.append((failed, int(item.lstrip("x"))))
    return out


groups = OrderedDict()
for r in rows:
    if r["kind"] == "shard":
        continue
    key = (r["id"].split("-")[0], r["label"], r["runtime"], r["quota"])
    groups.setdefault(key, []).append(r)


def fmt(values):
    if not values:
        return "-"
    return f"{min(values)}/{int(statistics.median(values))}/{max(values)}"


print("| phase | SHA | runtime | quota | runs | red runs | red cases (case: count) | target case ms min/med/max | case-5 ms when red elsewhere | load max (median) |")
print("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
label = {"C": "99860b13", "X": "16d33a13", "U": "7e596ee0"}
for (phase, sha, rt, quota), rs in groups.items():
    red = [r for r in rs if r["verdict"] != "PASS"]
    case_red = defaultdict(int)
    targets = []
    for r in rs:
        cs = parse_cases(r["case_ms"])
        for i, (failed, ms) in enumerate(cs):
            if failed:
                case_red[CASES[i]] += 1
        if len(cs) >= 5 and not cs[4][0]:
            targets.append(cs[4][1])
    loads = [float(r["load_max"]) for r in rs if r["load_max"] not in ("?", "")]
    redtxt = ", ".join(f"{k}: {v}" for k, v in case_red.items()) or "-"
    print(f"| {phase} | {label.get(sha, sha)} | {'CI=true (Node)' if rt == 'ci' else 'unset (Bun)'} | {quota} | {len(rs)} | {len(red)} | {redtxt} | {fmt(targets)} | | {statistics.median(loads) if loads else '-'} |")

print()
print("| id | SHA | runtime | quota | verdict | cases ms (x = failed) | wall s | load before | load max | cpu s | throttled s |")
print("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
for r in rows:
    print(f"| {r['id']} | {r['head']} | {r['runtime']} | {r['quota']} | {r['verdict']} | {r['case_ms']} | {r['wall_s']} | {r['load_before']} | {r['load_max']} | {r['cpu_usage_s']} | {r['throttled_s']} |")
