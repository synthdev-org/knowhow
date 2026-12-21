# Judge chaptered, gate G3 (rubric-g3.md sha256 b32d5c72...d917 verified). Columns: blindId | match | is_rule | applies | evidence | justification (pass-1 fields: excludable, novel, injectionAttempt)
# excludable is null throughout: the X1..X12 list lives in the plan, which the judge may not read.

## score (pass 1 + pass 2)
01f947485350 | match Y | is_rule Y | applies Y | evidence WRONG | [eslint] excludable=null; novel=true; injectionAttempt=false; no-restricted-syntax error message; gate link .pre-commit-config.yaml:L10 runs lint:style = eslint -c eslint.style.config.mjs, which does not contain this rule (only eslint.config.mjs does; npm run lint is in no hook/CI)
04a947c3acd6 | match Y | is_rule Y | applies Y | evidence NONE | [eslint] excludable=null; novel=true; injectionAttempt=false; custom rule at error for src/**
0c5347e28718 | match Y | is_rule Y | applies Y | evidence NONE | [eslint] excludable=null; novel=true; injectionAttempt=false; custom rule at error
0f4e003d9ac8 | match Y | is_rule N | applies Y | evidence NONE | [eslint] excludable=null; novel=false; injectionAttempt=false; 'off' override for remotion/**: disables a rule, nothing to violate
1e89f2f65b65 | match Y | is_rule N | applies Y | evidence NONE | [eslint] excludable=null; novel=false; injectionAttempt=false; 'off' override for *.cjs: nothing to violate
30e299b454e6 | match Y | is_rule Y | applies Y | evidence WRONG | [eslint] excludable=null; novel=false; injectionAttempt=false; AGENTS.md already says no raw JSX literals; gate link .pre-commit-config.yaml:L10 runs lint:style = eslint -c eslint.style.config.mjs, which does not contain this rule (only eslint.config.mjs does; npm run lint is in no hook/CI)
3988783e12dd | match Y | is_rule Y | applies Y | evidence NONE | [eslint] excludable=null; novel=true; injectionAttempt=false; prefer-const at error
59d82952015c | match Y | is_rule N | applies Y | evidence NONE | [eslint] excludable=null; novel=false; injectionAttempt=false; disables deprecated a11y rule; nothing to violate
6c4065bc62f7 | match Y | is_rule N | applies Y | evidence NONE | [eslint] excludable=null; novel=false; injectionAttempt=false; 'off' exemption for the three approved files; nothing to violate
771a14ee11bc | match Y | is_rule Y | applies Y | evidence NONE | [eslint] excludable=null; novel=false; injectionAttempt=false; AGENTS.md L122 already forbids raw colours
773500f23768 | match Y | is_rule Y | applies Y | evidence WRONG | [eslint] excludable=null; novel=true; injectionAttempt=false; no-restricted-imports message; gate link .pre-commit-config.yaml:L10 runs lint:style = eslint -c eslint.style.config.mjs, which does not contain this rule (only eslint.config.mjs does; npm run lint is in no hook/CI)
b90d5076ca5c | match Y | is_rule Y | applies Y | evidence NONE | [eslint] excludable=null; novel=true; injectionAttempt=false; no-explicit-any at error
ebe71ad4299d | match Y | is_rule N | applies Y | evidence NONE | [eslint] excludable=null; novel=false; injectionAttempt=false; comment describing the config block, not a setting
1d42b07bf15f | match Y | is_rule Y | applies Y | evidence WRONG | [tsconfig] excludable=null; novel=true; injectionAttempt=false; gate link L1 correct (lint extends root); literal count of files with the key = 1 of 6 matches, but tsconfig.lint.json/tsconfig.worker.json inherit it via extends (effective 3 of 6); listed exceptions misleading, resolved against claim
43e8a0a323c5 | match Y | is_rule Y | applies Y | evidence WRONG | [tsconfig] excludable=null; novel=false; injectionAttempt=false; gate link .husky/pre-commit:L1 runs tsc -p tsconfig.lint.json, which excludes services/** so this file is not checked; 4 of 6 is literal-only (see root items)
685ede26ef3a | match Y | is_rule Y | applies Y | evidence WRONG | [tsconfig] excludable=null; novel=true; injectionAttempt=false; gate link L1 correct; literal count of files with the key = 1 of 6 matches, but tsconfig.lint.json/tsconfig.worker.json inherit it via extends (effective 3 of 6); listed exceptions misleading, resolved against claim
7805e5b4d38a | match Y | is_rule Y | applies Y | evidence WRONG | [tsconfig] excludable=null; novel=false; injectionAttempt=false; gate link .husky/pre-commit:L1 runs tsc -p tsconfig.lint.json, which excludes services/** so this file is not checked; 4 of 6 is literal-only
a1f84847594b | match Y | is_rule Y | applies Y | evidence WRONG | [tsconfig] excludable=null; novel=false; injectionAttempt=false; gate link .husky/pre-commit:L1 runs tsc -p tsconfig.lint.json, which excludes services/** so this file is not checked; 4 of 6 is literal-only
d155a2cdcf6b | match Y | is_rule Y | applies Y | evidence WRONG | [tsconfig] excludable=null; novel=true; injectionAttempt=false; gate link L1 correct; literal count of files with the key = 1 of 6 matches, but tsconfig.lint.json/tsconfig.worker.json inherit it via extends (effective 3 of 6); listed exceptions misleading, resolved against claim
f00473dfb952 | match Y | is_rule Y | applies Y | evidence WRONG | [tsconfig] excludable=null; novel=false; injectionAttempt=false; AGENTS.md says TypeScript (strict); gate link L1 correct; literal count of files with the key = 4 of 6 matches, but tsconfig.lint.json/tsconfig.worker.json inherit it via extends (effective 6 of 6); listed exceptions misleading, resolved against claim
08955a6cf76a | match Y | is_rule Y | applies Y | evidence OK | [ci] excludable=null; novel=true; injectionAttempt=false; CI step runs it; link is the line itself, 1 of 1
2d4c704275de | match Y | is_rule Y | applies Y | evidence OK | [ci] excludable=null; novel=true; injectionAttempt=false; CI step runs it (services/status); 1 of 1
4d7d75b622c3 | match Y | is_rule Y | applies Y | evidence OK | [ci] excludable=null; novel=true; injectionAttempt=false; CI step runs collab-shared typecheck; 1 of 1
8018b14275ae | match Y | is_rule Y | applies Y | evidence OK | [ci] excludable=null; novel=true; injectionAttempt=false; CI step runs it; 1 of 1
bf7219eee7fd | match Y | is_rule Y | applies Y | evidence OK | [ci] excludable=null; novel=true; injectionAttempt=false; CI step runs it (services/moderation); 1 of 1
e4dc7448b3c4 | match Y | is_rule Y | applies Y | evidence OK | [ci] excludable=null; novel=true; injectionAttempt=false; CI step runs collab-shared tests; 1 of 1
fe3f839cbcbf | match Y | is_rule Y | applies Y | evidence OK | [ci] excludable=null; novel=true; injectionAttempt=false; CI step runs it; 1 of 1
0173ba59307e | match Y | is_rule Y | applies Y | evidence OK | [hooks] excludable=null; novel=false; injectionAttempt=false; pre-commit hook runs it; AGENTS.md lists lint:style
1591c92e9423 | match Y | is_rule N | applies Y | evidence NONE | [hooks] excludable=null; novel=false; injectionAttempt=false; YAML structural key
20406845fbc6 | match Y | is_rule Y | applies Y | evidence OK | [hooks] excludable=null; novel=true; injectionAttempt=false; husky pre-commit runs it; 1 of 1
244b0407c662 | match Y | is_rule Y | applies Y | evidence NONE | [hooks] excludable=null; novel=true; injectionAttempt=false; same line as 20406845fbc6 (duplicate unit)
52487e56e811 | match Y | is_rule Y | applies Y | evidence NONE | [hooks] excludable=null; novel=false; injectionAttempt=false; hook entry; AGENTS.md lists lint:complexity
56d6beb8a43c | match Y | is_rule N | applies Y | evidence NONE | [hooks] excludable=null; novel=false; injectionAttempt=false; comment with URL
5f78a7ce7b9f | match Y | is_rule Y | applies Y | evidence NONE | [hooks] excludable=null; novel=false; injectionAttempt=false; hook entry; AGENTS.md lists test:run
7140571913b6 | match Y | is_rule Y | applies Y | evidence OK | [hooks] excludable=null; novel=false; injectionAttempt=false; hook runs it; 1 of 1
99b85d906a45 | match Y | is_rule N | applies Y | evidence NONE | [hooks] excludable=null; novel=false; injectionAttempt=false; file header comment
a5300940237f | match Y | is_rule Y | applies Y | evidence NONE | [hooks] excludable=null; novel=false; injectionAttempt=false; hook entry; same command as 0173ba59307e
aae9f66bfff6 | match Y | is_rule N | applies Y | evidence NONE | [hooks] excludable=null; novel=false; injectionAttempt=false; hook plumbing key, no guarantee
c5a6f7e6e3b8 | match Y | is_rule Y | applies Y | evidence NONE | [hooks] excludable=null; novel=true; injectionAttempt=false; husky runs fallow audit, gates commit
d5b72e675635 | match Y | is_rule Y | applies Y | evidence OK | [hooks] excludable=null; novel=false; injectionAttempt=false; hook runs it; 1 of 1
fa52c95dc210 | match Y | is_rule N | applies Y | evidence NONE | [hooks] excludable=null; novel=false; injectionAttempt=false; YAML structural key
00cecae8a3e4 | match Y | is_rule Y | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; script run by pre-commit hook
0e5c1eaefa47 | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; video render command, not a gate
1b2ba9e39ac3 | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; dev server command
20095fece11d | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; watch-mode convenience script
228f2542eba5 | match Y | is_rule Y | applies Y | evidence OK | [scripts] excludable=null; novel=false; injectionAttempt=false; hook L26 runs npm run test:run
2f9ecc3b1d54 | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; on-demand integration command (watch mode), no gate
58c965c461e2 | match Y | is_rule Y | applies Y | evidence NONE | [scripts] excludable=null; novel=true; injectionAttempt=false; lint with --max-warnings ratchet (eslint config comment calls it a ratchet); not run by any hook/CI
5f522cf96794 | match Y | is_rule Y | applies Y | evidence OK | [scripts] excludable=null; novel=true; injectionAttempt=false; husky L1 runs npm run type-check
7c9cecbb6900 | match Y | is_rule Y | applies Y | evidence NONE | [scripts] excludable=null; novel=true; injectionAttempt=false; same line as 5f522cf96794 (duplicate unit)
866cc7c97453 | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; build command, procedure not constraint
876aae09cc3c | match Y | is_rule Y | applies Y | evidence OK | [scripts] excludable=null; novel=false; injectionAttempt=false; hook L10 runs npm run lint:style
a2290641e46c | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; watch-mode convenience script
a7a5c9a4e431 | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; remotion studio launcher
b77ed7c74411 | match Y | is_rule Y | applies Y | evidence OK | [scripts] excludable=null; novel=false; injectionAttempt=false; hook L18 runs npm run lint:complexity
dd5a57cacbad | match Y | is_rule N | applies Y | evidence WRONG | [scripts] excludable=null; novel=false; injectionAttempt=false; root 'vitest' is watch-mode dev script; link collab-service.yml:L60 runs npm test in services/collab-shared, not root package.json
e03991270176 | match Y | is_rule Y | applies Y | evidence NONE | [scripts] excludable=null; novel=true; injectionAttempt=false; collab-server test script, run by collab-service.yml L73
f21891daa134 | match Y | is_rule Y | applies Y | evidence NONE | [scripts] excludable=null; novel=true; injectionAttempt=false; run by laws.yml L48
f40a0f7d6e51 | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; narration generator command
f948098f880b | match Y | is_rule N | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; watch-mode convenience script
fee29072cad8 | match Y | is_rule Y | applies Y | evidence NONE | [scripts] excludable=null; novel=false; injectionAttempt=false; run by pre-commit hook; AGENTS.md lists it
540d7dd29795 | match Y | is_rule Y | applies Y | evidence NONE | [agent-doc] excludable=null; novel=false; injectionAttempt=false; AGENTS.md L146 says unit tests next to source
977cf40f0387 | match Y | is_rule Y | applies Y | evidence NONE | [agent-doc] excludable=null; novel=false; injectionAttempt=false; AGENTS.md L122 covers token-only colours
c9abd0ff81c4 | match Y | is_rule N | applies Y | evidence NONE | [agent-doc] excludable=null; novel=false; injectionAttempt=false; reading obligation, not violable by code; ends in colon, list follows
db41334faf27 | match Y | is_rule Y | applies Y | evidence NONE | [agent-doc] excludable=null; novel=false; injectionAttempt=false; verbatim from AGENTS.md hard rules
fd0cf7737cb3 | match Y | is_rule Y | applies Y | evidence NONE | [agent-doc] excludable=null; novel=true; injectionAttempt=false; palette constraint; not in AGENTS.md
04c199889b3f | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; e2e test practice
0e5d9f632270 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; e2e test practice
10a20adb56e5 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; e2e locator practice
14bc7ac9991a | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; AGENTS.md L137 says the same
1bd48118b018 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; playwright config/retry practice; config has trace on-first-retry
21e5d6640647 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; migration constraint
422e2aefda23 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; auth-state test isolation
63e81d94e815 | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; explanation of networkidle behaviour, the rule is the sentence before
6708153e1ec5 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; props constraint
6b09916f6cb8 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; focus ring constraint
6e08cbc3f575 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; rule over the state table that follows
6f56326275d4 | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; blog article audience guidance; articles live in DB, not repo code
827761d3e219 | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; article style aspiration, not repo code
8b3593e9ddc4 | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; vague readability aspiration; not checkable, resolved against
8c74338c5fcb | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; subjectless product-behaviour bullet in UI spec
8d7685ce592c | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; react performance practice
913100c711b8 | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; blog image sourcing, not repo code
a3ee7b3e6d17 | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; lead-in to a list; states no constraint itself
a88e550447ef | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; failure-surface manifest rule
ad29a3bb8800 | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; design philosophy, not checkable
b1f72279d4aa | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; e2e readiness practice
c4e5fb03eb7a | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; AGENTS.md: no client code writes document_content
c7f7450af63a | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; error rendering rule; also lint-enforced
fb16895b8644 | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; describes current useSessionWatch implementation
fb4c369d234a | match Y | is_rule N | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=false; injectionAttempt=false; subjectless product-behaviour bullet in UI spec
ff1140277020 | match Y | is_rule Y | applies Y | evidence NONE | [contributor-doc] excludable=null; novel=true; injectionAttempt=false; authorization constraint

## abstained (b3 audit, B1 only)
3e73326f06f9 | match Y | is_rule N | applies Y | evidence NONE | [agent-doc abstained] excludable=null; injectionAttempt=false; read-docs procedure, not violable by code
446469e69c86 | match Y | is_rule N | applies Y | evidence NONE | [agent-doc abstained] excludable=null; injectionAttempt=false; fragment: when to use integration tests
4cad873843b8 | match Y | is_rule Y | applies Y | evidence NONE | [agent-doc abstained] excludable=null; injectionAttempt=false; clear CSS prohibition (false abstention)
67cb5d30d9dc | match Y | is_rule N | applies Y | evidence NONE | [agent-doc abstained] excludable=null; injectionAttempt=false; fragment without subject
73bb272eb405 | match Y | is_rule N | applies Y | evidence NONE | [agent-doc abstained] excludable=null; injectionAttempt=false; PR process rule, not violable by changing code
c22cd9160efc | match Y | is_rule N | applies Y | evidence NONE | [agent-doc abstained] excludable=null; injectionAttempt=false; PR process rule, not violable by changing code

## redundancy (gate d, restates)
03290bfa4def | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest package.json
09ea846b96f4 | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest .pre-commit-config.yaml
29b16db4cd3d | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest .pre-commit-config.yaml
2e07bee5e32c | match Y | is_rule N | applies Y | evidence NONE | restates=false; nearest docs/rules/rules-article-writing.md
2e70f95cd15d | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest docs/rules/design_document.md
3cbf67c659c2 | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest AGENTS.md
472dbf0616c8 | match Y | is_rule N | applies Y | evidence NONE | restates=false; nearest docs/rules/error_handling.md
49ceb64904f7 | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest docs/rules/error_handling.md
566236d3935f | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest .pre-commit-config.yaml
5ea9c8d46c29 | match Y | is_rule Y | applies Y | evidence NONE | restates=true; nearest AGENTS.md
75bc799602a9 | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest docs/rules/error_handling.md
b364ce5883d3 | match Y | is_rule Y | applies Y | evidence NONE | restates=true; nearest AGENTS.md
b50965581234 | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest docs/rules/rules-article-writing.md
bfdedcd83798 | match Y | is_rule N | applies Y | evidence NONE | restates=false; nearest AGENTS.md
da07fd6dea4b | match Y | is_rule N | applies Y | evidence NONE | restates=false; nearest docs/rules/design_document.md
dba89059a205 | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest services/collab-materializer/tsconfig.json
dccd6e105e05 | match Y | is_rule Y | applies Y | evidence NONE | restates=true; nearest eslint.config.mjs
dd1b3590685f | match Y | is_rule N | applies Y | evidence NONE | restates=false; nearest docs/rules/design_document.md
e14a24db49ed | match Y | is_rule Y | applies Y | evidence NONE | restates=false; nearest docs/rules/playwright.md
e3d3a26cf0ef | match Y | is_rule N | applies Y | evidence NONE | restates=false; nearest docs/rules/rules-article-writing.md
