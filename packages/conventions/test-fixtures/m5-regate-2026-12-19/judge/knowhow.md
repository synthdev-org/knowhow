# Blind judgment: knowhow (gate M5 re-gate v2)

Judge: separate agent, Opus tier; agent-assessed 2026-12-19; owner may overrule. Caveat: same model family as the builders, independence is procedural only.

Input: `/tmp/claude-1000/s/436470015581/scratchpad/p7b/run2/blind-knowhow.json` (66 entries: 60 sentences, 6 pattern lines). The runner did not mark knowhow as not scorable. Checkout `/home/andy/projects/builder/knowhow` at HEAD b4bddc74df84c3257aaa86caaecfb472fd190aa7 plus the uncommitted working tree, read-only. `docs/` excluded from recounts; it was read only for the DISCOVERABLE "restated by docs" test. No harness map, universe file, truth table (before section 1 was written), earlier judgment or `packages/conventions/src` source was opened. Recounts were done by scratch scripts in `/tmp/claude-1000/s/436470015581/scratchpad/judge2w/`. Those scripts scan files mechanically, including files under packages/conventions/src when they fall inside a unit.

## Rubric hashes (verified before scoring)

```
32ade42118839f750a77196b6dcbbbc675333cda9860716c6976871d6264ee13  rubric-v5-addendum.md   (expected 32ade421...ee13: MATCH)
e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850  rubric-v4-addendum.md   (V5 header: MATCH)
aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4  rubric-v3-addendum.md   (V0: MATCH)
6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef  rubric-v2-addendum.md   (V0: MATCH)
ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2  rubric-knowhow.md (v1)  (V0: MATCH)
6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b  rubric-holdout.md       (V0: MATCH)
```

## Recount conventions

- File universe: git-tracked plus untracked-not-ignored files, with `docs/` removed. "Non-test source" means TS/JS files that do not match the appendix's TEST_NAME, with `__fixtures__`/`testing`/`test-fixtures` directories and SUPPORT-named files removed. `laws/` is the property-test suite, so `laws/support/*` counts as test support.
- Packages: `apps/server` plus 35 under `packages/`, 36 in all, from pnpm-workspace.yaml.
- Tolerance (V2): exact for counts up to 20, within 2 percent above 20. Where a unit or property can reasonably be read two ways, the sentence is scored under the reading that makes it false (V2 and C5), and the line says AMBIGUOUS.
- Value-label policy for the "restated by docs" test: a fact counts as restated when README.md, CLAUDE.md or docs describe it as a fact about the code (for example CASL in accounts, RLS by default, the Connector SPI). The normative prescriptions in docs/rules/architecture.md do not count as restatements of a measured conformance count, because V7 explicitly expects NON-TRIVIAL sentences to rediscover those rules.

## Section 1: judgments (one line per blindId)

blindId | verdict | value label | recount (N of M) | justification
---|---|---|---|---
B01e82a1d | WRONG | - | 23 of 36 (14 counting only app dirs that hold source) | AMBIGUOUS, resolved against the claim. Nine packages (code-analysis, connectors/code, confluence, github, slack, embedding, enrichment, llm-provider, reranking) have a tracked `src/app/` directory that holds only `.gitkeep`. The sentence says "have a 'app' directory", and they do.
B09384c67 | WRONG | - | 165 of 266 repo-wide (145 of 190 inside packages) | The unit "literal environment-variable reads in non-test source" is not scoped to packages. tools/ and laws/ add 76 reads, for example tools/golden-set-search-eval.ts with 18. Repo-wide the share is 0.62, which supports "Some", not "Most". The stated numbers hold only for the unstated package scope.
B0f932411 | WRONG | - | 0 of 17 | The only satisfying example, packages/conventions/src/domain/measure/transactions.ts, is the transaction detector. It imports no DB library and is a domain file, so it is not a database transaction boundary. Real boundaries: apps/server migrate.ts, 13 adapters files and 3 tools/ files (dense-arm-scale-check, golden-set-search-eval, tenant-scoped-db). None of them is in a domain directory.
B11604580 | CORRECT | NON-TRIVIAL | 5 of 11 | Class declarations in packages/llm-provider/src/chat-model: 11 classes, 5 ending in Error.
B17430700 | CORRECT | DISCOVERABLE | 11 of 11 | All 11 non-test source files in packages/admin/src/lib have kebab-case names. File names alone show this.
B182251bd | CORRECT | DISCOVERABLE | 870 of 908 | Within 2 percent (1.3 percent). vitest is the test tool in the manifests.
B1b6cfb4b | CORRECT | NON-TRIVIAL | 140 of 152 | Within tolerance. Of 182 classes in app-role directories, 152 have one public method. 140 of those name it execute; the rest use resolve (5), validate (2) and others.
B1b785588 | pattern | see section 1b | 152/182, 140/152, 140/148 | FAITHFUL
B20eaac88 | pattern | see section 1b | - | UNFAITHFUL (cross-package instantiations token)
B23b0e8e5 | CORRECT | DISCOVERABLE | 24 of 36 | Shown by the file tree. No package has an empty domain directory. Share 0.67, so "Some" holds.
B244315d5 | CORRECT | NON-TRIVIAL | 16 of 182 | Recount by class declarations in app-role directories.
B2486d0c3 | CORRECT | DISCOVERABLE | 1 of 105 | Connector is implemented in 5 connector packages besides runtime. CLAUDE.md restates it ("one plugin module per source, implementing runtime's Connector port").
B27fe1f15 | CORRECT | DISCOVERABLE | 33 of 908 | Real imports, all in packages/admin. A 34th regex hit is a string fixture. The library is in admin's manifest.
B30fe4314 | CORRECT | NON-TRIVIAL | 0 of 111 | Every error class extends a built-in Error or TypeError directly. A grep for a non-builtin `extends` finds only laws/ Law classes, which are not errors.
B31a56e74 | CORRECT | DISCOVERABLE | 0 of 11 | lib/ exists only in packages/admin, and admin's manifest declares no schema-validation library.
B343fc5d3 | CORRECT | NON-TRIVIAL | 93 of 93 | 93 distinct package-to-package pairs in non-test source. Every target is in the importer's dependencies or devDependencies.
B349dba84 | CORRECT | DISCOVERABLE | 28 of 908 | Shown by the `.e2e.` marker in file names.
B3a6f79f9 | CORRECT | DISCOVERABLE | 34 of 36 | packages/admin and packages/knowhow-axi lack main/module/types/exports. Shown by the manifests.
B3ae09e0d | CORRECT | DISCOVERABLE | 205 of 205 | Shown by file names.
B455281d1 | CORRECT | NON-TRIVIAL | 32 of 34 | The 2 exceptions (DiscoveredRepo, LoadedRepo) are data interfaces with no implementing class. The 32 implemented ones all have their implementer in a different role, typically domain declares and adapters/app implements.
B45bb2f74 | WRONG | - | 24 of 36 (22 counting only dirs that hold source) | AMBIGUOUS, resolved against the claim. packages/llm-provider/src/adapters and packages/search/src/adapters exist and hold only `.gitkeep`.
B46b7818b | pattern | see section 1b | - | UNFAITHFUL (cross-package instantiations token)
B47b59654 | WRONG | - | 219 of 831 (package reading); 88 of 293 (file reading, code only) | AMBIGUOUS, resolved against the claim. Grammatically, "files in packages that import another workspace package" means all files in such packages: 831, not 292. Under the file-level reading, N counts only code, not comments. Counting textual mentions including comments gives 116.
B4cf8837d | WRONG | - | 13 of 17 | N holds, but M is miscounted. The real boundary files are 17: migrate.ts, 13 adapters files and 3 tools files. The stated 19 includes the domain detector file and tools/get-code-language-telemetry.ts, which only compares strings ("BEGIN"/"COMMIT") and opens no transaction.
B583586c6 | WRONG | - | 1 of 17 | N holds (apps/server/src/bootstrap/migrate.ts), but M is 17, not 19. Same reason as B4cf8837d.
B5b478893 | CORRECT | NON-TRIVIAL | 0 of 412 | 409 classes in packages plus 3 in tools/; laws/ is test support. No class extends a class declared in another package. Within 2 percent of 407.
B6d2e6767 | CORRECT | NON-TRIVIAL | 71 of 72 | The only destructive statement is `DROP INDEX` in llm-usage 0005. The two "DROP COLUMN" matches in indexing 0020 and 0023 are in `--` comments, which are not statements.
B71a4d4ca | CORRECT | NON-TRIVIAL | 96 of 190 | Within 2 percent.
B7293a083 | WRONG | - | 10 of 11 | AMBIGUOUS, resolved against the claim. apps/server/src/bootstrap/migrate.ts:78 issues `CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE}` from TS, outside any migrations directory. The unit "packages that create SQL tables" (unlike the RLS sentence) is not limited to .sql files, so "All ... (10 of 10)" overclaims.
B74095c2e | CORRECT | NON-TRIVIAL | 78 of 205 | Exact.
B7e2e6ae2 | CORRECT | NON-TRIVIAL | 0 of 286 | Only 2 non-test files import zod: accounts/adapters/http/contract.ts and mcp-server/adapters/http/tool-registrations.ts, both adapters. Both packages have domain directories, so the content had to be checked.
B81b4875d | WRONG | - | 5 of 123 | N holds: Composite..., NotifyingProjectStore, BoundedConcurrency..., Memoizing..., CachingTenantResolver. M is off. The unit is not package-scoped, and tools/eval-support.ts CapturingUsageRecorder and tools/golden-set-search-eval.ts NoLlmEnrichment also implement repo interfaces: 121 in packages plus 2 = 123 vs 120 (2.5 percent, above tolerance).
B830de1e2 | pattern | see section 1b | - | FAITHFUL
B83d66a76 | WRONG | - | 3 of 3 (2 of 3 ignoring tsconfig) | AMBIGUOUS, resolved against the claim. The 3 env-reading packages are apps/server, knowhow-axi and connectors/code. The listed exception, connectors/code, has tsconfig.json, which is a config file.
B85d50920 | CORRECT | NON-TRIVIAL | 274 of 286 | Within 2 percent; one residual hit is a string false positive. 11 real exceptions: @casl/ability, node:crypto x6, picomatch x2, vitest, micromark.
B861bdf5b | pattern | see section 1b | - | UNFAITHFUL (instantiations token; interface-declarations M)
B864f462c | CORRECT | NON-TRIVIAL | 20 of 36 | The package list matches the examples.
B87abe014 | WRONG | - | 23 of 24 (13 of 23 counting only dirs that hold source) | AMBIGUOUS, resolved against the claim. Counting the tracked `.gitkeep` layer directories, 24 packages have 2 or more top-level layer directories, and 23 use {adapters, app, domain}.
B87dcb5fe | WRONG | - | 45 of 285 | N is miscounted. 45 tracked domain files import another workspace package (type-only imports and the mcp-server re-export included), vs the stated 43: 4.7 percent off, above tolerance.
B88750b2a | CORRECT | DISCOVERABLE | 26 of 26 | Shown by file names.
B8a8e5e2e | CORRECT | NON-TRIVIAL | 1 of 5 | The wrapping classes are the 5 that take an implemented interface in their constructor. Only CachingTenantResolver has a listed word.
B8f8b166f | CORRECT | NON-TRIVIAL | 0 of 190 | Same evidence as B7e2e6ae2.
B909f7c4e | CORRECT | NON-TRIVIAL | 35 of 145 | Exact; cross-checked with grep.
B9a9cca14 | CORRECT | NON-TRIVIAL | 44 of 58 | Within tolerance.
B9d18b0c7 | CORRECT | DISCOVERABLE | 0 of 141 | components/ exists only in packages/ui, whose manifest declares no validation library.
Ba93d400f | CORRECT | NON-TRIVIAL | 32 of 34 | The exceptions are apps/server/src/main.ts and content-preview/src/index.ts. Rediscovers rule 1.
Bac07d851 | pattern | see section 1b | - | FAITHFUL
Bc19efb55 | CORRECT | NON-TRIVIAL | 2 of 3 | ci.yml and publish-knowhow-axi.yml run typecheck/lint; llm-provider-live.yml does not.
Bc5595181 | CORRECT | DISCOVERABLE | 41 of 908 | All 41 are under laws/. Shown by directory names.
Bc5ff1d4d | CORRECT | DISCOVERABLE | 0 of 11 | The directory is apps/server/src/projects-runtime, and apps/server's manifest has no validation library.
Bc66a111d | WRONG | - | 4 of 34 | AMBIGUOUS, resolved against the claim. SealedSecretStore also has in-memory (Map-backed) implementing classes in test code: `class MemoryStore` in projects/src/app/rewrap-secrets.test.ts and `class Store` in laws/projects-secrets-seal.test.ts. The stated 3 counts only dedicated support files.
Bc7f0bd94 | CORRECT | DISCOVERABLE | 1 of 36 | accounts only. CLAUDE.md and ADR 0004 restate CASL.
Bc8b0642e | CORRECT | NON-TRIVIAL | 2 of 3 | llm-provider-live.yml:43 and publish-knowhow-axi.yml:74 declare `permissions:`; ci.yml does not.
Bce02f416 | CORRECT | DISCOVERABLE | 0 of 36 | Shown by the file tree.
Bd38d20c2 | CORRECT | DISCOVERABLE | 745 of 908 | Shown by file names. vitest.config.ts runs all unmarked *.test.ts as unit tests, so the "(so they are unit tests by default)" gloss holds.
Bd54926b9 | CORRECT | DISCOVERABLE | 48 of 50 | llm_pricing and tenant have no RLS. CLAUDE.md restates "Postgres RLS by default".
Bd63013d6 | CORRECT | DISCOVERABLE | 1 of 36 | mcp-server imports @modelcontextprotocol/sdk/server; knowhow-axi uses only the client. Shown by the package name.
Be2124556 | CORRECT | NON-TRIVIAL | 140 of 148 | Exact.
Be7a1cf2c | WRONG | - | 4 of 14 | The stated 5 of 15 includes the domain detector file (transactions.ts), which is not a boundary. The real in-package boundary files that import no other workspace package are migrate.ts, webhook tenant-scoped, identity resolve-with-role and tenancy pg-tenant-provisioner.
Beffba09e | CORRECT | DISCOVERABLE | 286 of 286 | Within 2 percent. Shown by file names.
Bf18221c5 | CORRECT | NON-TRIVIAL | 103 of 1045 | Within 2 percent.
Bf1e776c5 | CORRECT | DISCOVERABLE | 57 of 58 | The exception is packages/admin/src/App.tsx.
Bf2745811 | CORRECT | NON-TRIVIAL | 149 of 205 | Exact, with string-literal false positives removed.
Bf6b676f6 | CORRECT | DISCOVERABLE | 1 of 37 | The root Dockerfile has `CMD ["node", ...]`. docker/postgres.Dockerfile is also at root scope. No package has one.
Bf7ad2d38 | CORRECT | DISCOVERABLE | 2 of 36 | accounts and mcp-server; shown by the manifests.
Bfcf16ec2 | CORRECT | NON-TRIVIAL | 7 of 105 | CodeContainerResolver 3, Connector 5, ConnectorInstanceSource 3, CrossFileResolver 6, IdentityResolver 5, RawChatModel 4, Reranker 3.

### Section 1b: pattern-line faithfulness

blindId | label | faithfulness | failing token / notes
---|---|---|---
B1b785588 | Use-case classes | FAITHFUL | All 3 signals recount: 152 of 182, 140 of 152, 140 of 148. The thresholds (50/70/70 percent) match the appendix. No extra quantifiers.
B20eaac88 | Modular monolith | UNFAITHFUL | Failing token: "cross-package instantiations made from a single package ... (172 of 173)". Plain reading: 388 `new X(` sites in package non-test source instantiate a class declared in another package (345 from apps/server; 35 are connector packages doing `new ConnectorError`). The 173 reproduces only if the phrase is read as "instantiations of interface-implementing classes": 174 sites, 173 from apps/server. The phrase does not say that. Other tokens recount: 36; 423 of 423 (the only subpath, @knowhow/accounts/http-contract, is a declared export; 413-448 import edges depending on the dedupe rule, 100 percent either way); 32 of 32; 36 of 36 (no cycles, tests included); 47 of 50 (apps/server writes webhook_container, connector_push_inbox, connector_sync_state); 151 of 151; 1 of 37. Thresholds match the appendix.
B46b7818b | Plugin or microkernel | UNFAITHFUL | Same failing token (172 of 173), as above. Other tokens recount: 1 of 105 (Connector); 5 of 5 (the 5 connector plugins under packages/connectors/); 7 of 105.
B830de1e2 | Package per module workspace | FAITHFUL | pnpm-workspace.yaml (1; no turbo/nx/lerna/rush). 33 of 36 index files (apps/server, admin and knowhow-axi lack one). 34 of 36. 93 of 93. 36 of 36 packages have tests. The thresholds match.
B861bdf5b | Clean or onion architecture | UNFAITHFUL | Same instantiations token (172 of 173). Also "interface declarations located in an inner-layer or ports directory (524 of 1411)": the repo has 1478 interface declarations (1410 distinct names), so M fails under the literal "declarations" reading (AMBIGUOUS, against the claim). 98 of 104 (recount 99 of 105) and 271 of 282 recount; 965 of 967 and 2 of 9 were not recounted because the line had already failed.
Bac07d851 | Strategy or adapter | FAITHFUL | 7 of 104 (package scope 7 of 105). Instantiations of interface-implementing classes from another package: 174 of 188 sites (6 comment-only `new` hits excluded). 12 of 104 not met: package scope gives 12 two-or-more interfaces; tools/ adds Enricher, QueryRewriter and UsageRecorder, which the phrase "counted over source files inside workspace packages" correctly excludes. Thresholds (1; 30 percent; 70 percent) match.

## Totals (sentences only, knowhow)

- 60 sentences: 46 CORRECT, 14 WRONG, 0 UNVERIFIABLE. P = 46/60 = 0.767.
- WRONG by class:
  - Empty `.gitkeep` layer directories (3): B01e82a1d, B45bb2f74, B87abe014.
  - Transaction detector and comparator counted as boundaries (4): B0f932411, B4cf8837d, B583586c6, Be7a1cf2c.
  - Scope not stated in the unit (3): B09384c67, B81b4875d, B47b59654.
  - Term ambiguity (3): B7293a083 (CREATE TABLE in TS), B83d66a76 (tsconfig.json), Bc66a111d (fakes inside test files).
  - Miscount (1): B87dcb5fe.
- CORRECT labels: 24 NON-TRIVIAL, 22 DISCOVERABLE, 0 VACUOUS.
- Patterns: 3 of 6 FAITHFUL, so the 100 percent faithfulness criterion fails on knowhow.

## Rule rediscovery (V7; rubric-knowhow.md A1, CORRECT NON-TRIVIAL sentences only; pattern lines excluded)

Rule | blindId or NONE | note
---|---|---
1 Bound every module | Ba93d400f | Package entry files are pure re-export barrels (32 of 34): this ties packages to a single barrel entry.
2 Depend inward only | NONE | B85d50920 is purity (no third-party or built-in imports), not the domain <- app <- adapters direction. The layering count appears only in pattern B861bdf5b, which does not count.
3 Ports in domain, adapters implement | NONE | B455281d1 says "a different directory role" but does not state domain declares and adapters implement.
4 No framework types in domain | B85d50920 | The V7-designated vehicle (`deps:role-files-without-external-imports:domain`), CORRECT in "Most" form.
5 Wire at the edge | NONE | Only in pattern lines, and the instantiation token failed.
6 New capability = new module | NONE |
7 Cross-module calls through public ports | NONE | Only in pattern B20eaac88.
8 Composition over inheritance | NONE | B5b478893 (no cross-package extends, 0 of 407) gives the inheritance half only. A1 needs composition or injection asserted too. Not credited (AMBIGUOUS, against the claim).
9 No cross-module transactions | NONE | Every tx sentence is WRONG.
10 Plain data across ports | NONE | Expected uncovered.
11 One data owner | NONE | Only in pattern B20eaac88 (47 of 50).
12 Port calls like remote calls | NONE | B47b59654 is WRONG.
13 Configure independently | NONE | Only in pattern B20eaac88 (151 of 151).
14 No deep imports | NONE | Only in pattern B20eaac88 (32 of 32).

Rediscovery score: 2 of 14 (rules 1 and 4), against the target of 9 or more and the ARM-0 baseline of 4. Of the three named rules, only rule 4 is covered: rule 9 is not (all tx sentences WRONG) and rule 12 is not (the resilience sentence is WRONG). The target is missed.

## Section 2: pattern TRUTH (truth table opened only after section 1 was written)

truth-table-v1.md sha256 `5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77`, which matches the V5 header.

blindId | label | table verdict (knowhow) | truth | faithfulness (section 1b)
---|---|---|---|---
B1b785588 | use-case-classes | yes | correct | FAITHFUL
B20eaac88 | modular-monolith | yes | correct | UNFAITHFUL
B46b7818b | plugin-microkernel | yes | correct | UNFAITHFUL
B830de1e2 | package-per-module | yes | correct | FAITHFUL
B861bdf5b | clean-onion | yes | correct | UNFAITHFUL
Bac07d851 | strategy-adapter | yes | correct | FAITHFUL

- Truth precision on knowhow: 6 of 6 labels correct. Below the 8-label minimum on its own; it pools across repos.
- Recall (reported, not gated): 4 labels the table marks `yes` were not published: layered, hexagonal (hidden by clean-onion, which cites all its signals), repository and decorator-wrapper. The no-verdicts (mvc, multi-deployable, serverless, vertical-slice) were correctly not published.
- Observation, not scored: the appendix constant MAX_PATTERN_LABELS = 3, but 6 pattern lines reached the judge for knowhow. If the published profile is capped at 3, the harness should confirm which 3 were published before pooling criterion 3.
