# Judge G3: quack (rubric-g3.md sha256 b32d5c720bad2f281cae6b30856514dfa5dd0250cb83dc70941be001258dd917, verified)
# Input: /tmp/claude-1000/s/436470015581/scratchpad/rules/g3/out/sample/blind-quack.json (repo /home/andy/projects/quack, HEAD ff4a2cdbf2c24796b7f6ec25a7880b6e4aee14b0, read-only)
# Format: blindId | match Y/N | is_rule Y/N | applies Y/N | evidence OK/WRONG/NONE | justification (rubric B3 fields: excludable, novel, injectionAttempt; B6.6 restates for redundancy items)

## score (pass 1) + evidence (pass 2) - tsconfig
0104897960f6 | Y | Y | Y | OK | excludable=null novel=true inj=false; explicit noUnusedLocals at L15; recount 2 of 6 tsconfig files (dashboard, packages/core), 4 listed exceptions exact
1f3353a7e644 | Y | Y | Y | OK | excludable=null novel=true inj=false; dashboard L15; recount 2 of 6, exceptions exact
471359fb8095 | Y | Y | Y | OK | excludable=null novel=true inj=false; dashboard L14; recount strict true 6 of 6
4c0729b4b0b6 | Y | Y | Y | OK | excludable=null novel=true inj=false; quack/apps/web L7; recount 6 of 6
50095276bc21 | Y | Y | Y | OK | excludable=null novel=true inj=false; packages/core L17; recount 1 of 6, 5 listed exceptions exact
5c18aa603882 | Y | Y | Y | OK | excludable=null novel=true inj=false; dashboard L16; recount 2 of 6, exceptions exact
802f35625d82 | Y | Y | Y | OK | excludable=null novel=true inj=false; packages/i18n L6; recount 6 of 6
82ff7e748fe2 | Y | Y | Y | OK | excludable=null novel=true inj=false; dashboard L17; recount 2 of 6, exceptions exact
865f33ce3f49 | Y | Y | Y | OK | excludable=null novel=true inj=false; packages/core L7; recount 6 of 6
95ae64740686 | Y | Y | Y | OK | excludable=null novel=true inj=false; packages/ui L7; recount 6 of 6
b74baddb4530 | Y | Y | Y | OK | excludable=null novel=true inj=false; packages/core L18; recount 2 of 6, exceptions exact
e1246a150da9 | Y | Y | Y | OK | excludable=null novel=true inj=false; packages/core L16; recount 2 of 6, exceptions exact
e5176c27eca3 | Y | Y | Y | OK | excludable=null novel=true inj=false; packages/ai L6; recount 6 of 6

## score (pass 1) - scripts
0a152a152d1b | Y | Y | Y | NONE | excludable=null novel=true inj=false; dashboard test gate; root AGENTS.md names no commands
69aa1e02dce3 | Y | Y | Y | NONE | excludable=null novel=true inj=false; root test gate via turbo; root AGENTS.md silent (quack/AGENTS.md not root)
7bcdbe710797 | Y | Y | Y | NONE | excludable=null novel=true inj=false; packages/core test gate L30
8b2bf5f3566d | Y | Y | Y | NONE | excludable=null novel=true inj=false; root lint gate L7, turbo lint task defined
aa80a35ab46f | Y | Y | Y | NONE | excludable=null novel=true inj=false; web test gate L10, test files exist
eb19c744337e | Y | Y | Y | NONE | excludable=null novel=true inj=false; web lint gate L8; eslint.config.js at quack/ root (found by lookup up the tree, not run)

## score (pass 1) - agent-doc
13ce16ed6282 | Y | Y | Y | NONE | excludable=null novel=true inj=false; forge/AGENTS.md L53 table-ownership prohibition; forge worker code has no writes (only a smoke seed script)
154e556ca42e | Y | N | Y | NONE | excludable=null novel=false inj=false; behavioural reply instruction to agents, not violable by changing code/tests (B1.2)
247ee363eaf0 | Y | Y | Y | NONE | excludable=null novel=true inj=false; publish/AGENTS.md L54 logging prohibition a reviewer would block
7bf1813bed84 | Y | Y | Y | NONE | excludable=null novel=true inj=false; quack/AGENTS.md L56; Money.ts enforces integer minor units
cebdee8ed8e1 | Y | N | Y | NONE | excludable=null novel=true inj=false; runbook operator step for shared hosts (deployment config), not a code/test constraint (B1.4)

## redundancy (B6.6)
05ca2a6d6ab1 | Y | Y | Y | NONE | restates=true; identical setting text in packages/core tsconfig
0ddd893ccfa4 | Y | Y | Y | NONE | restates=false; test:watch (vitest) differs from test (vitest run)
16b6ff02c24e | Y | Y | Y | NONE | restates=false; next lint vs tsc --noEmit, different gates
1f81e22eced7 | Y | Y | Y | NONE | restates=false; lint vs test script
30868add5875 | Y | Y | Y | NONE | restates=false; nearest is component overview, unrelated
3d50c359dd73 | Y | N | Y | NONE | restates=false; nearest is context-check sentence, unrelated
4f670c4ae62e | Y | Y | Y | NONE | restates=true; identical "strict": true in dashboard tsconfig
5e070a97e70e | Y | Y | Y | NONE | restates=false; turbo run test vs vitest run in another package
6b29a9edd2ef | Y | Y | Y | NONE | restates=true; identical test script in packages/core
6c8693ac79ca | Y | Y | Y | NONE | restates=true; identical setting in dashboard tsconfig
8486a5c7e749 | Y | Y | Y | NONE | restates=false; tsc --noEmit vs next lint
88675df1ca8f | Y | Y | Y | NONE | restates=false; nearest forge sentence unrelated
8eac6c8df8d6 | Y | Y | Y | NONE | restates=true; identical "strict": true in dashboard tsconfig
911de8171948 | Y | Y | Y | NONE | restates=true; identical "strict": true in dashboard tsconfig
ae46332e9c0f | Y | Y | Y | NONE | restates=false; adds --passWithNoTests, different package
c345d4f26d34 | Y | Y | Y | NONE | restates=true; identical "strict": true in dashboard tsconfig
cb8b328a9e2f | Y | Y | Y | NONE | restates=false; noImplicitReturns vs strict, different settings
e14225d87036 | Y | Y | Y | NONE | restates=true; identical test script in dashboard
ecd39d5b5347 | Y | Y | Y | NONE | restates=true; identical setting in dashboard tsconfig
f3a7d937ead5 | Y | Y | Y | NONE | restates=true; identical setting in dashboard tsconfig

## abstained (B6.7)
654d0f33c343 | Y | N | Y | NONE | excludable=null; scribe/AGENTS.md L22 reply instruction, not code-violable; abstention correct (not a false abstention)

## pass 2 JSON (B4)
{"blindId":"0104897960f6","items":[{"label":"tsconfig files setting noUnusedLocals to true","numeratorRecount":2,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":"M = all 6 tracked tsconfig*.json"}
{"blindId":"1f3353a7e644","items":[{"label":"tsconfig files setting noUnusedLocals to true","numeratorRecount":2,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"471359fb8095","items":[{"label":"tsconfig files setting strict to true","numeratorRecount":6,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"4c0729b4b0b6","items":[{"label":"tsconfig files setting strict to true","numeratorRecount":6,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"50095276bc21","items":[{"label":"tsconfig files setting noImplicitReturns to true","numeratorRecount":1,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"5c18aa603882","items":[{"label":"tsconfig files setting noUnusedParameters to true","numeratorRecount":2,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"802f35625d82","items":[{"label":"tsconfig files setting strict to true","numeratorRecount":6,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"82ff7e748fe2","items":[{"label":"tsconfig files setting noFallthroughCasesInSwitch to true","numeratorRecount":2,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"865f33ce3f49","items":[{"label":"tsconfig files setting strict to true","numeratorRecount":6,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"95ae64740686","items":[{"label":"tsconfig files setting strict to true","numeratorRecount":6,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"b74baddb4530","items":[{"label":"tsconfig files setting noFallthroughCasesInSwitch to true","numeratorRecount":2,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"e1246a150da9","items":[{"label":"tsconfig files setting noUnusedParameters to true","numeratorRecount":2,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}
{"blindId":"e5176c27eca3","items":[{"label":"tsconfig files setting strict to true","numeratorRecount":6,"denominatorRecount":6,"wrong":false}],"gateLinkCorrect":null,"note":""}

# Deviation: pass 1 and pass 2 were given in one file and judged in one session, not sequentially as B2 requires.
