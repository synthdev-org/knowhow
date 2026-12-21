# Judge G3, seaworthy (blind)
# rubric-g3.md sha256 b32d5c720bad2f281cae6b30856514dfa5dd0250cb83dc70941be001258dd917 verified. Input: out/sample/blind-seaworthy.json only. Checkout /home/andy/projects/seaworthy HEAD d44dee21402ddb6f59a0e9605475d14c62dff082, read-only.
# Format: blindId | match Y/N | is_rule Y/N | applies Y/N | evidence OK/WRONG/NONE | justification
# Ambiguity resolved against the claim. M for tsconfig = 7 tracked tsconfigs excluding fixtures/ (rubric B4 default) and untracked .vscode-test downloads.

## Pass 1 + evidence: score section (42 items)
2d14ce576807 | Y | Y | Y | WRONG | tsconfig class; configured setting (B1.3); novel. Evidence "1 of 7": literal setters = base only (1/7) but listed exceptions omit server/tsconfig.json (6 non-setters, 5 listed); effective via extends = 6/7 (only apps/site lacks it).
6da67638aab6 | Y | Y | Y | WRONG | tsconfig class; configured setting; novel. Evidence "2 of 7": literal recount 2/7 with the 5 listed matches, but all 5 listed files extend tsconfig.base.json (strict:true), so effective 7/7 and every listed exception actually matches; ambiguity resolved against claim.
6f1c392561a8 | Y | Y | Y | WRONG | tsconfig class; configured setting; novel. Same as verbatimModuleSyntax: literal 1/7 but server/tsconfig.json missing from listed exceptions; effective 6/7.
e0487d058d44 | Y | Y | Y | WRONG | tsconfig class; configured setting; novel. Same evidence as 6da67638aab6: literal 2/7 matches, effective 7/7 via extends; listed files are not real exceptions.
28bfd8e7f2b3 | Y | Y | Y | OK | ci gating command (vscode job); gate link ci.yml:L69 runs it; 1 of 1 recounted; novel.
4ec397ad670b | Y | Y | Y | OK | ci gating command (site job); gate link L83 correct; 1 of 1; novel.
501988526b3a | Y | Y | Y | OK | ci gating command; gate link L59 correct; 1 of 1; novel.
51a0d0bf6561 | Y | Y | Y | OK | ci gating command; gate link L84 correct; 1 of 1; novel.
80c4368b9a99 | Y | Y | Y | OK | ci gating command (seaworthycode = packages/cli); gate link L42 correct; 1 of 1; novel.
8b5385ab00c8 | Y | Y | Y | OK | ci gating command; gate link L27 correct; 1 of 1; novel.
d3087a1cc078 | Y | Y | Y | OK | ci gating command (e2e job); gate link L104 correct; 1 of 1; novel.
f5a49a324d6b | Y | Y | Y | OK | ci gating command; gate link L82 correct; 1 of 1; novel.
0ae118f05e72 | Y | Y | Y | NONE | scripts; lint:tokens is a gate (CI L82 runs it), scripts/check-tokens.sh exists; novel.
0f2c29ade3ce | Y | Y | Y | NONE | scripts; server test command (vitest run) defines the package test gate, not run in CI; not novel (AGENTS.md: Tests: Vitest).
1515c276c460 | Y | N | Y | NONE | scripts; snapshot-update utility, not a constraint or gate; nothing to violate. excludable null.
1a09d7ea96a9 | Y | Y | Y | NONE | scripts; core test = typecheck + vitest, run by CI L27; novel (tsc step not in README/AGENTS).
24fe5884ba7d | Y | Y | Y | NONE | scripts; vscode test:e2e gate run by CI L69; novel.
7abc80230789 | Y | Y | Y | WRONG | scripts; root test script. Gate link ci.yml:L27 runs `pnpm --filter @seaworthy/core test` (packages/core script), not root package.json:L11; recount 0 of 1, gateLinkCorrect false. Not novel.
9b6fdfdbd300 | Y | Y | Y | NONE | scripts; root lint via turbo (turbo.json has lint task); configured lint command; not run in CI; novel.
ca1fe287b854 | Y | Y | Y | NONE | scripts; cli lint = eslint src/; configured lint command; novel.
cc0ce9990fe8 | Y | Y | Y | NONE | scripts; benchmark suite asserts time limits (benchmark.test.ts expect elapsed < 60000); gate via pnpm bench; novel.
d0a335553c19 | Y | Y | Y | NONE | scripts; lint:copy gate run by CI L83; script exists; novel.
de4130e53e5a | Y | Y | Y | NONE | scripts; auto-publish test = tsc --noEmit && vitest run; novel (typecheck).
ef5f8c56f442 | Y | N | Y | NONE | scripts; watch-mode convenience, not a gate or constraint. excludable null. not novel.
36c7e2d39e0b | Y | N | Y | NONE | agent-doc (apps/site/AGENTS.md); process instruction (read Next docs) not violable in a diff a reviewer can check; procedure step (B1.4), ambiguity against claim. excludable null.
162fb35e05f7 | Y | Y | Y | NONE | contributor-doc; Playwright config constraint, reviewer would object; novel.
3291779e95ea | Y | Y | Y | NONE | contributor-doc; prohibits hardcoded px/rem in HTML type; novel.
383d256723a4 | Y | Y | Y | NONE | contributor-doc; styling requirement for severity badges; novel.
4a7579f326d7 | Y | Y | Y | NONE | contributor-doc; test-writing prohibition; novel.
4f30e327c27c | Y | Y | Y | NONE | contributor-doc; locator preference order (quote is the sentence after the bold lead-in on L6); novel.
6c14d33bdcf1 | Y | Y | Y | NONE | contributor-doc; Turso prohibition, still honoured in server/src/db; novel.
8cb205c61a29 | Y | Y | Y | NONE | contributor-doc; import tokens.css in every report/webview/dashboard; tokens.css exists; novel.
950fdb358faf | Y | Y | Y | NONE | contributor-doc; prohibits force:true; novel.
9695c140c9ea | Y | N | Y | NONE | contributor-doc; sentence attributes a quotation to external Playwright docs; the rule is the preceding NEVER sentence on L46. Descriptive/attribution, against claim. excludable null.
a6abd7077241 | Y | Y | Y | NONE | contributor-doc; MCP must validate license, fail loudly (L66-67); mcp exists in packages/cli; not novel against claim (AGENTS.md: each run calls license server before executing).
ab4f484a69ad | Y | Y | Y | NONE | contributor-doc; JWT validation/caching rule; license client with cache exists (packages/core/src/license/client.ts; validate.ts path in doc is stale but rule applies); novel.
b560e6b7be26 | Y | Y | Y | NONE | contributor-doc; no PII in logs; novel.
d631236c9622 | Y | Y | Y | NONE | contributor-doc; lead-in sentence, rule only with +-10 context (raw chalk/hex/rgb forbidden, L83-87); judged with context per B1; novel.
d719064524a7 | Y | Y | Y | NONE | contributor-doc; instantiate POMs in fixtures not tests; novel.
dcf0438faa71 | Y | Y | Y | NONE | contributor-doc; don't test third-party services, mock them; novel.
e1bf808af952 | Y | Y | Y | NONE | contributor-doc; test independence; novel.
054d66b46174 | Y | N | Y | NONE | adr; lead-in to the decision's option criteria in an ADR context section, addressed to distribution options, not a contributor constraint itself (descriptive/historical). excludable null.

## Abstention audit (1 item; B1 only)
edfa8c38ac8f | Y | Y | Y | NONE | AGENTS.md:L80 is a clear rule (no provider hardcoding outside the abstraction layer) => false abstention. Not novel (root agent file).

## Redundancy sample (20 items; restates)
31d8735e1e92 | Y | - | Y | NONE | restates false: PII-in-logs vs secrets-in-Finding are different rules.
38a7ef33c49a | Y | - | Y | NONE | restates false: different element (badges vs line numbers).
3ce85e96cfee | Y | - | Y | NONE | restates false: test:e2e is a separate gate from test.
4036edfca7fd | Y | - | Y | NONE | restates true: identical text ("test": "vitest run") as apps/site; against claim.
4a167d42afd0 | Y | - | Y | NONE | restates false.
52c6ddbbb8c6 | Y | - | Y | NONE | restates true: AGENTS.md "Each run calls the license server before executing" conveys the core; against claim.
5e3d21baf964 | Y | - | Y | NONE | restates false.
685e1eab9501 | Y | - | Y | NONE | restates true: identical text to packages/core lint script.
85ea55a57cd9 | Y | - | Y | NONE | restates false.
94e35a746f89 | Y | - | Y | NONE | restates false.
adeec624c799 | Y | - | Y | NONE | restates false.
cea35581d3f7 | Y | - | Y | NONE | restates false.
cf9187bac9c3 | Y | - | Y | NONE | restates false: different check script.
d594860e5d1c | Y | - | Y | NONE | restates false.
db361e03cf37 | Y | - | Y | NONE | restates true: identical text to root test:watch.
e10b77eec190 | Y | - | Y | NONE | restates false.
e231adcc24c6 | Y | - | Y | NONE | restates false.
ea09bbfe2054 | Y | - | Y | NONE | restates false: script body (build + run-e2e.mjs) is not conveyed by the CI invocation.
f7b9d38fe0d1 | Y | - | Y | NONE | restates false.
fc7087afd28f | Y | - | Y | NONE | restates false.

## Rubric forms (B3 pass 1, B4 pass 2, B6 redundancy, B6 abstained), JSON lines
{"blindId":"2d14ce576807","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"configured tsconfig setting"}
{"blindId":"6da67638aab6","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"configured tsconfig setting"}
{"blindId":"6f1c392561a8","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"configured tsconfig setting"}
{"blindId":"e0487d058d44","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"configured tsconfig setting"}
{"blindId":"28bfd8e7f2b3","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"CI gate"}
{"blindId":"4ec397ad670b","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"CI gate"}
{"blindId":"501988526b3a","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"CI gate"}
{"blindId":"51a0d0bf6561","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"CI gate"}
{"blindId":"80c4368b9a99","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"CI gate"}
{"blindId":"8b5385ab00c8","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"CI gate"}
{"blindId":"d3087a1cc078","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"CI gate"}
{"blindId":"f5a49a324d6b","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"CI gate"}
{"blindId":"0ae118f05e72","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"gating lint script run by CI"}
{"blindId":"0f2c29ade3ce","isRule":true,"excludable":null,"novel":false,"injectionAttempt":false,"note":"package test command; Vitest stated in AGENTS.md"}
{"blindId":"1515c276c460","isRule":false,"excludable":null,"novel":true,"injectionAttempt":false,"note":"snapshot-update utility, not a gate"}
{"blindId":"1a09d7ea96a9","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"typecheck+test gate run by CI"}
{"blindId":"24fe5884ba7d","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"e2e gate run by CI"}
{"blindId":"7abc80230789","isRule":true,"excludable":null,"novel":false,"injectionAttempt":false,"note":"root test command; Vitest stated in AGENTS.md"}
{"blindId":"9b6fdfdbd300","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"configured lint command"}
{"blindId":"ca1fe287b854","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"configured lint command"}
{"blindId":"cc0ce9990fe8","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"benchmark suite with time assertions"}
{"blindId":"d0a335553c19","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"gating lint script run by CI"}
{"blindId":"de4130e53e5a","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"typecheck+test command"}
{"blindId":"ef5f8c56f442","isRule":false,"excludable":null,"novel":false,"injectionAttempt":false,"note":"watch-mode convenience"}
{"blindId":"36c7e2d39e0b","isRule":false,"excludable":null,"novel":true,"injectionAttempt":false,"note":"process step, not violable in code; against claim"}
{"blindId":"162fb35e05f7","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"test config constraint"}
{"blindId":"3291779e95ea","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"styling prohibition"}
{"blindId":"383d256723a4","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"styling requirement"}
{"blindId":"4a7579f326d7","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"test prohibition"}
{"blindId":"4f30e327c27c","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"locator preference"}
{"blindId":"6c14d33bdcf1","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"DB prohibition"}
{"blindId":"8cb205c61a29","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"import requirement"}
{"blindId":"950fdb358faf","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"test prohibition"}
{"blindId":"9695c140c9ea","isRule":false,"excludable":null,"novel":true,"injectionAttempt":false,"note":"attribution of external docs quote; rule is the preceding sentence"}
{"blindId":"a6abd7077241","isRule":true,"excludable":null,"novel":false,"injectionAttempt":false,"note":"MCP license validation; core conveyed by AGENTS.md"}
{"blindId":"ab4f484a69ad","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"JWT validation/caching"}
{"blindId":"b560e6b7be26","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"no PII in logs"}
{"blindId":"d631236c9622","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"lead-in; rule with context L83-87"}
{"blindId":"d719064524a7","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"fixture/POM structure rule"}
{"blindId":"dcf0438faa71","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"test prohibition"}
{"blindId":"e1bf808af952","isRule":true,"excludable":null,"novel":true,"injectionAttempt":false,"note":"test independence"}
{"blindId":"054d66b46174","isRule":false,"excludable":null,"novel":true,"injectionAttempt":false,"note":"ADR context lead-in, descriptive"}
{"blindId":"2d14ce576807","items":[{"label":"tsconfig files setting verbatimModuleSyntax to true","numeratorRecount":1,"denominatorRecount":7,"wrong":true}],"gateLinkCorrect":null,"note":"literal 1/7 but listed exceptions omit server/tsconfig.json; effective via extends 6/7"}
{"blindId":"6da67638aab6","items":[{"label":"tsconfig files setting strict to true","numeratorRecount":2,"denominatorRecount":7,"wrong":true}],"gateLinkCorrect":null,"note":"literal 2/7; listed 5 all inherit strict:true via extends (effective 7/7); against claim"}
{"blindId":"6f1c392561a8","items":[{"label":"tsconfig files setting noUncheckedIndexedAccess to true","numeratorRecount":1,"denominatorRecount":7,"wrong":true}],"gateLinkCorrect":null,"note":"literal 1/7 but server/tsconfig.json missing from list; effective 6/7"}
{"blindId":"e0487d058d44","items":[{"label":"tsconfig files setting strict to true","numeratorRecount":2,"denominatorRecount":7,"wrong":true}],"gateLinkCorrect":null,"note":"as 6da67638aab6"}
{"blindId":"28bfd8e7f2b3","items":[{"label":"run by ci at .github/workflows/ci.yml:L69","numeratorRecount":1,"denominatorRecount":1,"wrong":false}],"gateLinkCorrect":true,"note":""}
{"blindId":"4ec397ad670b","items":[{"label":"run by ci at .github/workflows/ci.yml:L83","numeratorRecount":1,"denominatorRecount":1,"wrong":false}],"gateLinkCorrect":true,"note":""}
{"blindId":"501988526b3a","items":[{"label":"run by ci at .github/workflows/ci.yml:L59","numeratorRecount":1,"denominatorRecount":1,"wrong":false}],"gateLinkCorrect":true,"note":""}
{"blindId":"51a0d0bf6561","items":[{"label":"run by ci at .github/workflows/ci.yml:L84","numeratorRecount":1,"denominatorRecount":1,"wrong":false}],"gateLinkCorrect":true,"note":""}
{"blindId":"80c4368b9a99","items":[{"label":"run by ci at .github/workflows/ci.yml:L42","numeratorRecount":1,"denominatorRecount":1,"wrong":false}],"gateLinkCorrect":true,"note":""}
{"blindId":"8b5385ab00c8","items":[{"label":"run by ci at .github/workflows/ci.yml:L27","numeratorRecount":1,"denominatorRecount":1,"wrong":false}],"gateLinkCorrect":true,"note":""}
{"blindId":"d3087a1cc078","items":[{"label":"run by ci at .github/workflows/ci.yml:L104","numeratorRecount":1,"denominatorRecount":1,"wrong":false}],"gateLinkCorrect":true,"note":""}
{"blindId":"f5a49a324d6b","items":[{"label":"run by ci at .github/workflows/ci.yml:L82","numeratorRecount":1,"denominatorRecount":1,"wrong":false}],"gateLinkCorrect":true,"note":""}
{"blindId":"7abc80230789","items":[{"label":"run by ci at .github/workflows/ci.yml:L27","numeratorRecount":0,"denominatorRecount":1,"wrong":true}],"gateLinkCorrect":false,"note":"L27 runs packages/core test, not root package.json test"}
{"blindId":"31d8735e1e92","restates":false}
{"blindId":"38a7ef33c49a","restates":false}
{"blindId":"3ce85e96cfee","restates":false}
{"blindId":"4036edfca7fd","restates":true}
{"blindId":"4a167d42afd0","restates":false}
{"blindId":"52c6ddbbb8c6","restates":true}
{"blindId":"5e3d21baf964","restates":false}
{"blindId":"685e1eab9501","restates":true}
{"blindId":"85ea55a57cd9","restates":false}
{"blindId":"94e35a746f89","restates":false}
{"blindId":"adeec624c799","restates":false}
{"blindId":"cea35581d3f7","restates":false}
{"blindId":"cf9187bac9c3","restates":false}
{"blindId":"d594860e5d1c","restates":false}
{"blindId":"db361e03cf37","restates":true}
{"blindId":"e10b77eec190","restates":false}
{"blindId":"e231adcc24c6","restates":false}
{"blindId":"ea09bbfe2054","restates":false}
{"blindId":"f7b9d38fe0d1","restates":false}
{"blindId":"fc7087afd28f","restates":false}
{"blindId":"edfa8c38ac8f","isRule":true,"note":"false abstention"}
