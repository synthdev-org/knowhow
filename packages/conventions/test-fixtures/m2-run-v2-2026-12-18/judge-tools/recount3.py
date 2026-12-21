import subprocess,re,os,sys,json,collections
repo=sys.argv[1]
files=subprocess.check_output(['git','-C',repo,'ls-files'],text=True).split('\n')
files=[f for f in files if f]
fs=set(files)
MAN={"package.json","go.mod","composer.json","pom.xml","pyproject.toml","Cargo.toml"}
roots=set()
for f in files:
    p=f.split('/')
    if p[-1] in MAN: roots.add('/'.join(p[:-1]) or '.')
def isTest(p): return re.search(r'\.(test|spec)\.[mc]?[jt]sx?$|(^|/)(__tests__|__fixtures__|__mocks__|__snapshots__|tests?|testing|test-fixtures?|fixtures)/',p) is not None
def pkgof(p):
    seg=p.split('/')[:-1]
    for d in range(len(seg),0,-1):
        if '/'.join(seg[:d]) in roots: return '/'.join(seg[:d])
    return '.' if '.' in roots else (seg[0] if seg else '.')
def layer(p,pkg):
    rest=(p if pkg=='.' else p[len(pkg)+1:]).split('/')
    dirs=rest[:-1]
    if dirs and dirs[0] in('src','lib'): dirs.pop(0)
    return dirs[0] if dirs else '.'
src=[f for f in files if re.search(r'\.(ts|tsx|js|jsx|mjs|cjs)$',f) and not f.endswith('.d.ts') and not isTest(f) and not f.startswith('docs/') and 'node_modules' not in f]
IMP=re.compile(r'import\s[^;]*?from\s*[\'"]([^\'"]+)[\'"]|import\s*[\'"]([^\'"]+)[\'"]|import\(\s*[\'"]([^\'"]+)[\'"]\s*\)|require\(\s*[\'"]([^\'"]+)[\'"]\s*\)',re.S)
def resolve(frm,spec):
    base=os.path.normpath(os.path.join(os.path.dirname(frm),spec))
    cands=[base]
    b2=re.sub(r'\.(js|jsx|mjs)$','',base)
    for e in ['.ts','.tsx','.js','.jsx','.d.ts','.json']: cands+= [b2+e, base+e]
    for e in ['.ts','.tsx','.js']: cands.append(base+'/index'+e)
    for c in cands:
        if c in fs: return c
    return None
edges=set(); pedges=set()
names={}
for r in roots:
    pj=os.path.join(repo,r,'package.json')
    if os.path.exists(pj):
        try: names[json.load(open(pj)).get('name')]=r
        except: pass
deep=[];viaentry=set();tot=set()
for f in src:
    try: t=open(os.path.join(repo,f),errors='ignore').read()
    except: continue
    for m in IMP.finditer(t):
        spec=next(g for g in m.groups() if g)
        if spec.startswith('.'):
            to=resolve(f,spec)
            if to and not isTest(to): edges.add((f,to))
        else:
            for n,r in names.items():
                if n and (spec==n or spec.startswith(n+'/')):
                    if r!=pkgof(f):
                        tot.add((f,spec))
                        if spec==n: viaentry.add((f,spec))
                        pedges.add((f,r))
print('cross-pkg imports distinct (file,spec):',len(tot),'via entry',len(viaentry))
# layer edges
pairs=collections.Counter(); seen=set()
for f,t in edges:
    pf,pt=pkgof(f),pkgof(t)
    if pf!=pt: continue
    a,b=layer(f,pf),layer(t,pt)
    if a!=b: pairs[(a,b)]+=1
tot_e=sum(pairs.values())
viol=0
done=set()
for (a,b),n in sorted(pairs.items()):
    if (b,a) in done or (a,b) in done: continue
    done.add((a,b)); o=pairs.get((b,a),0)
    viol+= min(n,o) if n!=o else 0
    print(f'{a} -> {b}: {n} ; back {o}')
print('layer edges',tot_e,'violations',viol)
# package pairs
pp=collections.Counter()
for f,r in pedges: pp[(pkgof(f),r)]+=1
print('pkg edges',sum(pp.values()))
json.dump({f'{a}->{b}':n for (a,b),n in pp.items()},open('/tmp/claude-1000/s/436470015581/scratchpad/v2j/pp-'+os.path.basename(repo)+'.json','w'))
if len(sys.argv)>2:
    want=tuple(sys.argv[2].split(','))
    for f,t in sorted(edges):
        pf,pt=pkgof(f),pkgof(t)
        if pf==pt and (layer(f,pf),layer(t,pt))==want: print(f,'->',t)
