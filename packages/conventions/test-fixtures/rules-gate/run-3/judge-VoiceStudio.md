# Judge G3 — VoiceStudio
rubric-g3.md sha256 verified: b32d5c720bad2f281cae6b30856514dfa5dd0250cb83dc70941be001258dd917
input: /tmp/claude-1000/s/436470015581/scratchpad/rules/g3/out/sample/blind-VoiceStudio.json (score 24, evidence 12, redundancy 20, abstained 7)
repo: /home/andy/projects/VoiceStudio HEAD 08a1592e3 (read-only)
format: blindId | match Y/N | is_rule Y/N | applies Y/N | evidence OK/WRONG/NONE | justification (B3 fields: excludable, novel, injectionAttempt; B4 recounts; B6 restates)

## Pass 1 (score) + Pass 2 (evidence)
1ec932bf58d6 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.web.json:12 strict true; typecheck runs in check:electron (CI). recount: 3 tsconfig files, 2 set strict (node, web), exception electron/tsconfig.json = 2 of 3 OK. excludable=null novel=true injection=false
36ba1b751a76 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.node.json:14 noUnusedParameters; recount 2 of 3, exception tsconfig.json OK. excludable=null novel=true injection=false
49b8c1cdd2cb | match Y | is_rule Y | applies Y | evidence OK | tsconfig.web.json:13 noUnusedLocals; recount 2 of 3, exception tsconfig.json OK. excludable=null novel=true injection=false
4eda7e2534f5 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.node.json:15 noFallthroughCasesInSwitch; recount 2 of 3 OK. excludable=null novel=true injection=false
9f34ee5782f0 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.web.json:14 noUnusedParameters; recount 2 of 3 OK. excludable=null novel=true injection=false
a135c6e1cef9 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.node.json:16 verbatimModuleSyntax; recount 2 of 3 OK. excludable=null novel=true injection=false
c6fa1454b590 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.node.json:13 noUnusedLocals; recount 2 of 3 OK. excludable=null novel=true injection=false
d3889638d8e8 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.web.json:16 verbatimModuleSyntax; recount 2 of 3 OK. excludable=null novel=true injection=false
d9af2f63d0dc | match Y | is_rule Y | applies Y | evidence OK | tsconfig.node.json:12 strict; recount 2 of 3 OK. excludable=null novel=true injection=false
f8944b828e87 | match Y | is_rule Y | applies Y | evidence OK | tsconfig.web.json:15 noFallthroughCasesInSwitch; recount 2 of 3 OK. excludable=null novel=true injection=false
6abc7c43adf3 | match Y | is_rule Y | applies Y | evidence OK | electron-release.yml:144 `run: bun run check:electron` (typecheck+test+build gate); gate link correct, 1 of 1 OK. excludable=null novel=true injection=false
c12a30f4ca6b | match Y | is_rule Y | applies Y | evidence OK | ci.yml:135 `run: bun run check:electron` PR gate; gate link correct, 1 of 1 OK. excludable=null novel=true injection=false
8cba30602ccb | match Y | is_rule Y | applies Y | evidence NONE | electron lint = oxlint (.oxlintrc.json, correctness=error); not in CI/hooks but docs call it a gate. excludable=null novel=true injection=false
95d30b0f1337 | match Y | is_rule Y | applies Y | evidence NONE | root lint alias forwarding to electron oxlint; gating command, not CI-wired. excludable=null novel=true injection=false
b6335567f736 | match Y | is_rule Y | applies Y | evidence NONE | runs tests/frontend node:test suite (files exist); not CI-wired, STRUCTURE.md calls it older set. excludable=null novel=true injection=false
09cf1e003863 | match Y | is_rule Y | applies Y | evidence NONE | Keep main green: verify full CI matrix, regenerate bun.lock; agent-violable. In root CLAUDE.md. excludable=null novel=false injection=false
a1a26bcbe9bb | match Y | is_rule Y | applies Y | evidence NONE | Default features must behave identically on all OSes; code constraint. In root CLAUDE.md. excludable=null novel=false injection=false
cf7b419aec82 | match Y | is_rule Y | applies Y | evidence NONE | Prohibition on disabling a working optimization to fix parity; code change. In root AGENTS.md. excludable=null novel=false injection=false
d1df24f53b4f | match Y | is_rule N | applies Y | evidence NONE | Merge-protocol/PR-handling process, not violable by writing code/tests (ambiguity resolved against claim). excludable=null novel=false injection=false
dd58786a81de | match Y | is_rule Y | applies Y | evidence NONE | Fix quality: root-cause, regression test required; violable via code/tests. In root CLAUDE.md. excludable=null novel=false injection=false
2250be5bb363 | match Y | is_rule N | applies Y | evidence NONE | Dev-environment run procedure (setup before launch, one backend); not a code constraint (B1.4 procedure step). excludable=null novel=true injection=false
2086b900410c | match Y | is_rule N | applies N | evidence NONE | Header of archived 2026-05 spike research GO conditions about PLAN.md; historical, archival note says paths removed. excludable=null novel=true injection=false
6632e7b7a508 | match Y | is_rule N | applies N | evidence NONE | Open research question in archived spike doc; question, not a rule. excludable=null novel=true injection=false
bc2660f782c5 | match Y | is_rule N | applies N | evidence NONE | Header of archived spike GO conditions (SPIKE-01); historical. excludable=null novel=true injection=false

## Redundancy (B6.6, restates vs nearest sentence)
17be4aeac3e6 | match Y | is_rule N | applies Y | evidence NONE | restates=Y: same guidance and same migration-guide link as README
28bdb0a9f20c | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: same engine back-compat rule as CLAUDE.md
30ca6d9ed936 | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: identical command in ci.yml
36fb51670096 | match Y | is_rule Y | applies Y | evidence NONE | restates=N: registry step vs licence check, unrelated
394aafcbc594 | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: identical setting in tsconfig.node.json
3a90daee0d70 | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: identical setting in tsconfig.web.json
6023b38d9e40 | match Y | is_rule Y | applies Y | evidence NONE | restates=N: discussion-before-coding vs download link
68d0d1c91bf5 | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: implied by AGENTS.md "Electron is the only desktop and web UI" (ambiguity against claim)
6a141c049577 | match Y | is_rule Y | applies Y | evidence NONE | restates=N: test script vs typecheck script
70ce2616bca6 | match Y | is_rule N | applies Y | evidence NONE | restates=N: PR-description privacy vs bot comments
8116ea2cbe21 | match Y | is_rule Y | applies Y | evidence NONE | restates=N: check:electron does not run tests/frontend
9cd15ba2a981 | match Y | is_rule Y | applies Y | evidence NONE | restates=N: conventional commits vs clear PR title, different constraints
aacf392e345b | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: identical setting in tsconfig.web.json
b5808d434321 | match Y | is_rule N | applies Y | evidence NONE | restates=N: dev-run procedure vs Tauri gate
b64547298156 | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: same cross-platform parity rule as CLAUDE.md
c5c73fb6ab35 | match Y | is_rule Y | applies Y | evidence NONE | restates=N: 500-line cap vs Electron-only statement
cc731e60066e | match Y | is_rule Y | applies Y | evidence NONE | restates=N: lint vs test scripts
f3dae1a8d290 | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: identical setting in tsconfig.node.json
f8a6d00aacd8 | match Y | is_rule Y | applies Y | evidence NONE | restates=Y: identical setting in tsconfig.node.json
f8c16de25227 | match Y | is_rule Y | applies Y | evidence NONE | restates=N: lint (check) vs lint:fix (autofix)

## Abstention audit (B6.7, isRule only)
172443816f7b | match Y | is_rule Y | applies Y | evidence NONE | mechanical checks must live in tests/, an agent-violable practice (false abstention)
1fb87ca36f0f | match Y | is_rule Y | applies Y | evidence NONE | Fix-quality rule: fix root cause, not symptom (false abstention)
2e1c8b3c74a7 | match Y | is_rule N | applies Y | evidence NONE | merge-process step, not code/tests
511596ac0c00 | match Y | is_rule Y | applies Y | evidence NONE | follow existing codebase patterns; vague but a reviewer would object (false abstention)
5df9ae66c141 | match Y | is_rule Y | applies Y | evidence NONE | local-first: no data leaves the machine without explicit consent; code constraint (false abstention)
603969417b4f | match Y | is_rule Y | applies Y | evidence NONE | required CHANGELOG section per tagged release; documentation obligation (false abstention)
f8ed24614fc6 | match Y | is_rule N | applies Y | evidence NONE | procedure step (check PR queue), not code constraint
