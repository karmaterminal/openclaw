# import-closure.py <repo> <entry.ts> [<entry>...] : relative static + literal dynamic imports, .js->.ts
import os, re, sys
repo = os.path.abspath(sys.argv[1])
pat = re.compile(r'''(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)''')
typeonly = re.compile(r'''^\s*(?:import|export)\s+type\s''')
def resolve(base, spec):
    if not spec.startswith('.'):
        return None
    p = os.path.normpath(os.path.join(os.path.dirname(base), spec))
    cands = [p]
    for ext in ('.js', '.mjs', '.cjs'):
        if p.endswith(ext):
            stem = p[: -len(ext)]
            cands += [stem + '.ts', stem + '.tsx', stem + '.mts', stem + '.cts']
    cands += [p + '.ts', p + '/index.ts']
    for c in cands:
        if os.path.isfile(c):
            return c
    return None
seen = set(); stack = [os.path.join(repo, e) for e in sys.argv[2:]]
while stack:
    f = stack.pop()
    if f in seen: continue
    seen.add(f)
    try: src = open(f, encoding='utf-8').read()
    except Exception: continue
    for line_match in pat.finditer(src):
        stmt_start = src.rfind('\n', 0, line_match.start()) + 1
        if typeonly.match(src[stmt_start:line_match.end()]):
            continue
        spec = line_match.group(1) or line_match.group(2)
        r = resolve(f, spec)
        if r and r not in seen: stack.append(r)
for f in sorted(seen):
    print(os.path.relpath(f, repo))
