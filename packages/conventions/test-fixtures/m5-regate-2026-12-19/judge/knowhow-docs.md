# Blind judge, gate M5 re-gate v2: knowhow-docs

Agent-assessed 2026-12-19; owner may overrule. The judge is a separate agent on a different model tier from the builders. All agents are the same model family, so judge independence is procedural only.

## Verification

Command run: `sha256sum packages/conventions/test-fixtures/m2-rubrics/rubric*`

```
6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b  rubric-holdout.md
ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2  rubric-knowhow.md
6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef  rubric-v2-addendum.md
aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4  rubric-v3-addendum.md
e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850  rubric-v4-addendum.md
32ade42118839f750a77196b6dcbbbc675333cda9860716c6976871d6264ee13  rubric-v5-addendum.md
```

All six hashes match the values in the v5 header, V0 and the v4 reference. Nothing is mismatched, so judging went ahead.

- Scorable: yes. Run-log line: `{"name":"knowhow-docs",...,"scorable":true,"truncated":false,...,"filesConsidered":2594,...,"blind":66,"patternsPublished":6}`. This is the knowhow checkout at b4bddc7 (dirty) with `docs/` included: 2546 + 48 docs files = 2594.
- Checkout state: no file in the checkout is newer than the run's `run.json` (19:53:51; `find -newer` returned nothing). The recounts are therefore against the run's exact tree.
- Inputs used: `blind-knowhow-docs.json`, the frozen rubric v5 with its V11 appendix, and read-only recount scripts in `/tmp/claude-1000/s/436470015581/scratchpad/p7b/judge2/` (`lib.py`, `cls.py`, `uc.py`, `impl.py`, `repo.py`, `inst.py`, `clean.py`). I did not open the harness maps, universe files, `run.json` contents, earlier judgments or the truth table (until the second section below). I did not read `packages/conventions/src`. One grep aimed at a file there was blocked before it ran. My generic repo-wide recount scripts did scan that directory's bytes as ordinary repository content, the same as every other path.
- Recount scope rules I applied (from V9 and the appendix): git-tracked plus untracked non-ignored files. A test file matches the appendix's `TEST_NAME` and not `NOT_A_TEST_DIR`. Non-test source is TS/JS, not `GENERATED`, not a test, and not test support (`SUPPORT_NAME`). Imports are module specifiers in import, export-from, require and dynamic import. Packages are the 36 pnpm workspace packages.
- Rule for ambiguity (V2): when a unit or property can reasonably be read two ways and the stated numbers hold under only one, I scored under the other reading.

## Judgments (blindId | verdict | value label | recount | justification)

B00baf4bc | CORRECT | DISCOVERABLE | 870 of 908 (905 non-support) | 'vitest' import counted over test files; the difference is within 2 percent (859/896). The laws suite imports @quodlex/lexlegis/vitest, not vitest. vitest is a root devDependency.
B039698e7 | CORRECT | DISCOVERABLE | 1 of 37 | The root Dockerfile has a CMD. docker/postgres.Dockerfile is under the root, not in a package. No serverless or wrangler config exists.
B07e250cf | CORRECT | NON-TRIVIAL | 0 of 111 | All 111 non-test error classes extend the built-in Error. None extends a repo-declared error base.
B0840e844 | WRONG | - | 1 of 17 (semantic) / 1 of 20-21 (textual) | M cannot be 19 under either reasonable reading of "files containing a database transaction boundary". Real boundaries: migrate.ts, 13 adapters files and 3 tools files (tenant-scoped-db, golden-set-search-eval, dense-arm-scale-check). tools/get-code-language-telemetry.ts only compares strings to "BEGIN" in order to no-op them. Counted textually, wiki/app/approve-structure-change.ts also has BEGIN/COMMIT text (in a comment).
B0a3c7146 | CORRECT | DISCOVERABLE | 0 of 286 | No domain file imports zod, joi, yup, ajv, valibot, io-ts, typebox or class-validator. M is within 2 percent. architecture.md rules 2 and 4 restate that domain stays free of vendor and framework types.
B0ffb2995 | CORRECT | DISCOVERABLE | 11 of 11 | Every non-test file under lib/ is kebab-case. This is a name-only fact.
B1406a181 | CORRECT | DISCOVERABLE | 32 of 34 | The exceptions are apps/server/src/main.ts and packages/content-preview/src/index.ts. architecture.md restates the barrel re-export entry.
B15878a55 | CORRECT | NON-TRIVIAL | 7 of 105 | These are CrossFileResolver 6, Connector 5, IdentityResolver 5, RawChatModel 4, ConnectorInstanceSource 3, CodeContainerResolver 3 and Reranker 3. M is within 2 percent.
B1f9fba3a | pattern | UNFAITHFUL | see right | Failing token: "cross-package imports that reach the package through its public entry (423 of 423)". Counted as import statements, I get 444 (non-test) to 454 (including test support), or 435 counting import statements alone. All of these are more than 2 percent from 423. Only the distinct (file, target package) edge reading gives 412 to 421. The other tokens recount: 36 workspace packages; 32 of 32 imported packages are never reached deep (the accounts/http-contract subpath is a declared export); 36 of 36 packages are acyclic; 47 of 50 tables have a single writer (the 3 exceptions are apps/server writes to connector_sync_state, connector_push_inbox and webhook_container); 151 of 151 env vars are read by one package; 170 of 171 instantiations come from apps/server; 1 of 37 units is deployable. All thresholds match the appendix.
B2694bb9c | CORRECT | DISCOVERABLE | 10 of 10 | All ten docs/adr/*.md files have a Status heading or line within their first 8000 characters.
B298ca7ec | CORRECT | DISCOVERABLE | 274 of 286 | Domain files that import no third-party or built-in module. Within 2 percent. architecture.md rule 2 restates domain purity.
B2a2d9ba7 | pattern | FAITHFUL | 7 of 104; 171 of 188; 12 of 104 | Over workspace-package source: 7 interfaces have 3 or more implementers. 12 have 2 or more, because tools/ implementers of Enricher, QueryRewriter and UsageRecorder are out of scope as stated. Cross-package instantiations of implementers are 171 of 188 code occurrences. The thresholds (at least 1, 70 percent, 30 percent) and "2 of 3" match.
B2d2820c3 | CORRECT | NON-TRIVIAL | 93 of 93 | All 93 distinct workspace package-to-package import pairs in non-test source are declared in the importer's package.json.
B2d310137 | CORRECT | NON-TRIVIAL | 103 of 1045 | Files that call console.log, warn, error, info or debug. M is within 2 percent.
B30d7ac70 | CORRECT | NON-TRIVIAL | 71 of 72 | Only llm-usage 0005 has a DROP INDEX statement. The two indexing hits are "Rollback: DROP COLUMN." in SQL comments, which are not statements.
B3e77dcf0 | CORRECT | NON-TRIVIAL | 0 of 190 | No app/ file imports a schema-validation library.
B3ffadc67 | WRONG | - | 45 of 286 | 45 domain files import another workspace package. Besides the cited connector/indexing/search/mcp-server/wiki files, the count includes conventions/src/domain/measure/shared.ts and indexing/src/domain/chunking/default-chunker.ts, for example. 45 against 43 is outside the 2 percent tolerance. The immediate-parent reading gives 43 but M = 226, so no reading gives 43 of 282.
B40966a5d | CORRECT | NON-TRIVIAL | 2 of 3 | ci.yml and publish-knowhow-axi.yml run typecheck. llm-provider-live.yml runs no lint or typecheck.
B469d9ed9 | CORRECT | NON-TRIVIAL | 16 of 182 | Non-test classes in app/ directories, with test-support files excluded.
B4f2eb096 | CORRECT | NON-TRIVIAL | 5 of 11 | Classes in llm-provider chat-model/ whose names end in Error.
B5475280c | CORRECT | NON-TRIVIAL | 5 of 121-123 | The five are BoundedConcurrencyReranker, CachingTenantResolver, CompositeCodeContainerResolver, MemoizingReranker and NotifyingProjectStore. M is 121 inside packages; the repo-wide figure of 123 adds 2 tools/ classes. This is borderline: my class parser is off by about 1 compared with the package count.
B586dfaf5 | WRONG | - | 13 of 17 (semantic) / 13 of 20-21 (textual) | M is not 19 (see B0840e844). Under the semantic reading the share is 76 percent, so the quantifier should be "Most", not "Some".
B58bd85dc | CORRECT | NON-TRIVIAL | 2 of 3 | ci.yml has no permissions block.
B59ecf08f | CORRECT | NON-TRIVIAL | 44 of 58 | Domain classes whose names end in Error. M is within 2 percent, and "Most" holds.
B59f17a6a | CORRECT | NON-TRIVIAL | 0 of 11 | No apps/server/src/projects-runtime file imports a schema-validation library.
B5ca3cc38 | CORRECT | NON-TRIVIAL | 140 of 148 | Application-layer files that declare a class, with test-support files excluded.
B5dfa0243 | CORRECT | NON-TRIVIAL | 1 of 5 | Of the 5 wrapping classes, only CachingTenantResolver has a listed name word. MemoizingReranker does not ("Memoizing" is not in the list). 0.2 meets the "Some" threshold.
B6be449cd | CORRECT | DISCOVERABLE | 57 of 58 | The only exception is packages/admin/src/App.tsx.
B6d026ed3 | pattern | FAITHFUL | 1; 33 of 36; 34 of 36; 93 of 93; 36 of 36 | pnpm-workspace.yaml is present. apps/server, admin and knowhow-axi have no root, src or lib index file. All tokens and thresholds match.
B6fd3ca84 | CORRECT | NON-TRIVIAL | 35 of 145 | Adapters classes whose names end in Error.
B73369a4a | WRONG | - | 3 of 421 | The non-test classes ConventionsLaw, ConventionsGenerationLaw and ProjectsLaw in laws/support extend Law, which is declared in another package (@quodlex/lexlegis). Under the workspace-only reading the count is 0 of 409.
B799dc83e | WRONG | - | 23 of 36 | 23 packages have a tracked 'app' directory. 9 of these (for example code-analysis, connectors/code and embedding) hold only src/app/.gitkeep. The claim counts only directories that contain source files.
B80f1dfeb | CORRECT | DISCOVERABLE | 48 of 50 | Tables without RLS: llm_pricing and tenant. spec-tenancy.md restates RLS on tenant tables.
B845f7a9e | pattern | FAITHFUL | 152 of 182; 140 of 152; 140 of 148 | All tokens are within tolerance. The thresholds of 50, 70 and 70 percent match.
B861d8967 | UNVERIFIABLE | - | 1 of 19 (not established) | The only cited unit is packages/conventions/src/domain/measure/transactions.ts. The protocol forbids me from reading it, so I cannot establish that it contains a database transaction boundary and not detector text. A domain/ file in this repo cannot hold DB access under architecture rule 2.
B87a0843b | CORRECT | DISCOVERABLE | 33 of 908 | @testing-library imports in admin tests. This is shown by the manifest.
B8aef0744 | CORRECT | DISCOVERABLE | 1 of 36 | Only packages/accounts imports @casl/ability. This is in the manifest and ADR 0004.
B8bb74c77 | CORRECT | DISCOVERABLE | 286 of 286 | Every domain file is kebab-case.
B8f201617 | CORRECT | DISCOVERABLE | 2 of 36 | accounts and mcp-server import zod. This is in the manifests.
B8f8db470 | WRONG | - | 10 of 11 | apps/server/src/bootstrap/migrate.ts runs `CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE}` outside any migrations directory. Including it makes the count 10 of 11, so "Most", not "All". The 10 .sql-creating packages all comply.
B960d3200 | CORRECT | DISCOVERABLE | 34 of 36 | admin and knowhow-axi declare no main, module, types or exports.
B9c77d1b6 | WRONG | - | 219 of 831 | Read as the sentence is written (files in the 26 packages that import another workspace package), M is 831. Only the file-level reading (files that themselves import a workspace package) gives 293, with 88 guard files after removing comments, which matches 87 of 292. Under the stated unit the unit is mis-scoped.
Ba2e61161 | CORRECT | DISCOVERABLE | 26 of 26 | Every config/ file is kebab-case.
Baab185dd | WRONG | - | 145 of 266 | Literal process.env or import.meta.env reads across all non-test source come to 266: tools/ has 71 and laws/ has 5, and both are non-test source. 145 of 266 is 54.5 percent, so "Some", not "Most". The claim restricts to workspace packages (190) without saying so.
Bac079edf | CORRECT | NON-TRIVIAL | 0 of 141 | No components/ file imports a schema-validation library.
Bae2768ed | WRONG | - | 23 of 24 | Counting tracked layer directories (including the .gitkeep scaffolds), 24 packages have 2 or more top-level layer directories and 23 share {adapters, app, domain}. Only connectors/notion differs. The claim's 13 of 23 counts only directories that contain source files.
Bb2ede285 | pattern | UNFAITHFUL | see right | Failing token: "interface declarations located in an inner-layer or ports directory (524 of 1411)". There are 1478 non-test interface declarations; 1410 is the count of distinct names (PgConnection, PgPool and PgPoolClient are each declared in 9 files). That is 4.7 percent off. Second token not confirmed: "third-party modules imported from a single directory role (2 of 9)" recounts as 4 to 5 of 10 to 11. Other tokens hold: 99 of 105; 274 of 286; 948 of 950 layer edges; 170 of 171; 152 of 182.
Bb5094bf1 | CORRECT | NON-TRIVIAL | 2 of 3 | The packages are apps/server (config/), knowhow-axi (domain/config.ts) and connectors/code (exception). I read conventions/src/testing/pg-world.ts as test support.
Bb90a42ca | CORRECT | DISCOVERABLE | 744 of 908 | Test files with no e2e, integration, contract or laws marker. Within 2 percent.
Bbc1075fc | WRONG | - | 24 of 36 | llm-provider and search also have tracked src/adapters/ directories that hold only .gitkeep.
Bbfc283e9 | CORRECT | DISCOVERABLE | 28 of 908 | Test files with an e2e marker.
Bc4d3348a | CORRECT | DISCOVERABLE | 1 of 105 | Connector is implemented in code, confluence, github, notion and slack. spec-connectors.md restates the microkernel.
Bc79ed1fd | CORRECT | NON-TRIVIAL | 78 of 205 | Exact.
Bd0283964 | WRONG | - | 4 of 34 | SealedSecretStore also has in-memory implementing classes in test code: MemoryStore in projects/src/app/rewrap-secrets.test.ts and Store in laws/projects-secrets-seal.test.ts, both Map-backed. With N at most 20 the count must be exact.
Bd3025434 | CORRECT | NON-TRIVIAL | 20 of 36 | Exact.
Bd4cd4c99 | CORRECT | NON-TRIVIAL | 0 of 11 | No lib/ file imports a schema-validation library.
Bd646adec | CORRECT | DISCOVERABLE | 32 of 34 | DiscoveredRepo and LoadedRepo have no implementer. architecture.md rule 3 restates that domain-owned ports are implemented by adapters.
Bda17611d | CORRECT | DISCOVERABLE | 41 of 908 | Every file under laws/ counts. planted-secrets.law.test.ts has no laws/ directory marker.
Bdea454d9 | CORRECT | DISCOVERABLE | 1 of 36 | Only mcp-server imports @modelcontextprotocol/sdk/server. The package name shows this.
Bdf36d627 | CORRECT | DISCOVERABLE | 24 of 36 | Exact under both readings.
Be078f52b | CORRECT | DISCOVERABLE | 0 of 36 | No package root has CLAUDE.md or AGENTS.md.
Be1ce4d7a | CORRECT | DISCOVERABLE | 140 of 152 | Within 2 percent. The specs (spec-llm-observability, spec-sso, spec-tenancy) restate execute(...) use cases.
Be571c5f5 | CORRECT | NON-TRIVIAL | 149 of 205 | Exact.
Bebe64b9b | CORRECT | NON-TRIVIAL | 96 of 190 | Within tolerance.
Befd595c6 | pattern | FAITHFUL | 1 of 105; 5 of 5; 170 of 171; 7 of 105 | All tokens and thresholds match.
Bfb17bca3 | CORRECT | DISCOVERABLE | 205 of 205 | Exact.

## Tally (judge side)

- Sentences: 60. CORRECT 48, WRONG 11, UNVERIFIABLE 1.
- Value labels over the 48 CORRECT sentences: NON-TRIVIAL 23, DISCOVERABLE 25, VACUOUS 0.
- Pattern lines: 6. FAITHFUL 4 (Strategy or adapter, Package per module workspace, Use-case classes, Plugin or microkernel). UNFAITHFUL 2 (Modular monolith, Clean or onion architecture).
- Recurring defect classes, stated generally:
  1. A directory unit that silently means "a directory that contains source files" (affects app, adapters and layer sets).
  2. Units that silently narrow to "inside workspace packages", or to file-level importers, while the rendered text says otherwise.
  3. A "transaction boundary" defined by literal-string match.
  4. Unit counts that de-duplicate by name ("interface declarations") or by edge ("imports").
- Rediscovery table (V7): not applicable. V7 is defined for knowhow with `docs/` excluded, and this run includes `docs/`.

## Pattern truth (scored after all judgments above were written; truth-table-v1.md opened only now)

truth-table-v1.md sha256 5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77 (matches the v5 header). The knowhow-docs checkout is the knowhow repo, so I used the knowhow section of the table. Under V4(b) the harness owns the gated truth score. This section is the judge's reading only.

| blindId | published label | table verdict | truth | faithfulness (above) |
|---|---|---|---|---|
| B1f9fba3a | Modular monolith | yes | correct | UNFAITHFUL |
| B2a2d9ba7 | Strategy or adapter | yes | correct | FAITHFUL |
| B6d026ed3 | Package per module workspace | yes | correct | FAITHFUL |
| B845f7a9e | Use-case classes | yes | correct | FAITHFUL |
| Bb2ede285 | Clean or onion architecture | yes | correct | UNFAITHFUL |
| Befd595c6 | Plugin or microkernel | yes | correct | FAITHFUL |

- Truth precision on this repo: 6 of 6 published labels correct.
- Recall, reported and not gated: the table says yes to hexagonal, layered, repository and decorator-wrapper, and none of these was published. Hexagonal is hidden by clean-onion by design (its signals are a subset). The other three are recall misses.
- Faithfulness on this repo: 4 of 6. Criterion 3 requires 100 percent, so the two UNFAITHFUL lines fail it no matter what the truth score is.
