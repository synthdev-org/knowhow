# Blind judgment: juice-shop (gate M5 re-gate v2)

Agent-assessed 2026-12-19; owner may overrule.

- Judge input: /tmp/claude-1000/s/436470015581/scratchpad/p7b/run2/blind-juice-shop.json (39 items, all type "sentence", 0 pattern lines). Runner reported juice-shop `scorable: true, truncated: false`, head 6244c59a47ba4436cb00e9ad9c565bb2056582ec (checkout HEAD verified identical; only untracked tiny files DATA, MODELS, ROUTES, no source).
- Rubric hashes (sha256sum, all match V0 / R0): rubric-v5-addendum.md 32ade42118839f750a77196b6dcbbbc675333cda9860716c6976871d6264ee13; rubric-v4-addendum.md e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850; rubric-knowhow.md ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2; rubric-holdout.md 6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b; rubric-v2-addendum.md 6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef; rubric-v3-addendum.md aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4.
- Not opened: harness maps, universe files, truth table, any earlier judgment, packages/conventions/src.
- Recount base (scratch scripts under /tmp/claude-1000/s/436470015581/scratchpad/judge2work/): git-tracked .ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts = 632; test files (appendix TEST_NAME) = 198; non-test = 434; minus 34 files under test/ (support, helpers, *Spec.ts) and 3 generated (.min.js, .d.ts) = 397 "non-test source files". Classes and imports parsed with the TypeScript compiler API. CI workflow files: 15 tracked under .github/workflows/.
- Case-name definition: the standard tooling definition (lodash / eslint-plugin-unicorn filename-case) under which a single lower-case word is BOTH camel-case and kebab-case. File stem = basename up to the first dot.

## Sentence judgments

blindId | verdict | value label | recount | justification
--- | --- | --- | --- | ---
B01e24c32 | WRONG | - | 17 of 17 (standard reading) / 15 of 17 (hump-required reading) | The two "exceptions" (helpers.ts, index.ts) are single lower-case words, which are valid camel-case under the standard definition; the claim's N needs the narrower reading, so ambiguity is resolved against it (V2).
B04474079 | WRONG | - | 1 of 15 | Only ci.yml runs a test command (pr-compliance.yml only has the word in a JS regex), but there are 15 tracked workflow files, not 14 (rebase.yml and pr-compliance.yml are real workflow files); M off by 1 at <=20.
B0a524b11 | CORRECT | NON-TRIVIAL | 0 of 17 | 17 non-test files under frontend/src/hacking-instructor; none imports zod/joi/yup/ajv/valibot/io-ts/typebox/class-validator (only routes/chat.ts does, repo-wide). Needs import scan; low value.
B1c095497 | CORRECT | DISCOVERABLE | 48 of 198 | 48 of the 50 test/api specs import 'supertest'; 0.24 >= 0.2 gives "Some". AGENTS.md restates "Supertest (API integration)".
B1f3dc21b | CORRECT | NON-TRIVIAL | 0 of 35 | The 35 single-public-method classes in frontend/src/app have no method named execute/handle/run/invoke/call/perform.
B1f4d8393 | CORRECT | NON-TRIVIAL | 126 of 127 | 127 files under frontend/src/app declare a class; only app.guard.ts declares two.
B1fd5f02f | CORRECT | NON-TRIVIAL | 1 of 61 | routes/chat.ts is the only routes file importing a catalogue schema-validation library.
B21d4adb0 | CORRECT | DISCOVERABLE | 1 of 397 | views/themes/themes.ts is the only non-test source file in a 'views' directory; visible in the file tree.
B22521a06 | WRONG | - | reading (a) "all files in packages that call fetch": M ~397 (both packages fetch); reading (b) files that fetch: 2 of 28 | The unit can be parsed with "that call fetch" attaching to "packages" (M = all files of those packages). Under the files-that-call reading, 28 files call fetch/http.get and 2 reference a timeout (validatePreconditions.ts AbortSignal.timeout; hacking-instructor helpers.ts setTimeout). Neither reading gives 1 of 28 without narrowing "reference a timeout"; resolved against the claim.
B22b99fd9 | CORRECT | DISCOVERABLE | 7 of 8 | frontend/src/assets has 10 tracked JS/TS files; minus 2 .min.js (generated, per naming GENERATED) = 8; all but three.js are PascalCase. File names show it.
B2b5698df | CORRECT | DISCOVERABLE | 81 of 130 | 130 class declarations under frontend/src/app, 81 named *Component; the *.component.ts file names show it.
B364152e7 | WRONG | - | 59 of 59 (case-sensitive, lower-case dirs only) / 74 of 229 (case-insensitive) | "Layer-named directories" is a category, not a quoted repo token; frontend/src/app/Services and app/Models are layer-named directories to a reader. Counting them, 155 of 229 edges go between same-rank or inward-to-outward layers (e.g. app components -> Services). Only the case-sensitive reading makes "All" true; resolved against the claim.
B39d4433e | WRONG | - | 10 of 29 | The 11 of 31 is reproduced only by counting 'models' (the repo's own models/ via tsconfig baseUrl) and 'src' (internal frontend path) as third-party modules. Neither is an npm package (not in package.json, not in node_modules). Third-party unit mis-scoped; M off by 2 (6.9 percent > 2 percent).
B41554ef4 | CORRECT | NON-TRIVIAL | 0 of 9 | 9 files under lib/startup; none imports a schema-validation library.
B4685454d | CORRECT | NON-TRIVIAL | 1 of 198 | Only frontend/src/app/coding-challenge-page/helpers/handle-verdict.spec.ts imports 'vitest'. Docs say the frontend uses Vitest but not that tests rely on globals; needs content.
B56f916b2 | CORRECT | DISCOVERABLE | 170 of 198 | 28 test files sit under test/cypress/e2e; none has an integration/contract/laws marker; 198 - 28 = 170. The parenthetical is template text. Shown by the tree.
B5ce12d4e | CORRECT | DISCOVERABLE | 4 of 98 | 98 source files under data/; kebab-case only datacache, datacreator, mongodb, types (single lower-case words); the 92 codefixes use camel_snake names. File names show it.
B6009b685 | WRONG | - | 83 of 87 | All 15 workflow files have 87 `uses:` references and 83 are pinned to a 40-hex SHA (unpinned: coverallsapp@v2, 3x codeql-action@v3). 70 of 74 matches only if rebase.yml (2 refs) and pr-compliance.yml (11 refs) are left out; wrong count.
B61d451a6 | CORRECT | DISCOVERABLE | 0 of 23 | Every models/*.ts imports sequelize (or sequelize/types). AGENTS.md restates "models/ - Sequelize data models".
B641ab77b | WRONG | - | 0 of 8 (excluding .min.js) or 0 of 10 (all tracked) | No reading of "source files in 'assets' directories" gives M = 7; the same unit is 8 in B22b99fd9. M wrong at <=20.
B73ce2340 | CORRECT | DISCOVERABLE | 9 of 9 | All 9 lib/startup files are multi-word camelCase (cleanupFtpFolder ... validatePreconditions); true under any reading. File names show it.
B77c227c9 | CORRECT | NON-TRIVIAL | 35 of 130 | 130 classes under frontend/src/app; 35 have exactly one non-private/non-protected method declaration (same count with or without statics). Needs a parse.
B7871419d | CORRECT | NON-TRIVIAL | 0 of 148 | 148 non-test files under frontend/src/app; none imports a schema-validation library.
B78f6dfb4 | WRONG | - | 7 of 8 (package-root directories = repo root and frontend/) | "Package-root directories" means each package's root directory. The claim's 23 also counts lib/*.ts (and frontend/src/main.ts, test-setup.ts), which are not in a package root; unit mis-scoped.
B7c998bb6 | CORRECT | DISCOVERABLE | 18 of 23 | 18 single-lower-case-word names (address, basketitem ...); the 5 camelCase names are exceptions. Caveat: none has a hyphen, so the reading "most models are kebab-case" is misleading, but it is true under the standard definition. File names show it.
B83485010 | WRONG | - | as B22521a06: M ~397 under the package reading; 2 of 28 under the files-that-call reading | Same unit-attachment and setTimeout ambiguity as B22521a06, which states the same fact in other words (a missed same-fact duplicate).
B85149908 | WRONG | - | 67 of 397 | Unit "non-test source files" is 397 (the system's own count in B21d4adb0/Be1e0c5a6); 67 of them call console.log/warn/error/info/debug. 59 of 357 is a different, unstated scope; M off by 10 percent.
B8f23b8a8 | WRONG | - | 2 of 15 | ci.yml and lint-fixer.yml run lint, but there are 15 workflow files, not 14; M wrong at <=20.
B96908476 | WRONG | - | 0 of 98 | data/ has 98 non-test source files (the same unit is 98 in B5ce12d4e); M = 59 is mis-scoped.
Ba0debdd8 | WRONG | - | 118 of 394 | 397 non-test files minus 3 index files = 394; 118 have a same-stem .spec/.test file in the same directory. N matches, M 353 is off by 10 percent.
Ba262b343 | CORRECT | NON-TRIVIAL | 0 of 23 | No models/*.ts imports a schema-validation library. Literal 'models' is case-sensitive; frontend Models/ is a different repo name.
Ba5074d2d | CORRECT | DISCOVERABLE | 144 of 148 | Exceptions deliveryMethod.model.ts, securityQuestion.model.ts, FilterSetting.ts, EnrichedChallenge.ts. Angular CLI file names show it.
Ba5b0910c | CORRECT | NON-TRIVIAL | 0 of 53 | 53 literal process.env reads across 23 non-test files (server.ts, lib/, routes/, codefixes, Gruntfile.js); none in a file whose stem is config/configuration/settings/env (validateConfig.ts is a validator, not a config file).
Ba97203c4 | CORRECT | NON-TRIVIAL | 129 of 148 | 148 files declare exactly one class or interface; 129 match after lower-casing and dropping separators (e.g. address.service.ts = AddressService). The 19 misses include the *.model.ts interfaces.
Bc2837e0e | CORRECT | DISCOVERABLE | 0 of 61 | Every routes/*.ts imports express or other external modules. AGENTS.md restates "routes/ - Express route handlers".
Be1e0c5a6 | CORRECT | DISCOVERABLE | 23 of 397 | 23 files in models/ (case-sensitive literal). File tree shows it.
Be3edaa6d | WRONG | - | 3 of 15 | codeql-analysis.yml (job level), lock.yml and pr-compliance.yml declare permissions; 15 workflow files. N and M both wrong.
Bf4cfefe9 | CORRECT | DISCOVERABLE | 28 of 198 | 28 specs under test/cypress/e2e. AGENTS.md and the tree show it.
Bfd95984b | WRONG | - | 60 of 61 (standard reading) / 41 of 61 (hump-required) | 19 of the 20 "exceptions" are single lower-case words (address, basket ...), valid camel-case under the standard definition; only 2fa is not. Resolved against the claim.

Totals: 39 scored; CORRECT 24, WRONG 15, UNVERIFIABLE 0 (P = 24/39 = 0.615). Value labels over CORRECT: NON-TRIVIAL 11, DISCOVERABLE 13, VACUOUS 0.

Defect classes seen (general, for the builders; no fix suggested per sentence):
1. Same unit text, different M across sentences (non-test source files 397 vs 357; 'data' 98 vs 59; 'assets' 8 vs 7; CI workflow files 14 vs 13 vs 15 actual). Whole files dropped from some modules (rebase.yml, pr-compliance.yml, ~40 source files) with no scope word in the sentence.
2. Internal tsconfig path aliases (bare 'models', 'src') counted as third-party modules.
3. The camel/kebab classifier gives single lower-case words to kebab only.
4. "Package-root directories" also covers lib/ and src/.
5. "Layer-named directories" is case-sensitive, so the frontend's Services/Models layers are not counted.
6. Resilience unit wording ("files in packages that ...") parses two ways; the two resilience sentences state the same fact.

## Pattern lines: faithfulness and truth

No pattern lines were published for juice-shop: the blind file has 0 items of type pattern, and the runner logged patternsPublished 0. Faithfulness has nothing to score. Truth has nothing to score either, so truth-table-v1.md was not opened.

## V7 rediscovery

Not applicable: juice-shop is not the knowhow repository.
