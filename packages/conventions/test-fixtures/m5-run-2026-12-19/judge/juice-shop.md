# Blind judgments: juice-shop (gate M5, rubric v4)

Agent-assessed 2026-12-19; owner may overrule.

Judge: separate subagent (Opus 5.5 tier), never read packages/conventions/src, tools/conventions-catalog-eval.*, harness-map-*, universe-*, p7/truth/ or truth-table*.md before every judgment below was written.
Repo: /home/andy/projects/juice-shop at HEAD 6244c59a47ba4436cb00e9ad9c565bb2056582ec, git-tracked files only (untracked DATA/, MODELS/, ROUTES/ ignored).
Input: p7/run/blind-juice-shop.json (40 entries, all type "sentence", 0 pattern lines).

## Rubric hashes (sha256sum output, all match V0 / decision log)

- e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850  rubric-v4-addendum.md
- ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2  rubric-knowhow.md
- 6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b  rubric-holdout.md
- 6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef  rubric-v2-addendum.md
- aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4  rubric-v3-addendum.md

## Recount basis

- Non-test source (V9 default): tracked .ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts/.py/.go/.php/.java/.kt files, minus test-named files (appendix TEST_NAME, 198 files), minus everything under test/ (37), minus the appendix GENERATED pattern (frontend/src/vitest.d.ts, dat.gui.min.js, stats.min.js) = 397 files. This reproduces the claims' own M = 397 for 'models'/'views'.
- Recount scripts (TypeScript AST via knowhow's installed `typescript`, plus grep/python): /tmp/claude-1000/s/436470015581/scratchpad/p7/judge/js/ (recount.cjs, q1-q7, q3.py).
- Systematic finding: several sentences use M = 357 (or derived 353, 59, 7) for the same unit text that other sentences render with M = 397 / 98 / 8. I reproduce 357 exactly only by dropping the 39 files TypeScript cannot parse (all data/static/codefixes/*.ts snippets) plus frontend/src/assets/private/three.js (853 KB). The appendix defines no such exclusion, so those sentences are scored on the literal unit (WRONG, unit mis-scoped).
- Systematic finding: CI sentences use M = 14 / 13 and Actions references M = 74; the tree has 15 .github/workflows/*.yml files and 87 `uses:` references. 74 = 87 minus the 13 references in pr-compliance.yml and rebase.yml, so the module drops files the appendix does not exclude.
- Case-name ambiguity: the naming sentences classify a single lower-case word stem ("address.ts", "backup.model.ts") as neither camel nor kebab. A single lower-case word is a valid camelCase and kebab-case name under common tooling (for example a filename-case lint rule). Under V2's against-the-claim rule, sentences that are true only under the exclusive classification are scored WRONG; both recounts are given.

## Judgments (blindId | verdict | value label | N M recount | justification)

B0b7dade7 | WRONG | - | 67 of 397 (59 of 357 only if 40 unparseable/oversized files are dropped) | Literal unit "non-test source files" = 397, 67 call console.*; the stated M=357 silently excludes 39 codefix snippets and three.js. Unit mis-scoped.
B103986ca | WRONG | - | 61 of 61 | Every edge is routes -> models (inward), so "All" holds, but there are 61 file-to-file edges, not 59: routes/vulnCodeFixes.ts and routes/vulnCodeSnippet.ts import 'models/challenge' through tsconfig baseUrl "./". 2 of 61 = 3.3%, beyond the 2% tolerance.
B16757fb5 | CORRECT | DISCOVERABLE | 9 of 9 | lib/startup has 9 files, all camelCase (cleanupFtpFolder ... validatePreconditions). Same under either case reading. File names only.
B1f32092a | CORRECT | DISCOVERABLE | 18 of 23 | models/ has 23 files; 5 camelCase (challengeDependency, imageCaptcha, privacyRequests, securityAnswer, securityQuestion), 18 all-lower. File names only.
B30f8d183 | CORRECT | NON-TRIVIAL | 35 of 130 | AST: 130 class declarations under frontend/src/app (the only application-layer dir); 35 have exactly one non-private/non-protected method (constructor excluded; same with accessors or static excluded).
B461f96b4 | CORRECT | NON-TRIVIAL | 0 of 35 | The 35 single methods are getX/save/intercept/canActivate/ngOnInit/transform etc.; none is execute/handle/run/invoke/call/perform. Needs content; low value but not true of every repo.
B55466d0a | WRONG | - | 94 of 148 exclusive (hyphen required); 144 of 148 if single-word lower stems count as kebab | 50 files such as about.component.ts and backup.model.ts have a one-word lower stem, a valid kebab-case name; the claim lists backup.model.ts as a non-kebab exception. Ambiguous property; against the claim.
B58d3df17 | WRONG | - | 6 of 8 (repo root + frontend root, .mts excluded per TS_JS); 7 of 10 with frontend/src | 13 of 23 reproduces only if lib/ (13 files) is treated as a package root. lib/ is not a package root; under the natural reading the count and the quantifier (Most, not Some) differ.
B59246caf | CORRECT | NON-TRIVIAL | 0 of 9 | No lib/startup file imports zod/joi/yup/ajv/valibot/io-ts/typebox/class-validator.
B700c54b7 | WRONG | - | 83 of 87 | 15 workflow files hold 87 `uses:` refs; 4 unpinned (coverallsapp/github-action@v2, 3x github/codeql-action/*@v3). Stated M=74 omits pr-compliance.yml (11) and rebase.yml (2). Count off by 15%.
B71b6b905 | CORRECT | NON-TRIVIAL | 0 of 23 | No models/*.ts imports a schema-validation library.
B77260621 | WRONG | - | 118 of 394 | 397 non-test source minus 3 index files = 394; 118 have a sibling .spec/.test file. Stated M=353 excludes the 39 unparseable codefix snippets and three.js; unit mis-scoped (N agrees).
B78c2deaa | WRONG | - | 41 of 61 exclusive; 61 of 61 if one-word lower names count as camelCase | The 20 "exceptions" (2fa.ts, address.ts, angular.ts, basket.ts ...) are one-word lower names, valid camelCase. Ambiguous property; against the claim.
B80795761 | WRONG | - | 1 of 15 (semantic; regex also hits a JS regex literal in pr-compliance.yml, giving 2) | There are 15 .github/workflows/*.yml files, not 14 (16 counting .gitlab-ci.yml). M wrong.
B8c7fda78 | CORRECT | NON-TRIVIAL | 1 of 28 | 28 non-test files call fetch( or http(s).get/request( (24 Angular services, helpers.ts, validatePreconditions.ts, webhook.ts, profileImageUrlUpload.ts). Only validatePreconditions.ts passes AbortSignal.timeout(5000). helpers.ts only has a setTimeout sleep, which does not bound a network call (noted, not counted).
B90dd7b9b | CORRECT | NON-TRIVIAL | 13 of 148 | 13 frontend/src/app files have only relative imports (6 Models/*.model.ts, chat.model.ts, coding-challenge.types.ts, format-selected-lines.ts, roles.ts, FilterSetting.ts, challenge-filtering.ts, EnrichedChallenge.ts).
B958d3392 | CORRECT | NON-TRIVIAL | 0 of 53 | 53 literal process.env.X reads in the 397 files (server.ts 6, Gruntfile.js 4, codefixes 22, lib/routes rest); no file stem is config/configuration/settings/env (validateConfig.ts is not one).
B98626d6d | WRONG | - | 170 of 198 | The count is right (28 e2e-marked, none integration/contract/laws), but this sentence form is not an appendix template and adds "(so they are unit tests by default)". The 50 test/api/*.test.ts files are API integration tests (AGENTS.md: "test/api/ - API integration tests (Supertest)"). Property stronger than measured.
B9c21450c | CORRECT | NON-TRIVIAL | 129 of 148 | 148 TS/JS non-test files declare exactly one class or interface; 129 have a full file name (separators and case stripped) equal to the name (about.component.ts / AboutComponent). Misses include Models/backup.model.ts / Backup and routes/payment.ts / displayCard.
B9c3d9069 | CORRECT | DISCOVERABLE | 4 of 98 | data/ has 98 non-test source files (92 codefixes with underscores/camel, 6 others); all-lower: datacache, datacreator, mongodb, types.
Bb13042b4 | WRONG | - | 10 of 29 (non-test source, bare 'models/' and 'src/' baseUrl aliases treated as local) | 12 of 34 reproduces only when test files are included. V9 reads "source files" as non-test unless the unit says otherwise. Wrong count under the rubric's reading.
Bb1be57ec | WRONG | - | 3 of 15 | permissions: in codeql-analysis.yml, lock.yml and pr-compliance.yml; 15 workflow files. Stated 2 of 13 drops pr-compliance.yml and one more file.
Bb4016600 | CORRECT | DISCOVERABLE | 48 of 198 | 48 test files import 'supertest'. AGENTS.md states "Supertest (API integration)".
Bb5cac4bc | CORRECT | DISCOVERABLE | 0 of 23 | Every models/*.ts imports sequelize (or another third-party module). AGENTS.md: "models/ - Sequelize data models".
Bb834f5bf | WRONG | - | 0 of 98 | data/ has 98 non-test source files (the naming sentence B9c3d9069 itself uses 98). Stated M=59 drops the 39 unparseable codefix snippets. N right, M wrong.
Bb84a8006 | CORRECT | DISCOVERABLE | 23 of 397 | models/ holds 23 of the 397 non-test source files. File tree.
Bc3c08b11 | CORRECT | DISCOVERABLE | 1 of 397 | views/themes/themes.ts is the only one. File tree.
Bca18ce43 | CORRECT | NON-TRIVIAL | 1 of 28 | The same 28 network files. No file imports a listed DB library and calls .query( (routes use models.sequelize via ../models/index, not the 'sequelize' import), so M stays 28. Timeout as in B8c7fda78.
Bcde23d46 | WRONG | - | 15 of 17 exclusive; 17 of 17 if one-word lower names count as camelCase | The two "exceptions" are helpers.ts and index.ts, both valid camelCase. Ambiguous property; against the claim ("Most" vs "All").
Bd4b1438d | CORRECT | NON-TRIVIAL | 0 of 148 | No frontend/src/app file imports a schema-validation library.
Bdc451acc | CORRECT | NON-TRIVIAL | 126 of 127 | 127 app-dir files declare a class; only frontend/src/app/app.guard.ts declares two.
Bddea34a3 | CORRECT | NON-TRIVIAL | 0 of 17 | No hacking-instructor file imports a schema-validation library.
Bde0d2182 | CORRECT | DISCOVERABLE | 28 of 198 | test/cypress/e2e/*.spec.ts = 28. Directory name; AGENTS.md documents Cypress E2E.
Bde4a6ceb | WRONG | - | 0 of 8 | frontend/src/assets has 8 non-generated source files (the naming sentence Beef104c8 uses 8). Stated M=7 drops three.js. N right, M wrong.
Be033d04b | CORRECT | NON-TRIVIAL | 0 of 61 | All 61 routes/*.ts import at least one third-party or built-in module (express, config, node:path ...).
Bed01f3b5 | CORRECT | NON-TRIVIAL | 1 of 61 | Only routes/chat.ts imports a schema-validation library.
Beea35b14 | CORRECT | DISCOVERABLE | 81 of 130 | 81 of 130 classes under frontend/src/app end in Component. Implied by the *.component.ts file names.
Beef104c8 | CORRECT | DISCOVERABLE | 7 of 8 | CopyShader, EffectComposer, MaskPass, OrbitControls, RenderPass, ShaderPass, ContractABIs are PascalCase; three.js is not. File names.
Bf06fee73 | WRONG | - | 2 of 15 | ci.yml (npm run lint) and lint-fixer.yml (npm run lint:fix) match; there are 15 workflow files, not 14. M wrong.
Bfdfa82c1 | CORRECT | NON-TRIVIAL | 1 of 198 | Only coding-challenge-page/helpers/handle-verdict.spec.ts imports vitest (the other frontend specs use globals). Counter to the docs' "tests use Vitest", so it is not a restatement.

## Rediscovery table (V7)

Not applicable: rule rediscovery is scored on knowhow only.

## Pattern lines

blind-juice-shop.json contains 0 pattern lines, so faithfulness and truth are not applicable for juice-shop (0 published labels). The truth table was not opened because there is nothing to score against it.

## Counts

- Sentences: 40 scored. CORRECT 25, WRONG 15, UNVERIFIABLE 0. P = 25/40 = 62.5%.
- Value labels (CORRECT only): NON-TRIVIAL 15, DISCOVERABLE 10, VACUOUS 0.
- WRONG by cause: unparseable/oversized files silently dropped from M (B0b7dade7, B77260621, Bb834f5bf, Bde4a6ceb) 4; CI workflow files dropped from M (B700c54b7, B80795761, Bb1be57ec, Bf06fee73) 4; case-name ambiguity against the claim (B55466d0a, B78c2deaa, Bcde23d46) 3; tsconfig baseUrl import edges missed (B103986ca) 1; test files counted as "source files" (Bb13042b4) 1; "package-root" includes lib/ (B58d3df17) 1; non-template gloss "(so they are unit tests by default)" (B98626d6d) 1.
- Patterns: faithfulness n/a (0 lines); truth n/a (0 published labels).
