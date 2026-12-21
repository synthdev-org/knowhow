import json
d=json.load(open('/tmp/claude-1000/s/436470015581/scratchpad/v2/claims-v2-blind.json'))
NT='TRUE-NONTRIVIAL'; TR='TRIVIAL-TRUE'; W='WRONG'; M='MATCHED'
# item -> (disp, tag, rule, seen, why)
I={}
def it(k,*v): I[k]=v
it('direction:layer:adapters<->app',M,'','2','adapters->app 138 / app->adapters 2 (recount 138/2; the 2 are knowhow-axi app/query-command.ts importing ../adapters)','inward direction with reverse near 0 (V1d)')
it('direction:layer:adapters<->domain',M,'','2','adapters->domain 256 / domain->adapters 0 (recount 256/0; no domain file imports ../adapters or ../app)','inward direction, reverse 0')
it('direction:layer:app<->domain',M,'','2','app->domain 511 (recount 512) / domain->app 0 (grep none)','inward direction, reverse 0')
it('direction:layer:api<->screens',NT,'','','screens->api 29 / api->screens 0 (recount 29/0, packages/admin)','one-way direction, counts verify; not an inward domain/app/adapters claim so no rule')
it('direction:layer:.<->app','TRIVIAL-TRUE','','','4 edges (all knowhow-axi/src/cli.ts), 0 back','one-way share over 4 units (<5): all-or-none at that size (V2). NEW CLASS: R40 small_unanimous applies to measured items only, not direction pairs')
it('direction:layer:.<->domain',TR,'','','3 edges (all knowhow-axi cli.ts), 0 back','one-way share over 3 units (<5), V2. NEW CLASS as above')
it('direction:layer:.<->config',NT,'','','21 edges root-layer -> config, 0 back (recount 21/0)','counts verify, project-specific (apps/server entry files)')
it('direction:package:packages/connectors/runtime<->packages/indexing',NT,'','','runtime->indexing 8 (recount 9), 0 back','one-way package pair, 8 edges; low-information instance of layering:package, scored per V3(ii)')
it('direction:package:packages/accounts<->packages/identity',NT,'','','accounts->identity 13, 0 back (recount 13/0)','one-way package pair, counts verify (V3 ii)')
it('direction:package:packages/identity<->packages/tenancy',NT,'','','identity->tenancy 6, 0 back (recount 6/0)','one-way package pair, counts verify (V3 ii)')
it('data:tables-written-only-by-creating-package',M,'','11','46 of 49: 3 exceptions webhook_container/connector_push_inbox/connector_sync_state are written by apps/server/src/tooling/wp7-smoke-fixture.ts (real SQL); grep finds no other cross-package INSERT/UPDATE/DELETE, e.g. tenancy.tenant only in tenancy','"Most", needs SQL content; states the one-data-owner substance (rule 11 says most not all)')
it('data:tables-referenced-by-other-packages',W,'TEMPLATE-OVERSTATES','','5 of 49 claimed; code gives 4: the "page" hit is conformance-suite.ts:255 prose "...cursor into page N+1" (regex `into\\s+page`), not SQL; real: tenant (FK REFERENCES tenancy.tenant), webhook_container, connector_push_inbox, connector_sync_state','"referenced in SQL text" must be SQL the scan found (addendum V1a); one of the five is an English phrase, so N is wrong and the wording overstates')
it('env:vars-with-package-exclusive-prefix',M,'','13','150 of 151 (grep recount: 151 vars, prefix groups never span 2 packages, only PATH has no prefix; ~148 reads sit in apps/server)','"Most", needs file content; states per-package-prefix substance of rule 13 (rubric names this item as non-trivial)')
it('env:vars-read-by-one-package',NT,'','','151 of 151 (recount: 151 literal vars, none read by 2 packages; the 12 dynamic reads are all apps/server)','rubric names it non-trivial; asserts read-by-one-package, not per-module namespacing, so no rule 13 (ambiguity against claim)')
it('import-boundary:cross-package-via-entry',M,'','7/14','381 of 381 (grep: only subpath imports are 43x @knowhow/accounts/http-contract, a declared manifest export; no relative cross-package or undeclared deep imports)','"public entry" = entry or declared export, wording terse not overstating; states rule 7 and 14 substance')
it('compose:cross-package-instantiations-in-top-package',W,'TEMPLATE-OVERSTATES','','143 of 144 holds only for classes implementing a repo interface (recount 144 of 145); the sentence says "cross-package instantiations" unscoped: imported-class `new` outside apps/server in production code (e.g. `new ConnectorError(` in connectors/code, confluence, github, notion, slack, `new SingleFlightGuard`) gives ~302 apps/server vs ~43 elsewhere','sentence unscoped, counterexamples are production code the measurement skipped (V1a); AMBIGUOUS, resolved against claim')
it('compose:instantiations-outside-own-package',NT,'','','144 of 160 (recount 145 of 161: `new X(` where X has `implements`; apps/server 144; own-package 16)','correctly scoped to interface-implementing classes; "most"; does not state one-composition-root, so no rule 5')
it('interface:implemented-only-outside-declaring-role',NT,'','','93 of 99 (recount 93 of 100)','needs content; does not name domain/adapters so no rule 3')
it('layering:layer',NT,'','','1068 of 1070 (recount: pair counts reproduce adapters/app 138-2, adapters/domain 256-0, app/domain 511-0; all other pairs one-way)','V3(i): share far above 50% and pairs essentially all one-way; does not name inward direction so no rule 2 (V1d)')
it('layering:package',NT,'','','381 of 381 (recount: 95 package pairs incl. tools/, none two-way)','all package pairs one-way, so non-trivial by V3(i); no rule')
it('package-graph',NT,'','','35 of 35 packages outside any cycle, 87 edges (recount: no cycle among the 35; 86+1 pairs)','acyclicity needs import content, has consequence; no rule')
it('test:imports-module:vitest',TR,'','','783 of 847 (recount 791 of 847)','tool-list fact (addendum V1c)')
it('test:file-pattern:.test',TR,'','','821 of 847 (recount 821)','file-name pattern, tree-derivable (addendum V1c names it)')
# holdout
it('direction:layer:.<->data',TR,'','','data->. 6, .->data 3 (recount 6/4 incl. a .json import; code edges 6/3)','two-way pair 2:1, comparable counts (V3 ii); G5')
it('direction:layer:data<->models',NT,'','','data->models 18, models->data 3 (recount 18/3)','two-way but 6:1, not comparable; dominant direction is real (datacreator etc.); AMBIGUOUS')
it('direction:layer:models<->routes',NT,'','','routes->models 59, models->routes 0 (recount 59/0)','true one-way (G5)')
it('direction:layer:.<->app',TR,'','','.->app 29 / 0 back, all 29 edges from frontend/src/main.ts (recount 29/0)','single Angular bootstrap file; framework-default and one-file, scored trivial; AMBIGUOUS, against claim')
it('test:colocated-with-source',TR,'','','118 of 235 (G6)','rubric names test-beside-source as tree-derivable')
it('direction:layer:.<->startup',TR,'','','startup->. 15, .->startup 7 (recount 15/8 incl. one extra)','two-way 2.1:1 comparable (V3 ii)')
it('test:file-pattern:.spec',TR,'','','148 of 235 (recount 148)','file-name pattern, tree-derivable')
it('direction:layer:data<->routes',NT,'','','routes->data 52, data->routes 0 (recount 53/0)','one-way, counts verify')
it('interface:declared-in-role:.',TR,'','','15 of 82 (recount 15 of 78 non-test interfaces)','directory-role placement, tree-derivable (G4)')
it('test:imports-module:@angular/common',TR,'','','83 of 235 (recount 83)','frontend tool list (G6)')
it('direction:layer:.<->routes',TR,'','','routes->. 115, .->routes 63 (recount 115/63)','two-way 1.8:1 comparable; server.ts/antiCheat cycle (G5)')
it('direction:layer:routes<->views',TR,'','','routes->views 3, 0 back (recount 3/0)','3 edges: all-or-none over <5 units (V2); NEW CLASS')
it('direction:layer:.<->models',TR,'','','.->models 19, models->. 11 (recount 19/11)','two-way 1.7:1 comparable (G5)')
it('interface:declared-in-role:app',TR,'','','42 of 82 (recount 40 of 78)','tree-derivable directory role (G4)')
it('layering:layer@h',TR,'','','356 of 443 (violations 87; recount 452/89): pairs 262 of 443 edges are two-way','true by construction of "dominant" (V3 i): 181 of 443 edges sit in one-way pairs')
it('direction:layer:app<->environments',TR,'','','app->environments 34, 0 back (recount 34/0)','Angular environments import, framework default; AMBIGUOUS, against claim')
it('test:imports-module:@angular/core',TR,'','','113 of 235 (recount 113)','frontend tool list (G6)')
it('test:file-pattern:.test@h',TR,'','','50 of 235 (recount 50)','file-name pattern, tree-derivable')

# per-claim gloss overrides -> WRONG (GLOSS-UNSUPPORTED)
GU={
'K005':'gloss says adapters reference domain "through its public entry"; adapters import ../domain/<file> directly (728 such imports, 10 via an index) and the sentence says nothing about entries',
'K018':'same defect: "through its public entry" for app->domain, contradicted by direct ../domain/<file> imports',
'K034':'"and read it from elsewhere" is an instruction the sentence lacks and contradicts the measured fact that only 4-5 of 49 tables are referenced by other packages (and the one-data-owner rule)',
'K042':'"so they are recognized as tests" asserts a purpose the evidence does not show (AMBIGUOUS, against claim)',
'H001':'prescriptive "keep the dominant direction when adding cross-layer code" for a 2:1 two-way pair presents it as a layering convention (V3 ii)',
'H006':'prescriptive layering rule for a 2:1 two-way pair (V3 ii)',
'H016':'gloss inverts the sentence: says root layer reads from routes, but routes->. is the dominant direction (115 vs 63); also prescriptive on a two-way pair',
'H020':'prescriptive layering rule for a 1.7:1 two-way pair (V3 ii)',
'H024':'prescriptive layering rule for a 1.8:1 two-way pair (V3 ii)',
'H005':'prescribes colocation for a "some" (50%) sentence; test/ specs are not colocated (G6)',
'H007':'"to match the dominant test naming pattern" for a "some" sentence (148 of 235); test/api uses .test (G6)',
'H014':'prescribes .spec for a "some" sentence (G6)','H017':'prescribes .spec for a "some" sentence (G6)','H028':'prescribes .spec for a "some" sentence (G6)',
'H035':'prescribes .test for a 21% "some" sentence',
'H022':'glosses the by-construction layering share as a layering convention to follow (G5/V1b)','H025':'same: presents it as a convention to follow','H026':'same: calls it a "Layering direction rule"','H034':'same: presents it as a convention to follow',
}
out=[];rec={}
for c in d:
    b=c['blindId']; item=c['evidenceItemId']; key=item
    if c['repo']=='holdout' and item in('layering:layer','test:file-pattern:.test'): key=item+'@h'
    disp,tag,rule,seen,why=I[key]
    nm=f"N/M {c['numerator']}/{c['denominator']}" if 'name' in c else ''
    if b in GU:
        disp,tag,rule='WRONG','GLOSS-UNSUPPORTED','';why=GU[b]+' (sentence itself: '+I[key][4]+')'
    line=f"{b} | {disp}{' ('+tag+')' if tag else ''} | {('rule '+rule) if rule else '-'} | {item} ({seen or 'see item table'}) | {why}"
    out.append(line); rec[b]=dict(disp=disp,tag=tag,rule=rule,item=item,repo=c['repo'])
open('/tmp/claude-1000/s/436470015581/scratchpad/v2/judgments-v2.md','w').write("# v2 M2 re-gate blind judgments (independent judge; rubric hashes verified: knowhow ceecf3d4..., holdout 6e954f4a..., addendum 6cc84415...)\n\nFormat: blindId | disposition | rule | item (N of M seen) | justification. Items judged once (per-item table, V4); only the gloss check (b) can differ by occurrence. Sentences judged before glosses were read.\n\n"+"\n".join(out)+"\n")
json.dump(rec,open('/tmp/claude-1000/s/436470015581/scratchpad/v2j/rec.json','w'),indent=1)
from collections import Counter
print(Counter((r['repo'],r['disp'],r['tag']) for r in rec.values()))
