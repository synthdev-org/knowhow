# M5 re-gate v2 pooling. Adapted from m5-run-2026-12-19/decide.py + agg.py; criteria unchanged (rubric-v5 V6).
import json,re,collections,sys
from math import comb
P='/tmp/claude-1000/s/436470015581/scratchpad/p7b'
POOL=['knowhow','juice-shop','seaworthy','quack','VoiceStudio']
def parse(fn):
    out={}
    for ln in open(fn):
        m=re.match(r'^(B[0-9a-f]{8})\b[^|]*\|(.*)$',ln)
        if m: out.setdefault(m.group(1),[]).append([x.strip() for x in m.group(2).split('|')])
    return out
def clop(k,n,a=0.05):
    if k==0:return 0.0
    lo,hi=0.0,1.0
    for _ in range(80):
        p=(lo+hi)/2
        s=sum(comb(n,i)*p**i*(1-p)**(n-i) for i in range(k,n+1))
        if s>a:hi=p
        else:lo=p
    return lo
def load(r):
    j=parse(f'{P}/judge2/{r}.md');h=json.load(open(f'{P}/run2/harness-map-{r}.json'))
    rows=[];pats=[]
    for b,i in h.items():
        recs=j.get(b)
        if i['type']=='sentence':
            if not recs: rows.append((b,i,'UNJUDGED','')); continue
            r0=recs[0]; v=r0[0].upper()
            v=next((k for k in('UNVERIFIABLE','WRONG','CORRECT') if v.startswith(k)),'?'+v)
            rows.append((b,i,v,r0[1].upper() if len(r0)>1 else ''))
        else: pats.append((b,i,recs))
    return rows,pats
ent=collections.defaultdict(collections.Counter);per=collections.defaultdict(collections.Counter)
pe=collections.defaultdict(lambda:collections.defaultdict(collections.Counter))
flag=collections.Counter();dis=[];nontriv=collections.Counter();allpats=[]
for r in POOL:
    rows,pats=load(r)
    for b,i,v,val in rows:
        m=i['module'];ok=v=='CORRECT'
        ent[m]['n']+=1;ent[m]['c']+=ok;ent[m]['w']+=v=='WRONG';ent[m]['u']+=v not in('CORRECT','WRONG')
        pe[r][m]['n']+=1;pe[r][m]['c']+=ok
        per[r]['n']+=1;per[r]['c']+=ok
        if ok:
            nd=bool(i['nonDiscoverable']);jn=val.startswith('NON-TRIVIAL');nontriv[r]+=jn
            flag['n']+=1;flag['agree']+=(nd==jn)
            if nd!=jn: dis.append((r,b,i['itemId'],nd,val))
    allpats+=[(r,)+p for p in pats]
print('CRITERION 1 per entry (pooled over',POOL,')')
passing=[]
for m,c in sorted(ent.items()):
    n,k=c['n'],c['c'];P_=k/n;lb=clop(k,n)
    st='INSUFFICIENT-SAMPLE' if n<8 else('PASS' if P_>=0.9 else 'FAIL')
    if st=='PASS':passing.append(m)
    print(f"{m:18s} n={n:3d} correct={k:3d} wrong={c['w']:3d} unv={c['u']} P={P_:.3f} lb={lb:.3f} margin_vs_0.90={P_-0.9:+.3f} {st}  "+' '.join(f"{r[:5]}:{x['c']}/{x['n']}" for r,x in ((r,pe[r][m]) for r in POOL) if x['n']))
print('PASSING',passing)
print('CRITERION 2 per repo')
for r in POOL:
    c=per[r];allp=c['c']/c['n']
    pc=sum(pe[r][m]['c'] for m in passing);pn=sum(pe[r][m]['n'] for m in passing)
    print(f"{r:12s} all-entries {c['c']}/{c['n']}={allp:.3f}  passing-entries-only {pc}/{pn}")
print('CRITERION 4 flag',flag['agree'],flag['n'],f"{flag['agree']/flag['n']:.3f}")
for d in dis:print('  dis',d)
print('nontrivial correct per repo (lower bound):',dict(nontriv))

# patterns: faithfulness from the judge's FAITHFUL/UNFAITHFUL line; truth from truth-table-v1 (harness-side, transcribed below)
TRUTH={('knowhow','use-case-classes'):'yes',('knowhow','modular-monolith'):'yes',('knowhow','plugin-microkernel'):'yes',('knowhow','package-per-module'):'yes',('knowhow','clean-onion'):'yes',('knowhow','strategy-adapter'):'yes',('seaworthy','multi-deployable'):'yes',('quack','multi-deployable'):'yes'}
print('CRITERION 3 patterns (chaptered excluded per R0.3)')
f=t=0
for r,b,i,recs in allpats:
    verd=[x[0].upper() for x in recs if x and x[0].upper() in('FAITHFUL','UNFAITHFUL')]
    if not verd: verd=[x[1].upper() for x in recs if len(x)>1 and x[1].upper() in('FAITHFUL','UNFAITHFUL')]
    lab=i['itemId'].split(':')[1];tv=TRUTH[(r,lab)];ok=tv in('yes','partial')
    f+=verd[0]=='FAITHFUL';t+=ok
    print(f'  {r:10s} {lab:20s} faithfulness={verd[0]:10s} truth={tv} ({"correct" if ok else "wrong"})')
n=len(allpats);print(f'faithfulness {f}/{n}={f/n:.3f} (need 1.000) ; truth precision {t}/{n}={t/n:.3f} (need >=0.90, n>=8: {n>=8})')
print('docs-included knowhow (not pooled):')
rows,_=load('knowhow-docs')
import collections
c=collections.Counter((i['module'],v) for b,i,v,_ in rows if i['module']=='docs-conventions');print(dict(c))
c=collections.Counter(v for b,i,v,_ in rows);print('all',dict(c))
