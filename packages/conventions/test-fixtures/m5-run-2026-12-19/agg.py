import json,sys,collections
sys.path.insert(0,'.')
from decide import *
ent=collections.defaultdict(lambda: collections.Counter())
perrepo=collections.defaultdict(lambda: collections.Counter())
perentryrepo=collections.defaultdict(lambda: collections.defaultdict(collections.Counter))
flag=collections.Counter(); flagdis=[]
allitems=[]
for r in repos:
    rows,pats,miss=run(r,r,r)
    h=json.load(open(f'{P}/run/harness-map-{r}.json'))
    for b in miss:
        if h[b]['type']=='sentence': rows.append((b,h[b],'UNJUDGED','',1)); print('UNJUDGED',r,b,h[b]['module'])
    for b,info,v,val,_ in rows:
        m=info['module']; ok=v=='CORRECT'
        ent[m]['n']+=1; ent[m]['c']+=ok; ent[m]['w']+= v=='WRONG'; ent[m]['u']+= v not in('CORRECT','WRONG')
        perentryrepo[m][r]['n']+=1;perentryrepo[m][r]['c']+=ok
        perrepo[r]['n']+=1;perrepo[r]['c']+=ok
        if ok:
            nd=info['nonDiscoverable']
            lab=val
            sysnd=bool(nd); judgenon = lab.startswith('NON-TRIVIAL')
            flag['n']+=1; 
            if sysnd==judgenon: flag['agree']+=1
            else: flagdis.append((r,b,info['itemId'],nd,lab))
        allitems.append((r,b,info['module'],info['itemId'],v,val))
json.dump(allitems,open('items.json','w'))
print('ENTRY precision (pooled, 6 repos)')
for m,c in sorted(ent.items()):
    n=c['n'];k=c['c']
    st='INSUFFICIENT' if n<8 else ('PASS' if k/n>=0.9 else 'FAIL')
    print(f"{m:18s} n={n:3d} correct={k:3d} wrong={c['w']:3d} unv={c['u']} P={k/n:.3f} CPlow={clop(k,n):.3f} {st}  perrepo="+' '.join(f"{r[:4]}:{x['c']}/{x['n']}" for r,x in perentryrepo[m].items()))
print('PER REPO')
for r,c in perrepo.items(): print(r,c['c'],c['n'],round(c['c']/c['n'],3))
print('flag',flag['agree'],flag['n'],flag['agree']/flag['n']);
for d in flagdis: print(' dis',d)
