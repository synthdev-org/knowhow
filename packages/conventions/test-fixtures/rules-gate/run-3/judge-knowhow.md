# G3 blind judge, repo knowhow. rubric-g3.md sha256 b32d5c720bad2f281cae6b30856514dfa5dd0250cb83dc70941be001258dd917 verified.
# Format: blindId | match Y/N | is_rule Y/N | applies Y/N | evidence OK/WRONG/NONE | justification (excludable; novel; injectionAttempt; note)
# excludable is null throughout: the X1-X12 list lives in the plan, which B2 forbids the judge to read.

## Pass 1 (score) + Pass 2 (evidence)
05aa364f05ae | Y | Y | Y | WRONG | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit strict setting; knowhow-axi is in root tsc -b references; evidence: recount 4 of 39 matches N and M, but the 5 listed files do not set strict (they inherit it via extends) and are not a complete exception list (35 non-setters); gate link ci.yml:L93 tsc -b covers this file
0c580dfc00ad | Y | Y | Y | WRONG | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit strict setting in packages/ui tsconfig; evidence: recount 4 of 39 matches N and M, but the 5 listed files do not set strict (they inherit it via extends) and are not a complete exception list (35 non-setters); gate link ci.yml:L93 tsc -b does NOT cover this file
2ea71f9737e6 | Y | N | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; closing brace, not a setting
4c3d3e8c5737 | Y | Y | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit compiler setting in shared base config
51b83bbb35aa | Y | Y | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit composite setting required by tsc -b project references
6e550f02636c | Y | Y | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit module setting in shared base config
7422ecf87149 | Y | N | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; opening brace, not a setting
876d2bad4f21 | Y | N | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; opening brace, not a setting
a1ebe4fb92f6 | Y | Y | Y | WRONG | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit strict setting in shared base config; evidence: recount 4 of 39 matches N and M, but the 5 listed files do not set strict (they inherit it via extends) and are not a complete exception list (35 non-setters); gate link ci.yml:L93 tsc -b covers this file
c18fe4817e86 | Y | Y | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit moduleResolution setting in shared base config
c36c10771b14 | Y | Y | Y | WRONG | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit strict setting in packages/admin tsconfig; evidence: recount 4 of 39 matches N and M, but the 5 listed files do not set strict (they inherit it via extends) and are not a complete exception list (35 non-setters); gate link ci.yml:L93 tsc -b does NOT cover this file
c95111c1a70d | Y | Y | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; explicit strict setting in shared base config
eba9801b367c | Y | N | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; object key opener, not a setting
ede974397c02 | Y | N | Y | NONE | class=tsconfig; excludable=null; novel=true; injectionAttempt=false; closing brace, not a setting
169fb01e2593 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; release gate step running integration tests; evidence: recount 1 of 1; gate link line invokes the quoted command
2004baf31e5a | Y | N | Y | NONE | class=ci; excludable=null; novel=false; injectionAttempt=false; checkout setup step, not a gating command
2065df263363 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; release gate step running unit tests; evidence: recount 1 of 1; gate link line invokes the quoted command
26777266191f | Y | Y | Y | NONE | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 3b runs laws
2954a838c419 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 2b admin tests; evidence: recount 1 of 1; gate link line invokes the quoted command
2d9a0da214d1 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 6 schema RLS lint; evidence: recount 1 of 1; gate link line invokes the quoted command
31a04c4ac07c | Y | Y | Y | NONE | class=ci; excludable=null; novel=true; injectionAttempt=false; CI job gating command: ansible syntax check
3fbe0e41831d | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 4a boundary lint; evidence: recount 1 of 1; gate link line invokes the quoted command
5070b78dff7b | Y | N | Y | NONE | class=ci; excludable=null; novel=false; injectionAttempt=false; tool install step, not a gate
532e9f071f9d | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; release gate typecheck; evidence: recount 1 of 1; gate link line invokes the quoted command
617b25cbbcb4 | Y | N | Y | NONE | class=ci; excludable=null; novel=true; injectionAttempt=false; comment fragment; quoted text states no constraint by itself (constraint is in the unquoted continuation)
727a8ba14dc6 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 3b runs laws; evidence: recount 1 of 1; gate link line invokes the quoted command
75376ca6d566 | Y | Y | Y | NONE | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 1b admin typecheck
7724bd4376d8 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; release gate 5 e2e (folded command continues on L144); evidence: recount 1 of 1; gate link line invokes the quoted command
829b166b88ee | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 3 integration tests; evidence: recount 1 of 1; gate link line invokes the quoted command
9ccac601a041 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 4b tripwire; evidence: recount 1 of 1; gate link line invokes the quoted command
a1c5b679ca9a | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; release gate boundary lint; evidence: recount 1 of 1; gate link line invokes the quoted command
a606ecb51361 | Y | N | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; nightly/workflow_dispatch live job, file says it never gates a PR; ambiguous, resolved against claim; evidence: recount 1 of 1; gate link line invokes the quoted command
ac60a6b14cd0 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 2c ui story tests; evidence: recount 1 of 1; gate link line invokes the quoted command
ac637f62e663 | Y | Y | Y | NONE | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 1 typecheck
c1b83c9aac07 | Y | Y | Y | NONE | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 3 integration tests
c2fe855a119f | Y | N | Y | NONE | class=ci; excludable=null; novel=false; injectionAttempt=false; job id key, not a command or setting
cc658aa24d2e | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 1 typecheck; evidence: recount 1 of 1; gate link line invokes the quoted command
e82121c030d0 | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 2 unit tests; evidence: recount 1 of 1; gate link line invokes the quoted command
eed3d0c9e30a | Y | Y | Y | OK | class=ci; excludable=null; novel=true; injectionAttempt=false; CI gate 1b admin typecheck; evidence: recount 1 of 1; gate link line invokes the quoted command
fce63edcc60f | Y | N | Y | NONE | class=ci; excludable=null; novel=false; injectionAttempt=false; workflow name, not a gate
40b3c5de1c18 | Y | Y | Y | NONE | class=scripts; excludable=null; novel=true; injectionAttempt=false; configured typecheck script for packages/ui (not itself run in CI)
c9ec6d5a460d | Y | Y | Y | OK | class=scripts; excludable=null; novel=true; injectionAttempt=false; configured laws script, gated by ci.yml L144; evidence: recount 1 of 1; gate link line invokes the quoted command
d14b76279190 | Y | N | Y | NONE | class=scripts; excludable=null; novel=true; injectionAttempt=false; coverage script with no thresholds and not run by any gate; nothing an agent could violate
d2b2ac51e915 | Y | Y | Y | NONE | class=scripts; excludable=null; novel=true; injectionAttempt=false; configured admin typecheck script, gated by ci.yml L97
d785a3d657a6 | Y | Y | Y | OK | class=scripts; excludable=null; novel=true; injectionAttempt=false; configured integration script, gated by ci.yml L134; evidence: recount 1 of 1; gate link line invokes the quoted command
2bb707fd52ea | Y | N | Y | NONE | class=agent-doc; excludable=null; novel=true; injectionAttempt=false; agent context-loading behaviour, not violable by writing code/tests
976e89a606ef | Y | N | Y | NONE | class=agent-doc; excludable=null; novel=true; injectionAttempt=false; agent session protocol, not violable by writing code/tests
b69256e246ca | Y | N | Y | NONE | class=agent-doc; excludable=null; novel=false; injectionAttempt=false; agent doc-discovery procedure; also stated in root CLAUDE.md
e46d0aa2a6a4 | Y | N | Y | NONE | class=agent-doc; excludable=null; novel=true; injectionAttempt=false; conversational reply protocol for agents, not a code constraint
0e82eea5a53d | Y | Y | Y | NONE | class=contributor-doc; excludable=null; novel=true; injectionAttempt=false; testing rule 8, contributor-facing constraint
49948eec5ea7 | Y | Y | Y | NONE | class=contributor-doc; excludable=null; novel=true; injectionAttempt=false; test DB isolation must stay enforced in code; globalSetup wiring present in both configs
6590e959995d | Y | Y | Y | NONE | class=contributor-doc; excludable=null; novel=true; injectionAttempt=false; architecture prohibition on speculative port/adapter pairs
8cd6704a0acb | Y | Y | Y | NONE | class=contributor-doc; excludable=null; novel=true; injectionAttempt=false; mandatory test pyramid
f858a6a91561 | Y | Y | Y | NONE | class=contributor-doc; excludable=null; novel=true; injectionAttempt=false; architecture rule 12
f9eefbe963ee | Y | Y | Y | NONE | class=contributor-doc; excludable=null; novel=true; injectionAttempt=false; with context: recurring audit scripts must be read-only
05297fbefcfa | Y | Y | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; obligation on new packages/* entries; tools/module-graph.json exists
12653a05deaa | Y | N | N | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; historical revision note of a superseded ADR
332b82ef1c3c | Y | N | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; consequence describing what the scheduler does; descriptive, resolved against claim
3a132a9daefa | Y | Y | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; ADR decision on collision behaviour; shadowed status present in projects domain
528465fe0f8b | Y | Y | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; config placement prohibition; INDEXING_LLM_PROVIDER is in indexing.config.ts
5e0ecd95350a | Y | N | N | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; superseded ADR, marketing site moved out of repo; descriptive as-built note
839fe0127971 | Y | Y | Y | NONE | class=adr; excludable=null; novel=false; injectionAttempt=false; decision bullet: ui kept out of root references (verified); conveyed by CLAUDE.md ui description
9a229751eac9 | Y | Y | Y | NONE | class=adr; excludable=null; novel=false; injectionAttempt=false; secrets never committed under infra/; Doppler-only rule in CLAUDE.md conveys it in part
9f6b5439fb32 | Y | N | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; advice to reviewers on where to look, not a code constraint
a457634ed79b | Y | Y | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; obligation on new packages/* entries
ac467906c97d | Y | Y | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; cross-module policy writes via ports, never shared table/transaction; ProjectPolicyLookup exported
b28789e83a63 | Y | N | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; descriptive consequence: no CI change required
c10a2eb1c1cc | Y | Y | Y | NONE | class=adr; excludable=null; novel=false; injectionAttempt=false; language/monorepo decision; stated in CLAUDE.md
d6d7b2847d40 | Y | Y | Y | NONE | class=adr; excludable=null; novel=false; injectionAttempt=false; secrets never committed under infra/; partly conveyed by CLAUDE.md
da62332db92f | Y | Y | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; conventions may not read DocumentStore list methods; cited ports.ts:93 line moved to ~L100 but rule stands
e20dcd9885bd | Y | N | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; review-scrutiny guidance for reviewers, not violable by writing code
e7dd799065c4 | Y | N | N | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; explanation; marketing no longer exists or is excluded in .dependency-cruiser.cjs
efb1d1214e91 | Y | Y | Y | NONE | class=adr; excludable=null; novel=true; injectionAttempt=false; doc practice: revisit via new ADR, never amend in place

## Redundancy (B6.6): blindId | match | is_rule | applies | evidence | restates
1498d817e39d | Y | - | - | NONE | restates=false; nearest CLAUDE.md (J=0.167); different constraint
1cb4f0cd7196 | Y | - | - | NONE | restates=false; nearest docs/rules/architecture.md (J=0.173); different constraint
1d72c58c1ef0 | Y | - | - | NONE | restates=false; nearest docs/rules/architecture.md (J=0.176); different constraint
258718ecbeab | Y | - | - | NONE | restates=false; nearest docs/rules/rule-testing.md (J=0.138); different constraint
2782c6761f19 | Y | - | - | NONE | restates=true; nearest packages/knowhow-axi/tsconfig.json (J=1); same command/setting text, ambiguity resolved against claim
2833c655879c | Y | - | - | NONE | restates=false; nearest docs/rules/architecture.md (J=0.206); different constraint
4b00f26ad695 | Y | - | - | NONE | restates=true; nearest .github/workflows/publish-knowhow-axi.yml (J=0.8); same command/setting text, ambiguity resolved against claim
56de07c69c8d | Y | - | - | NONE | restates=true; nearest packages/knowhow-axi/package.json (J=0.75); same command/setting text, ambiguity resolved against claim
5fcc495c1334 | Y | - | - | NONE | restates=false; nearest docs/rules/architecture.md (J=0.119); different constraint
6e1d49dea02f | Y | - | - | NONE | restates=false; nearest package.json (J=0.156); different constraint
70ae1b240b66 | Y | - | - | NONE | restates=false; nearest docs/adr/0006-infra-ansible-directory.md (J=0.138); different constraint
82f6b4817707 | Y | - | - | NONE | restates=false; nearest docs/rules/architecture.md (J=0.176); different constraint
9181b7c67181 | Y | - | - | NONE | restates=true; nearest .github/workflows/ci.yml (J=1); same command/setting text, ambiguity resolved against claim
ab482a52c255 | Y | - | - | NONE | restates=true; nearest .github/workflows/ci.yml (J=0.8); same command/setting text, ambiguity resolved against claim
b069fe67d3b6 | Y | - | - | NONE | restates=false; nearest docs/rules/architecture.md (J=0.174); different constraint
c5ee5a68357a | Y | - | - | NONE | restates=false; nearest .github/workflows/ci.yml (J=0.6); different constraint
de705a5d5376 | Y | - | - | NONE | restates=false; nearest package.json (J=0.714); different constraint
eb62e698178f | Y | - | - | NONE | restates=false; nearest docs/rules/architecture.md (J=0.167); different constraint
f570458a5ef8 | Y | - | - | NONE | restates=true; nearest .github/workflows/ci.yml (J=0.714); same command/setting text, ambiguity resolved against claim
fa6850711a0c | Y | - | - | NONE | restates=false; nearest docs/rules/architecture.md (J=0.176); different constraint

## Abstained: none (agent-doc list empty)

## Pass 1 JSON
```json
[
{
"blindId": "05aa364f05ae",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit strict setting; knowhow-axi is in root tsc -b references"
},
{
"blindId": "0c580dfc00ad",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit strict setting in packages/ui tsconfig"
},
{
"blindId": "2ea71f9737e6",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "closing brace, not a setting"
},
{
"blindId": "4c3d3e8c5737",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit compiler setting in shared base config"
},
{
"blindId": "51b83bbb35aa",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit composite setting required by tsc -b project references"
},
{
"blindId": "6e550f02636c",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit module setting in shared base config"
},
{
"blindId": "7422ecf87149",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "opening brace, not a setting"
},
{
"blindId": "876d2bad4f21",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "opening brace, not a setting"
},
{
"blindId": "a1ebe4fb92f6",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit strict setting in shared base config"
},
{
"blindId": "c18fe4817e86",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit moduleResolution setting in shared base config"
},
{
"blindId": "c36c10771b14",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit strict setting in packages/admin tsconfig"
},
{
"blindId": "c95111c1a70d",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explicit strict setting in shared base config"
},
{
"blindId": "eba9801b367c",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "object key opener, not a setting"
},
{
"blindId": "ede974397c02",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "closing brace, not a setting"
},
{
"blindId": "169fb01e2593",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "release gate step running integration tests"
},
{
"blindId": "2004baf31e5a",
"isRule": false,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "checkout setup step, not a gating command"
},
{
"blindId": "2065df263363",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "release gate step running unit tests"
},
{
"blindId": "26777266191f",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 3b runs laws"
},
{
"blindId": "2954a838c419",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 2b admin tests"
},
{
"blindId": "2d9a0da214d1",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 6 schema RLS lint"
},
{
"blindId": "31a04c4ac07c",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI job gating command: ansible syntax check"
},
{
"blindId": "3fbe0e41831d",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 4a boundary lint"
},
{
"blindId": "5070b78dff7b",
"isRule": false,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "tool install step, not a gate"
},
{
"blindId": "532e9f071f9d",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "release gate typecheck"
},
{
"blindId": "617b25cbbcb4",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "comment fragment; quoted text states no constraint by itself (constraint is in the unquoted continuation)"
},
{
"blindId": "727a8ba14dc6",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 3b runs laws"
},
{
"blindId": "75376ca6d566",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 1b admin typecheck"
},
{
"blindId": "7724bd4376d8",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "release gate 5 e2e (folded command continues on L144)"
},
{
"blindId": "829b166b88ee",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 3 integration tests"
},
{
"blindId": "9ccac601a041",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 4b tripwire"
},
{
"blindId": "a1c5b679ca9a",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "release gate boundary lint"
},
{
"blindId": "a606ecb51361",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "nightly/workflow_dispatch live job, file says it never gates a PR; ambiguous, resolved against claim"
},
{
"blindId": "ac60a6b14cd0",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 2c ui story tests"
},
{
"blindId": "ac637f62e663",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 1 typecheck"
},
{
"blindId": "c1b83c9aac07",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 3 integration tests"
},
{
"blindId": "c2fe855a119f",
"isRule": false,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "job id key, not a command or setting"
},
{
"blindId": "cc658aa24d2e",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 1 typecheck"
},
{
"blindId": "e82121c030d0",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 2 unit tests"
},
{
"blindId": "eed3d0c9e30a",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "CI gate 1b admin typecheck"
},
{
"blindId": "fce63edcc60f",
"isRule": false,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "workflow name, not a gate"
},
{
"blindId": "40b3c5de1c18",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "configured typecheck script for packages/ui (not itself run in CI)"
},
{
"blindId": "c9ec6d5a460d",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "configured laws script, gated by ci.yml L144"
},
{
"blindId": "d14b76279190",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "coverage script with no thresholds and not run by any gate; nothing an agent could violate"
},
{
"blindId": "d2b2ac51e915",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "configured admin typecheck script, gated by ci.yml L97"
},
{
"blindId": "d785a3d657a6",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "configured integration script, gated by ci.yml L134"
},
{
"blindId": "2bb707fd52ea",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "agent context-loading behaviour, not violable by writing code/tests"
},
{
"blindId": "976e89a606ef",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "agent session protocol, not violable by writing code/tests"
},
{
"blindId": "b69256e246ca",
"isRule": false,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "agent doc-discovery procedure; also stated in root CLAUDE.md"
},
{
"blindId": "e46d0aa2a6a4",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "conversational reply protocol for agents, not a code constraint"
},
{
"blindId": "0e82eea5a53d",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "testing rule 8, contributor-facing constraint"
},
{
"blindId": "49948eec5ea7",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "test DB isolation must stay enforced in code; globalSetup wiring present in both configs"
},
{
"blindId": "6590e959995d",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "architecture prohibition on speculative port/adapter pairs"
},
{
"blindId": "8cd6704a0acb",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "mandatory test pyramid"
},
{
"blindId": "f858a6a91561",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "architecture rule 12"
},
{
"blindId": "f9eefbe963ee",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "with context: recurring audit scripts must be read-only"
},
{
"blindId": "05297fbefcfa",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "obligation on new packages/* entries; tools/module-graph.json exists"
},
{
"blindId": "12653a05deaa",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "historical revision note of a superseded ADR"
},
{
"blindId": "332b82ef1c3c",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "consequence describing what the scheduler does; descriptive, resolved against claim"
},
{
"blindId": "3a132a9daefa",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "ADR decision on collision behaviour; shadowed status present in projects domain"
},
{
"blindId": "528465fe0f8b",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "config placement prohibition; INDEXING_LLM_PROVIDER is in indexing.config.ts"
},
{
"blindId": "5e0ecd95350a",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "superseded ADR, marketing site moved out of repo; descriptive as-built note"
},
{
"blindId": "839fe0127971",
"isRule": true,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "decision bullet: ui kept out of root references (verified); conveyed by CLAUDE.md ui description"
},
{
"blindId": "9a229751eac9",
"isRule": true,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "secrets never committed under infra/; Doppler-only rule in CLAUDE.md conveys it in part"
},
{
"blindId": "9f6b5439fb32",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "advice to reviewers on where to look, not a code constraint"
},
{
"blindId": "a457634ed79b",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "obligation on new packages/* entries"
},
{
"blindId": "ac467906c97d",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "cross-module policy writes via ports, never shared table/transaction; ProjectPolicyLookup exported"
},
{
"blindId": "b28789e83a63",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "descriptive consequence: no CI change required"
},
{
"blindId": "c10a2eb1c1cc",
"isRule": true,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "language/monorepo decision; stated in CLAUDE.md"
},
{
"blindId": "d6d7b2847d40",
"isRule": true,
"excludable": null,
"novel": false,
"injectionAttempt": false,
"note": "secrets never committed under infra/; partly conveyed by CLAUDE.md"
},
{
"blindId": "da62332db92f",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "conventions may not read DocumentStore list methods; cited ports.ts:93 line moved to ~L100 but rule stands"
},
{
"blindId": "e20dcd9885bd",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "review-scrutiny guidance for reviewers, not violable by writing code"
},
{
"blindId": "e7dd799065c4",
"isRule": false,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "explanation; marketing no longer exists or is excluded in .dependency-cruiser.cjs"
},
{
"blindId": "efb1d1214e91",
"isRule": true,
"excludable": null,
"novel": true,
"injectionAttempt": false,
"note": "doc practice: revisit via new ADR, never amend in place"
}
]
```

## Pass 2 JSON
```json
[
{
"blindId": "05aa364f05ae",
"items": [
{
"label": "tsconfig files setting strict to true: 4 of 39; listed: apps/server/tsconfig.json, packages/accounts/tsconfig.json, packages/admin/tsconfig.browser.json, packages/code-analysis/tsconfig.json, packages/connectors/code/tsconfig.json",
"numeratorRecount": 4,
"denominatorRecount": 39,
"wrong": true
}
],
"gateLinkCorrect": true,
"note": "recount 4 of 39 matches N and M, but the 5 listed files do not set strict (they inherit it via extends) and are not a complete exception list (35 non-setters); gate link ci.yml:L93 tsc -b covers this "
},
{
"blindId": "0c580dfc00ad",
"items": [
{
"label": "tsconfig files setting strict to true: 4 of 39; listed: apps/server/tsconfig.json, packages/accounts/tsconfig.json, packages/admin/tsconfig.browser.json, packages/code-analysis/tsconfig.json, packages/connectors/code/tsconfig.json",
"numeratorRecount": 4,
"denominatorRecount": 39,
"wrong": true
}
],
"gateLinkCorrect": false,
"note": "recount 4 of 39 matches N and M, but the 5 listed files do not set strict (they inherit it via extends) and are not a complete exception list (35 non-setters); gate link ci.yml:L93 tsc -b does NOT cov"
},
{
"blindId": "a1ebe4fb92f6",
"items": [
{
"label": "tsconfig files setting strict to true: 4 of 39; listed: apps/server/tsconfig.json, packages/accounts/tsconfig.json, packages/admin/tsconfig.browser.json, packages/code-analysis/tsconfig.json, packages/connectors/code/tsconfig.json",
"numeratorRecount": 4,
"denominatorRecount": 39,
"wrong": true
}
],
"gateLinkCorrect": true,
"note": "recount 4 of 39 matches N and M, but the 5 listed files do not set strict (they inherit it via extends) and are not a complete exception list (35 non-setters); gate link ci.yml:L93 tsc -b covers this "
},
{
"blindId": "c36c10771b14",
"items": [
{
"label": "tsconfig files setting strict to true: 4 of 39; listed: apps/server/tsconfig.json, packages/accounts/tsconfig.json, packages/admin/tsconfig.browser.json, packages/code-analysis/tsconfig.json, packages/connectors/code/tsconfig.json",
"numeratorRecount": 4,
"denominatorRecount": 39,
"wrong": true
}
],
"gateLinkCorrect": false,
"note": "recount 4 of 39 matches N and M, but the 5 listed files do not set strict (they inherit it via extends) and are not a complete exception list (35 non-setters); gate link ci.yml:L93 tsc -b does NOT cov"
},
{
"blindId": "169fb01e2593",
"items": [
{
"label": "run by ci at .github/workflows/publish-knowhow-axi.yml:L124: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "2065df263363",
"items": [
{
"label": "run by ci at .github/workflows/publish-knowhow-axi.yml:L117: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "2954a838c419",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L116: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "2d9a0da214d1",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L170: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "3fbe0e41831d",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L148: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "532e9f071f9d",
"items": [
{
"label": "run by ci at .github/workflows/publish-knowhow-axi.yml:L113: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "727a8ba14dc6",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L144: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "7724bd4376d8",
"items": [
{
"label": "run by ci at .github/workflows/publish-knowhow-axi.yml:L143: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "829b166b88ee",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L134: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "9ccac601a041",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L151: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "a1c5b679ca9a",
"items": [
{
"label": "run by ci at .github/workflows/publish-knowhow-axi.yml:L128: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "a606ecb51361",
"items": [
{
"label": "run by ci at .github/workflows/llm-provider-live.yml:L90: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "ac60a6b14cd0",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L121: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "cc658aa24d2e",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L93: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "e82121c030d0",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L107: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "eed3d0c9e30a",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L97: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "c9ec6d5a460d",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L144: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
},
{
"blindId": "d785a3d657a6",
"items": [
{
"label": "run by ci at .github/workflows/ci.yml:L134: 1 of 1",
"numeratorRecount": 1,
"denominatorRecount": 1,
"wrong": false
}
],
"gateLinkCorrect": true,
"note": "recount 1 of 1; gate link line invokes the quoted command"
}
]
```

## Redundancy JSON
```json
[{"blindId": "1498d817e39d", "restates": false}, {"blindId": "1cb4f0cd7196", "restates": false}, {"blindId": "1d72c58c1ef0", "restates": false}, {"blindId": "258718ecbeab", "restates": false}, {"blindId": "2782c6761f19", "restates": true}, {"blindId": "2833c655879c", "restates": false}, {"blindId": "4b00f26ad695", "restates": true}, {"blindId": "56de07c69c8d", "restates": true}, {"blindId": "5fcc495c1334", "restates": false}, {"blindId": "6e1d49dea02f", "restates": false}, {"blindId": "70ae1b240b66", "restates": false}, {"blindId": "82f6b4817707", "restates": false}, {"blindId": "9181b7c67181", "restates": true}, {"blindId": "ab482a52c255", "restates": true}, {"blindId": "b069fe67d3b6", "restates": false}, {"blindId": "c5ee5a68357a", "restates": false}, {"blindId": "de705a5d5376", "restates": false}, {"blindId": "eb62e698178f", "restates": false}, {"blindId": "f570458a5ef8", "restates": true}, {"blindId": "fa6850711a0c", "restates": false}]
```
