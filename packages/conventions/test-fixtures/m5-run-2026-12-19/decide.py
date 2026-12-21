import json,re,sys,math,collections
P='/tmp/claude-1000/s/436470015581/scratchpad/p7'
repos=['knowhow','juice-shop','seaworthy','quack','VoiceStudio']
def parse(fn):
    out={};dups=[]
    for ln in open(fn):
        m=re.match(r'^(B[0-9a-f]{8})\b[^|]*\|(.*)$',ln)
        if not m: continue
        f=[x.strip() for x in m.group(2).split('|')]
        out.setdefault(m.group(1),[]).append(f)
    return out
def clop(k,n,a=0.05):
    # one-sided lower bound
    from math import comb
    if k==0: return 0.0
    lo,hi=0.0,1.0
    for _ in range(80):
        p=(lo+hi)/2
        # P(X>=k | p)
        s=sum(comb(n,i)*p**i*(1-p)**(n-i) for i in range(k,n+1))
        if s>a: hi=p
        else: lo=p
    return lo
res={}
def run(name,judgefile,hm):
    j=parse(f'{P}/judge/{judgefile}.md'); h=json.load(open(f'{P}/run/harness-map-{hm}.json'))
    rows=[];pats=[];missing=[]
    for b,info in h.items():
        recs=j.get(b)
        if not recs: missing.append(b);continue
        txt=' '.join(recs[0][:2]).upper()
        if info['type']=='sentence':
            v=None
            for k in ('UNVERIFIABLE','WRONG','CORRECT'):
                if recs[0][0].upper().startswith(k): v=k;break
            if v is None: v='?'+recs[0][0]
            val=recs[0][1].upper() if len(recs[0])>1 else ''
            rows.append((b,info,v,val,len(recs)))
        else:
            pats.append((b,info,recs))
    return rows,pats,missing
if __name__=='__main__':
    allrows={}
    for r in repos+['knowhow-docs']:
        rows,pats,miss=run(r,r,r)
        allrows[r]=(rows,pats)
        c=collections.Counter(x[2] for x in rows)
        print(r,'sent',len(rows),dict(c),'pats',len(pats),'missing',miss,'multi',[x[0] for x in rows if x[4]>1])
