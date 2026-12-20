exec(open('/tmp/claude-1000/s/436470015581/scratchpad/rules/parse.py').read())
import glob,json,collections,math
J={}
for f in glob.glob('judge-*.md'):
    for ln in open(f):
        ln=ln.strip()
        if ln.startswith('{"blindId"'):
            try: o=json.loads(ln)
            except Exception as e: print('badjson',f,ln[:60]);continue
            J.setdefault(o['blindId'],[]).append(o)
# pass1 json compare
dis=0
for (b,s),v in R.items():
    d=v[0]
    for o in J.get(b,[]):
        if 'isRule' in o:
            if o['isRule']!=(d['isr']=='Y'): dis+=1; print('DISAGREE isRule',b,M[b]['tag'],M[b]['sourceClass'],d['isr'],o['isRule'])
            if d['novel'] is None: d['novel']=str(o.get('novel')).lower()
            elif o.get('novel') is not None and str(o['novel']).lower()!=d['novel']: print('novel disagree',b)
        if 'items' in o:
            w=any(i.get('wrong') for i in o['items'])
            if w!=(d['ev']=='WRONG'): print('EV DISAGREE',b,d['ev'],w)
print('dis',dis)
def cp(k,n,a=0.05):
    if k==0: return 0.0
    from math import comb
    lo,hi=0,1
    for _ in range(100):
        p=(lo+hi)/2
        t=sum(comb(n,i)*p**i*(1-p)**(n-i) for i in range(k,n+1))
        if t>a: hi=p
        else: lo=p
    return (lo+hi)/2
