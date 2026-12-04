#!/usr/bin/env python3
# summarize.py CTL_DIR CI_NAMES_FILE -> markdown on stdout
import os,re,sys,glob,collections
ctl=sys.argv[1]; ci_names=[l.strip() for l in open(sys.argv[2]) if l.strip()]
runs=os.path.join(ctl,'runs')
def meta(label):
    d={}; fails=[]
    for l in open(os.path.join(runs,label+'.meta'),encoding='utf-8',errors='replace'):
        l=l.rstrip('\n')
        if l.startswith('   × '): fails.append(re.sub(r' \d+ms$','',l[5:]).strip()); continue
        if l.startswith('exe='): d.setdefault('exes',[]).append(l[4:]); continue
        if l.strip().startswith('VERDICT '): d['VERDICT']=l.strip(); continue
        m=re.match(r'^\s*([A-Za-z_]+)=(.*)$',l)
        if m: d[m.group(1)]=m.group(2)
    d['fails']=fails
    return d
def rows(tsv):
    out=[]
    if not os.path.exists(tsv): return out
    for l in open(tsv):
        if l.startswith('order\t') or '-DONE' in l or not l.strip(): continue
        out.append(l.rstrip('\n').split('\t'))
    return out
SHA={'16d33a13897316d4cb92949901f57079fbb988f3':'16d33a13 (composite)','7e596ee06d73f1f11fa12886d4c11f9507e66c86':'7e596ee0 (upstream)','151019dbc95e8ee937afd07ba60759cd1ec2d14e':'151019db (fork)'}
def ci_for(file):
    return sorted({n.split(' > ',1)[1] for n in ci_names if n.startswith(file+' >')})
def short_fail(f):  # "|infra| src/x.test.ts > a > b" -> "a > b"
    return f.split(' > ',1)[1] if ' > ' in f else f
def table(rs, extra=None):
    print('| # | label | SHA | file | loadavg before → after | peak memory.current | verdict | failing tests |')
    print('| --- | --- | --- | --- | --- | --- | --- | --- |')
    for r in rs:
        order,label=r[0],r[1]; m=meta(label)
        la=m.get('loadavg_before','?').split()[:3]; lb=m.get('loadavg_after','?').split()[:3]
        peak=m.get('max_memory_current','?'); peak=f"{int(peak)/2**30:.2f} GiB" if peak.isdigit() else peak
        v=re.sub(r'^VERDICT ','',m.get('VERDICT','?')) if 'VERDICT' in m else next((x for x in r if x.startswith('VERDICT')),'?').replace('VERDICT ','')
        fl='<br>'.join(short_fail(f) for f in m['fails']) or '—'
        extra_s=f" {extra(r,m)}" if extra else ''
        print(f"| {order} | `{label}`{extra_s} | {SHA.get(m.get('sha'),m.get('sha'))} | `{m.get('file')}` | {' '.join(la)} → {' '.join(lb)} | {peak} | {v} | {fl} |")
def aggregate(rs):
    agg=collections.OrderedDict()
    for r in rs:
        m=meta(r[1]); key=(m['file'],m['sha'])
        a=agg.setdefault(key,{'n':0,'red':0,'names':collections.Counter(),'verdicts':[]})
        a['n']+=1; v=m.get('VERDICT','?'); a['verdicts'].append(v.split(' ')[1] if v.startswith('VERDICT') else v)
        if 'RED' in v or 'BROKEN' in v: a['red']+=1
        for f in m['fails']: a['names'][short_fail(f)]+=1
    print('| file | SHA | runs | red | verdicts | failing names (count/runs) | CI names reproduced |')
    print('| --- | --- | --- | --- | --- | --- | --- |')
    for (file,sha),a in agg.items():
        ci=ci_for(file); loc=set(a['names'])
        rep=f"{len(set(ci)&loc)}/{len(ci)}" + ('' if set(ci)<=loc else ' (missing: '+'; '.join(sorted(set(ci)-loc))+')') + (('; extra local: '+'; '.join(sorted(loc-set(ci)))) if loc-set(ci) else '')
        names='<br>'.join(f"{k} ({v}/{a['n']})" for k,v in a['names'].most_common()) or '—'
        print(f"| `{file}` | {SHA.get(sha,sha)} | {a['n']} | {a['red']} | {' '.join(a['verdicts'])} | {names} | {rep} |")
def runtime(rs):
    exes=collections.Counter(); versions=collections.Counter(); probes=collections.Counter()
    for r in rs:
        m=meta(r[1])
        for e in m.get('exes',[]): exes[e]+=1
        versions[m.get('node_on_path','?')]+=1
        p=m.get('probe','')
        mm=re.search(r'"version":"([^"]+)","bun":(null|"[^"]*"),"execPath":"([^"]+)"',p)
        if mm: probes[(mm.group(1),mm.group(2),mm.group(3))]+=1
    print('node_on_path:',dict(versions)); print('in-scope probe (version, bun, execPath):'); 
    for k,v in probes.items(): print(' ',k,v)
    print('exe paths observed in scope cgroup.procs (runs):')
    for e,v in exes.most_common(): print(' ',e,v)
mode=sys.argv[3] if len(sys.argv)>3 else 'baseline'
if mode=='baseline':
    rs=rows(os.path.join(runs,'INDEX.tsv')); print('## Baseline runs (interleaved)\n'); table(rs); print('\n## Baseline aggregate per file × SHA\n'); aggregate(rs); print('\n## Runtime proof\n```'); runtime(rs); print('```')
elif mode=='wtpm':
    rs=rows(os.path.join(runs,'WTPM-EXTRA.tsv')); print('## Extra worker-task-pool.memory samples (rounds 4-9)\n'); table(rs); print('\n## Extra-sample aggregate\n'); aggregate(rs); print('\n## Runtime proof\n```'); runtime(rs); print('```')
else:
    rs=rows(os.path.join(runs,'ENVCTL.tsv')); print('## Environment controls\n'); table(rs, extra=lambda r,m: f"— {r[4]}"); print('\n## Environment-control aggregate\n'); aggregate(rs); print('\n## Runtime proof\n```'); runtime(rs); print('```')
