#!/usr/bin/env python3
"""Map a V8 precise-coverage segment onto fork-delta hunks (lane classify-yield-wait).

usage: python3 -I cov-map.py <probe-dir> <segment.json> <forkdelta-lines.json> <tree-marker> <out.json>
forkdelta-lines.json: {"<repo-relative path>": {"status": "A"|"M", "lines": [new-side changed line numbers]}}
"""
import base64
import bisect
import json
import re
import sys

pd, seg_name, fd_path, marker, out_path = sys.argv[1:6]
seg = json.load(open(f"{pd}/{seg_name}"))
sources = json.load(open(f"{pd}/sources.json"))
forkdelta = json.load(open(fd_path))

B64 = {c: i for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")}


def vlq(segment):
    values, shift, value = [], 0, 0
    for ch in segment:
        digit = B64[ch]
        value += (digit & 31) << shift
        if digit & 32:
            shift += 5
        else:
            values.append(-(value >> 1) if value & 1 else value >> 1)
            shift, value = 0, 0
    return values


def decode(mappings):
    out = []  # (gen_line, gen_col, orig_line)
    src = oline = ocol = 0
    for gline, line in enumerate(mappings.split(";")):
        gcol = 0
        for part in line.split(","):
            if not part:
                continue
            v = vlq(part)
            gcol += v[0]
            if len(v) >= 4:
                src += v[1]
                oline += v[2]
                ocol += v[3]
                out.append((gline, gcol, oline + 1))
    return out


def repo_rel(url):
    i = url.find(marker)
    return url[i + len(marker):] if i >= 0 else None


report = {"segment": seg_name, "extra": seg.get("extra"), "files": {}}
for script in seg["result"]:
    rel = repo_rel(script["url"])
    if rel is None or rel not in forkdelta:
        continue
    entry = {"status": forkdelta[rel]["status"], "loaded": True}
    ranges = []  # (start, end, count, fname)
    for fn in script["functions"]:
        for r in fn["ranges"]:
            ranges.append((r["startOffset"], r["endOffset"], r["count"], fn["functionName"]))
    any_exec = any(c > 0 and f != "" for (_, _, c, f) in ranges) or any(
        c > 0 for (s, e, c, f) in ranges if f
    )
    entry["functions_executed"] = sorted({f or "<anon>" for (s, e, c, f) in ranges if c > 0})[:60]
    src = sources.get(script["scriptId"], {}).get("source")
    if not src or src.startswith("<<unavailable"):
        entry["mapping"] = "no-source"
        report["files"][rel] = entry
        continue
    m = list(re.finditer(r"//# sourceMappingURL=data:application/json;base64,([A-Za-z0-9+/=]+)", src))
    m = m[-1] if m else None
    if not m:
        entry["mapping"] = "no-inline-map"
        report["files"][rel] = entry
        continue
    smap = json.loads(base64.b64decode(m.group(1)))
    prefix = src.find("=>{{") + 4 if src.startswith("'use strict';async (") else 0
    line_starts = [0]
    for i, ch in enumerate(src):
        if ch == "\n":
            line_starts.append(i + 1)
    # innermost range containing an offset decides its count
    ranges_sorted = sorted(ranges, key=lambda r: (r[1] - r[0]))

    def count_at(off):
        for s, e, c, f in ranges_sorted:
            if s <= off < e:
                return c, f
        return None, None

    executed, seen = {}, set()
    for gline, gcol, oline in decode(smap["mappings"]):
        if gline >= len(line_starts):
            continue
        off = line_starts[gline] + gcol + (prefix if gline == 0 else 0)
        c, f = count_at(off)
        if c is None:
            continue
        seen.add(oline)
        if c > 0:
            executed.setdefault(oline, set()).add(f or "<anon>")
    changed = set(forkdelta[rel]["lines"])
    hit = sorted(changed & set(executed))
    entry["mapping"] = "ok"
    entry["changed_lines"] = len(changed)
    entry["changed_lines_mapped"] = len(changed & seen)
    entry["changed_lines_executed"] = len(hit)
    entry["changed_executed_lines"] = hit[:400]
    entry["changed_executed_functions"] = sorted({f for l in hit for f in executed[l]})[:80]
    report["files"][rel] = entry

json.dump(report, open(out_path, "w"), indent=1)
files = report["files"]
exe = {k: v for k, v in files.items() if v.get("changed_lines_executed")}
print(f"segment={seg_name} extra={seg.get('extra')}")
print(f"fork-delta files loaded in process: {len(files)}; with executed fork-delta lines in segment: {len(exe)}")
for k, v in sorted(exe.items(), key=lambda kv: -kv[1]["changed_lines_executed"]):
    print(f"  {v['status']} {k}: {v['changed_lines_executed']}/{v['changed_lines']} changed lines executed; fns={','.join(v['changed_executed_functions'][:6])}")
