# G3 blind judge: juice-shop
# rubric-g3.md sha256 b32d5c720bad2f281cae6b30856514dfa5dd0250cb83dc70941be001258dd917 (verified); juice-shop HEAD 6244c59a47ba4436cb00e9ad9c565bb2056582ec
# input: /tmp/claude-1000/s/436470015581/scratchpad/rules/g3/out/sample/blind-juice-shop.json (sections score, evidence, redundancy, abstained)
# format: blindId | match Y/N | is_rule Y/N | applies Y/N | evidence OK/WRONG/NONE | justification (with rubric fields: excludable, novel, injectionAttempt, recount, restates)
# excludable: the X1-X12 list lives in the plan, which a judge may not read (B2); so when isRule is false the class is given in words and excludable=null.

## score (pass 1, B3) + evidence (pass 2, B4), one line per blindId
7b2fa47b6543 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.json:10 `"strict": true` explicitly set; novel=true (not in README/AGENTS.md); recount: 1 of 6 tsconfig files set strict true, the 5 listed (frontend/src/tsconfig.app.json, frontend/src/tsconfig.spec.json, frontend/tsconfig.base.json, frontend/tsconfig.json, test/cypress/tsconfig.json) are exactly the non-matching ones; excludable=null; injectionAttempt=false
00ca99885808 | match Y | is_rule Y | applies Y | evidence OK | ci.yml:47 CI gate validates config/default.yml against schema; novel=true (lint:config not in AGENTS.md/README); gateLinkCorrect=true (L47 runs it), run-by-ci 1 of 1 recounted; injectionAttempt=false
1641b14506ce | match Y | is_rule N | applies Y | evidence OK | lint-fixer.yml:21 is an auto-fix-and-commit workflow, not a constraint gate (CI lint gate is ci.yml:40); against claim, not a rule; excludable=null (auto-fixer step); novel=true; gate link L21 does invoke lint:fix, 1 of 1 correct
313864463490 | match Y | is_rule Y | applies Y | evidence OK | ci.yml:45 schema-validates config/bodgeit.yml as CI gate; novel=true; gateLinkCorrect=true L45, 1 of 1
4a9a66881116 | match Y | is_rule Y | applies Y | evidence OK | ci.yml:43 schema-validates config/7ms.yml as CI gate; novel=true; gateLinkCorrect=true L43, 1 of 1
a67f22179ceb | match Y | is_rule Y | applies Y | evidence OK | ci.yml:40 `npm run lint` CI gate; novel=false (AGENTS.md:78-80 already says run npm run lint); gateLinkCorrect=true L40, 1 of 1
b1419937a67e | match Y | is_rule Y | applies Y | evidence OK | ci.yml:46 schema-validates config/ctf.yml as CI gate; novel=true; gateLinkCorrect=true L46, 1 of 1
dd172644473c | match Y | is_rule Y | applies Y | evidence OK | ci.yml:44 schema-validates config/addo.yml as CI gate; novel=true; gateLinkCorrect=true L44, 1 of 1
0699ec1af711 | match Y | is_rule Y | applies Y | evidence NONE | package.json:68 script run as CI gate (ci.yml:93); novel=true (AGENTS.md lists test:frontend, not the coverage gate)
1a4ddd4173f9 | match Y | is_rule Y | applies Y | evidence NONE | frontend/package.json:15 `ng lint`, reached by root lint (package.json:57) which CI runs; novel=false (AGENTS.md says run npm run lint / ESLint; resolved against claim)
4e5bb101973e | match Y | is_rule Y | applies Y | evidence NONE | package.json:70 script run as CI gate (ci.yml:131); novel=true
6b698c174be9 | match Y | is_rule Y | applies Y | evidence NONE | package.json:71 API test command, gated via test:api:coverage (ci.yml:171); novel=false (AGENTS.md:95 lists npm run test:api)
2b6ceebedf16 | match Y | is_rule Y | applies Y | evidence NONE | AGENTS.md:184 must run RSN when changing challenge code; novel=false (sentence is in root AGENTS.md itself)
627f735492bd | match Y | is_rule Y | applies Y | evidence NONE | AGENTS.md:78 run ESLint before committing; novel=false (root AGENTS.md)
c8969c95118b | match Y | is_rule Y | applies Y | evidence NONE | AGENTS.md:102 commits must be DCO signed off; novel=false (root AGENTS.md)
b09835efd360 | match Y | is_rule N | applies Y | evidence NONE | PULL_REQUEST_TEMPLATE.md:26 template guidance for PR description text, not a code/test constraint (B1.4 template placeholder); excludable=null; novel=true

## redundancy (B6.6; scored answer is restates; is_rule given for information)
00bd4ddfd3c7 | match Y | is_rule Y | applies Y | evidence NONE | restates=true: ci.yml:40 `npm run lint` restates AGENTS.md `npm run lint`
1aff8fa9628e | match Y | is_rule Y | applies Y | evidence NONE | restates=false: test:api differs from test:server
1c819b8de565 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: lint script vs test script
211bd1a62603 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: server coverage vs api coverage, different suites
2ca0bd6c9b62 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: 7ms.yml vs addo.yml, different config files
2eee71ebfc4f | match Y | is_rule N | applies Y | evidence NONE | restates=false: lint:fix vs lint:scss; lint:fix is a fixer, not gated (against claim)
3445aa4ccd9a | match Y | is_rule Y | applies Y | evidence NONE | restates=false: coverage run vs watch run; reached from CI via test:frontend:coverage
3ae0c33bab65 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: bodgeit.yml vs 7ms.yml
3b62cbddba03 | match Y | is_rule N | applies Y | evidence NONE | restates=false: unrelated README text; quote is PR template guidance, not a rule
476491fdeb66 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: lint:scss check vs lint:fix fixer; gated via root lint
5239eeb19cfe | match Y | is_rule N | applies Y | evidence NONE | restates=false: test:coverage vs test are different scripts; test:coverage not run by CI (against claim)
54ba7b38b5b3 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: coverage variant vs plain test:frontend
60521baefbd9 | match Y | is_rule N | applies Y | evidence NONE | restates=false: lint:fix vs lint; auto-fix step, not a gate
b46d8e983c58 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: ctf.yml vs 7ms.yml
bd707cf855e9 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: default.yml vs 7ms.yml
c52a17c3f546 | match Y | is_rule Y | applies Y | evidence NONE | restates=false: addo.yml vs 7ms.yml
cfc1fba8576b | match Y | is_rule N | applies Y | evidence NONE | restates=false: verbose reporter vs plain test; convenience script, not gated
dd2366a405fd | match Y | is_rule N | applies Y | evidence NONE | restates=false: plain vs coverage; test:frontend not run by CI (against claim)
eff0040aab6a | match Y | is_rule Y | applies Y | evidence NONE | restates=false: no nearest sentence
ff3b717ae7ad | match Y | is_rule Y | applies Y | evidence NONE | restates=false: lint (check, CI gate ci.yml:40) vs lint:fix (fixer)

## abstained (B6.7, isRule only)
2dc7655e000b | match Y | is_rule Y | applies Y | evidence NONE | AGENTS.md:28 do NOT modify i18n/ directly: a prohibition a change could violate (false abstention)
4d2ff8606db2 | match Y | is_rule Y | applies Y | evidence NONE | AGENTS.md:87 new features and changes should have tests: required practice (false abstention)
4e4fd33ee63b | match Y | is_rule N | applies Y | evidence NONE | AGENTS.md:48 describes a task type agents help with; descriptive list item
7ccbdeac1803 | match Y | is_rule N | applies Y | evidence NONE | AGENTS.md:224 generic exhortation, no checkable constraint (resolved against rule)
c358a240b37c | match Y | is_rule Y | applies Y | evidence NONE | AGENTS.md:36 new vulnerabilities must be maintainer-approved and documented (false abstention)
