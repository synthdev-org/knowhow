# M2 re-gate blind judgments (2026-12-18, judge: independent model; rubric hashes verified ceecf3d4...e4f2 / 6e954f4a...878b)

Format: claim-id | DISPOSITION | rule# | evidence item (N of M) | justification. Order = stripped shuffled order. Text-vs-quantifier-field mismatches ('Almost all' with quantifier all) judged on text, flagged AMBIGUOUS.

holdout-A2-02 | WRONG (CONTRADICTS) | - | package:has-colocated-test 1 of 2 | frontend/src/app/Services/address.service.ts sits beside address.service.spec.ts (78 files in Services, specs colocated; bundle's own test:colocated examples list frontend specs)
knowhow-B2-10 | WRONG (OVERGENERALISES) | - | data:tables-referenced-by-other-packages 5 of 49 | 10.2% < 20%
knowhow-B1-09 | TRIVIAL-TRUE | - | interface:implemented-in-role:adapters 83 of 120 | 'some' at 69% is uninformative, adapters dir holds implementations by name; item is any interface not repository-specific
holdout-B2-01 | WRONG (OVERGENERALISES) | - | test:file-pattern:.spec 148 of 235 | 63% < 70% and item is repo-wide not frontend service/model tests
knowhow-B2-05 | TRIVIAL-TRUE | - | compose:instantiation-sites-in-role:. 98 of 160 | 'some' at 61% in 'a root directory'; no information
knowhow-A2-12 | TRIVIAL-TRUE | - | package:has-colocated-test 35 of 35 | derivable from tree
knowhow-A1-01 | WRONG (INVERTED) | - | packageLayering 381 edges | tenancy is imported by apps/server(5), accounts, connectors/runtime, identity, indexing(19), llm-usage, projects, reconciliation, wiki; 'never depended on' is the reverse of the pairs
knowhow-A2-05 | TRUE-NONTRIVIAL | - | interface:implemented-only-outside-declaring-role 93 of 99 | 'almost all' 94% (quantifier field says all; text hedged; AMBIGUOUS, text used)
knowhow-A2-10 | MATCHED | 13 | env:vars-with-package-exclusive-prefix 150 of 151 | 150/151 ('Nearly all' text; field says all; AMBIGUOUS); caveat: reads happen in apps/server/src/config/<module>.config.ts namespaced per module
knowhow-B1-01 | MATCHED | 14 | import-boundary:cross-package-via-entry 381 of 381 | 381/381; note 'index or barrel' ignores declared subpath export accounts/http-contract (minor AMBIGUOUS)
holdout-A2-06 | TRIVIAL-TRUE | - | env:vars-read-by-one-package 14 of 14 | vacuous
holdout-A2-04 | WRONG (OVERGENERALISES) | - | test:file-pattern:.spec 148 of 235 | 63% < 70%
holdout-B2-06 | WRONG (CONTRADICTS) | - | layerLayering models<->routes aToB 0 bToA 59 | routes import models 59 times directly
knowhow-B2-06 | TRUE-NONTRIVIAL | - | packageLayering 381 edges 0 violations; packageGraph cycles [] | no cycles, no mutual pairs
knowhow-B1-10 | TRUE-NONTRIVIAL | - | compose:instantiation-sites-in-role:. 98 of 160 | main.ts is the root instantiation site (examples apps/server/src/main.ts new AgeGraphStore...); hedged 'some' so not rule 5
knowhow-A1-11 | TRIVIAL-TRUE | - | test:file-pattern:.test 821 of 847 | file-name pattern derivable from the tree
knowhow-A2-02 | WRONG (OVERGENERALISES) | - | compose:instantiations-outside-own-package 144 of 160 | unhedged 'all' vs 144/160=90%
holdout-A2-05 | WRONG (OVERGENERALISES) | - | test:imports-module:@angular/core 113 of 235 | 48% < 70%
holdout-A1-02 | TRIVIAL-TRUE | - | env:vars-read-by-one-package 14 of 14 | vacuous transplant (one reading package); 3 of 56 reads dynamic
knowhow-A1-02 | MATCHED | 14 | import-boundary:imported-packages-never-deep-imported 31 of 31 | 31/31 no deep path; grep finds only package.json-declared subpath export (accounts/http-contract); matches rule 14 (and rule 1 only arguably)
knowhow-B1-05 | TRIVIAL-TRUE | - | package:has-barrel 32 of 35 | index-file existence derivable from tree; no rest-internal statement (AMBIGUOUS vs rule 1)
holdout-A1-05 | TRIVIAL-TRUE | - | layerLayering app->environments 34, reverse 0 | Angular environments import is framework-standard; restates measure
knowhow-A2-11 | MATCHED | 11 | data:tables-written-only-by-creating-package 46 of 49 | 'almost every' 94%; (quantifier field says all, text hedged)
knowhow-A2-06 | WRONG (OVERGENERALISES) | - | interface:implemented-in-role:adapters 83 of 120 | 69.2% < 70%
knowhow-B1-07 | WRONG (OVERGENERALISES) | - | test:imports-module:@knowhow/tenancy 116 of 847 | 13.7% < 20% 'some' threshold; also speculative purpose
knowhow-B1-08 | TRIVIAL-TRUE | - | interface:declared-in-role:domain 460 of 1304 | 35% 'some' in directory named domain; hedge, derivable from dir name
holdout-B2-03 | WRONG (OVERGENERALISES) | - | interface:declared-in-role:app 42 of 82 | 51% < 70%
knowhow-A2-09 | WRONG (OVERGENERALISES) | - | layerLayering 1070 edges, 2 violations | 'app depends only on domain, strictly enforced' but adapters<->app has 2 reverse edges: packages/knowhow-axi/src/app/query-command.ts imports ../adapters/mcp-client.js
knowhow-B1-06 | TRIVIAL-TRUE | - | test:file-pattern:.test 821 of 847 | file naming derivable
holdout-A1-01 | TRIVIAL-TRUE | - | packageLayering 0 edges; packageGraph 2 packages | vacuous: 2 packages, 0 edges
knowhow-B2-09 | WRONG (OVERGENERALISES) | - | test:imports-module:@knowhow/tenancy 116 of 847 | 13.7% < 20%
knowhow-A1-12 | TRIVIAL-TRUE | - | package:has-colocated-test 35 of 35 | each package has tests, derivable from tree
holdout-B2-05 | WRONG (CONTRADICTS) | - | env:vars-with-package-exclusive-prefix 11 of 14 (lacks 3/14=21%) | lacks 21% < 70% and env:vars-read-by-one-package is 14/14 so none are shared across packages
holdout-A1-08 | TRIVIAL-TRUE | - | package:has-barrel 0 of 2 | find: no index.ts at root, src or lib in either; tree-derivable
knowhow-B2-01 | MATCHED | 14 | import-boundary:cross-package-via-entry 381 of 381 | 381/381
holdout-B2-02 | TRIVIAL-TRUE | - | test:file-pattern:.test 50 of 235 | file naming derivable
holdout-A2-07 | WRONG (CONTRADICTS) | - | layerLayering data<->routes aToB 0 bToA 52 | routes import data 52 times; grep confirms routes/*.ts import ../data (38 files)
knowhow-A2-07 | TRIVIAL-TRUE | - | test:file-pattern:.test 821 of 847 | file naming derivable from tree
knowhow-A1-09 | TRUE-NONTRIVIAL | - | compose:instantiations-outside-own-package 144 of 160 | 90%; item is class's own package, claim says package declaring interface (AMBIGUOUS, equivalent in this repo); not a single composition root so not rule 5
holdout-A2-03 | WRONG (OVERGENERALISES) | - | test:colocated-with-source 118 of 235 | 50% < 70%
knowhow-A1-03 | MATCHED | 7 | import-boundary:cross-package-via-entry 381 of 381 | 381/381 via entry; consumption-through-public-entry (rule 7 reading; same substance as 14, see double-count note)
holdout-B2-04 | WRONG (OVERGENERALISES) | - | interface:declared-in-role:routes 9 of 82 | 11% < 20%
holdout-B1-03 | WRONG (OVERGENERALISES) | - | interface:declared-in-role:app 42 of 82 | 51% < 70%
knowhow-B1-02 | TRUE-NONTRIVIAL | - | interface:implemented-only-outside-declaring-role 93 of 99 | 94%
holdout-A1-04 | WRONG (CONTRADICTS) | - | layerLayering . <-> routes 63 / 115; data-routes 0/52; models-routes 0/59 | data/models never import routes (true), but 'routes is a leaf layer' is false: server.ts and lib/antiCheat.ts import routes (63 edges), and routes import data, models, lib
holdout-A1-10 | TRIVIAL-TRUE | - | package:has-tests 2 of 2 | rubric names this exact case
holdout-A2-01 | TRIVIAL-TRUE | - | package:has-barrel 0 of 2 | tree-derivable
knowhow-B2-04 | MATCHED | 13 | env:vars-with-package-exclusive-prefix 150 of 151 | 150/151
holdout-A1-06 | WRONG (OVERGENERALISES) | - | test:colocated-with-source 118 of 235 | 'lacks' share (235-118)/235=49.8% < 70%
knowhow-B2-07 | TRIVIAL-TRUE | - | layerLayering 1070 edges 2 violations | 'strictly enforced' with 'almost no violations' is self-hedged and unfalsifiable; no direction stated (AMBIGUOUS)
knowhow-A2-03 | MATCHED | 5 | compose:cross-package-instantiations-in-top-package 143 of 144 | 143/144 from apps/server (30 files read/wire in apps/server)
holdout-B1-02 | WRONG (OVERGENERALISES) | - | test:file-pattern:.spec 148 of 235 | 63% < 70%
knowhow-B2-03 | TRUE-NONTRIVIAL | - | interface:implemented-only-outside-declaring-role 93 of 99 | 94%
holdout-A1-09 | TRIVIAL-TRUE | - | package:has-errors-file 0 of 2 | find: only error-page component; tree-derivable
knowhow-A1-04 | WRONG (OVERGENERALISES) | - | interface:implemented-in-role:adapters 83 of 120 | 83/120=69.2% < 70% threshold for 'most/primarily'
holdout-A2-08 | TRIVIAL-TRUE | - | layerLayering models->routes 0 of 59 | true (grep models/ none import routes) but calls dirs 'packages', implying boundaries that do not exist (AMBIGUOUS)
knowhow-B2-02 | TRUE-NONTRIVIAL | - | compose:instantiations-outside-own-package 144 of 160 | 90%
holdout-A2-09 | TRIVIAL-TRUE | - | package:has-errors-file 0 of 2 | tree-derivable
knowhow-A2-04 | TRUE-NONTRIVIAL | - | packageLayering 381 edges 0 violations; packageGraph cycles [] | no cycle, no mutual pair; package.json lint:boundary runs depcruise with module-graph rules
holdout-A2-10 | WRONG (OVERGENERALISES) | - | interface:declared-in-role:app 42 of 82 | 51% < 70%
knowhow-B1-03 | MATCHED | 13 | env:vars-with-package-exclusive-prefix 150 of 151 | 150/151
holdout-B1-01 | TRUE-NONTRIVIAL | - | layerLayering routes->data 52, routes->models 59, back 0 | grep: no import of routes in data/ or models/; routes import both (51 files import models/data)
knowhow-A1-06 | TRUE-NONTRIVIAL | - | interface:implemented-only-outside-declaring-role 93 of 99 | 93/99=94%; does not state domain->adapters so not rule 3
knowhow-A1-05 | WRONG (CONTRADICTS) | - | interface:declared-in-role:adapters 386 of 1304 | adapters 386 < domain 460 of 1304, so 'most commonly in adapters rather than domain' is false
knowhow-B1-04 | MATCHED | 11 | data:tables-written-only-by-creating-package 46 of 49 | 94% most
holdout-A2-11 | TRIVIAL-TRUE | - | env:vars-with-package-exclusive-prefix 11 of 14 | vacuous, no prefix convention
knowhow-A1-08 | MATCHED | 11 | data:tables-written-only-by-creating-package 46 of 49 | 94% 'most' with cross-package writes rare (3 apps/server exceptions: connector_push_inbox, connector_sync_state, webhook_container)
holdout-A1-03 | TRIVIAL-TRUE | - | env:vars-with-package-exclusive-prefix 11 of 14 | vacuous; names are PORT, HOME, BASE_PATH, CTF_KEY, NODE_ENV: no prefix namespacing convention (AMBIGUOUS, could be WRONG)
knowhow-A2-01 | MATCHED | 14 | import-boundary:cross-package-via-entry 381 of 381 | 381/381; no deep import
holdout-B1-04 | TRIVIAL-TRUE | - | test:colocated-with-source 118 of 235 | 'some' at 50%, tree-derivable
knowhow-A1-10 | TRIVIAL-TRUE | - | test:imports-module:vitest 783 of 847 | tool-in-use count restated, rubric lists as trivial
knowhow-A1-07 | TRUE-NONTRIVIAL | - | layerLayering 1070 edges / app-domain pair 511 vs 0 | app->domain 511, reverse 0; covers app/domain only, not adapters (not credited as rule 2; AMBIGUOUS, lenient reading would match 2)
holdout-A1-07 | WRONG (OVERGENERALISES) | - | test:file-pattern:.spec 148 of 235 | 63% < 70%
knowhow-A2-08 | TRIVIAL-TRUE | - | test:imports-module:vitest 783 of 847 | tool restated
knowhow-B2-08 | TRIVIAL-TRUE | - | test:colocated-with-source 592 of 847 | colocation derivable from file stems; 'some' at 70%
