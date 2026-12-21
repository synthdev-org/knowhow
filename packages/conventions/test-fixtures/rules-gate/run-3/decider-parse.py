import re,json,glob,collections
M={x['blindId']:x for x in json.load(open('out/harness-map.json'))}
R={}
for f in sorted(glob.glob('judge-*.md')):
    repo=f[6:-3]; sec=None
    for ln in open(f):
        if ln.startswith('## '):
            l=ln.lower()
            sec='red' if 'redundan' in l else 'abs' if 'abstain' in l or 'abstention' in l else 'json' if 'json' in l and 'pass' in l or 'rubric forms' in l else 'score'
            continue
        m=re.match(r'^([0-9a-f]{12}) \| (.*)$',ln.rstrip('\n'))
        if not m or sec=='json': continue
        p=[x.strip() for x in m.group(2).split('|',4)]
        if len(p)<5: print('BAD',f,ln[:80]);continue
        y=lambda s:s.split()[-1]
        d=dict(file=repo,sec=sec,match=y(p[0]),isr=y(p[1]),app=y(p[2]),ev=y(p[3]),note=p[4])
        mm=re.search(r'novel[= ](true|false)',p[4]); d['novel']=mm.group(1) if mm else None
        mm=re.search(r'restates[= :]*(true|false|Y|N)',p[4]); d['rest']=mm.group(1) if mm else None
        R.setdefault((m.group(1),sec),[]).append(d)
