# Blind judgments: knowhow-docs (gate M5, rubric v4)

Agent-assessed 2026-12-19; owner may overrule.

Judge: blind judge subagent (Opus 5.5 tier; the code's authors ran on a different tier). Same model family as the builders, so independence is procedural, not model-independent (V9 caveat).

## Hash verification (before any scoring)

```
e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850  rubric-v4-addendum.md   (expected e8cf67d3...c32850: MATCH)
ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2  rubric-knowhow.md       (MATCH)
6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b  rubric-holdout.md       (MATCH)
6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef  rubric-v2-addendum.md   (MATCH)
aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4  rubric-v3-addendum.md   (MATCH)
```

## Inputs and recount scope

- Input: `run/blind-knowhow-docs.json` only (66 items: 60 sentences, 6 pattern lines). Checkout `/home/andy/projects/builder/knowhow` at HEAD f81b499, read-only, `git ls-files` (docs/ included, this is the docs-included variant).
- Recounts by independent Python regex scripts in `judge/kd/` (base.py, pk.py, roles.py, uc.py, impl.py, ctor.py, topo.py, layers.py). Extractor source not opened.
- Non-test source = JS/TS files not matching a test-name pattern, not generated, not under fixture/`testing/` dirs, not `*test-support*` / `fake-*` helpers. With this definition the role sizes recount exactly (adapters 205, app 189/190, domain 283/284, projects-runtime 11), so it is used throughout.
- Root files (tools/, laws/, root configs) belong to no workspace package. They are excluded from "package" units and included in file or class units whose text names no package (V9: "the file set implied by the sentence's unit text").
- Tolerance (V2): exact for counts up to 20, within 2 percent of the stated number above 20. Ambiguity is resolved against the claim (V2, rubric-knowhow C5); AMBIGUOUS is noted where it decided a verdict.

## Sentence and pattern judgments

blindId | verdict | value label | N M recount | justification
---|---|---|---|---
B01eb3d4c | CORRECT | NON-TRIVIAL | 0 of 111 | 111 `class X extends ...Error/Exception` declarations, all extend built-in `Error`; none extends a repo-declared class.
B10c95d21 | CORRECT | DISCOVERABLE | 140 of 152 | Within tolerance. Restated by docs: spec-codebase-conventions.md:29 "use cases are classes with `execute()`".
B1662f6a6 | CORRECT | NON-TRIVIAL | 10 of 10 | All 10 docs/adr/*.md have a `## Status` heading or `Status:` line. Needs file content.
B175eaa6c | CORRECT | DISCOVERABLE | 1 of 105 | Only `Connector` is implemented in 3 or more other packages (code, confluence, github, notion, slack). M within 2%. The connector plugin SPI is restated in spec-connectors.md.
B1d1eeae5 | WRONG | - | 16 of 26 (split), 26 of 26 (plain reading) | AMBIGUOUS, resolved against the claim. All 26 config file names are lower-case (e.g. `code-analysis.config.ts`). The 10 "exceptions" are lower-case kebab names, so "16 of 26 have lower-case names" implies 10 are not lower-case, which is false.
B204cef09 | CORRECT | DISCOVERABLE | 868 of 906 | Within 2% (N +1.2%, M +1.2%). vitest is in the manifest.
B21317200 | CORRECT | DISCOVERABLE | 1 of 36 | Only packages/accounts imports @casl/ability. Shown by the manifest and restated by ADR 0004.
B216b53c3 | WRONG | - | 165 of 266 | Unit mis-scoped. The unit "literal environment-variable reads in non-test source" includes root tools/ and laws/ (75 reads, 20 of them in tools/ranking-weights-from-env.ts). The stated 145 of 191 recounts only with root excluded (191 = 266 - 75, exact). Under the stated unit the share is 62%, which reads "Some", not "Most".
B27ee8ed6 | CORRECT | DISCOVERABLE | 3 of 36 | accounts, identity and oidc-test-fixtures import jose. Shown by the manifests.
B30b745b8 | CORRECT | NON-TRIVIAL | 148 of 205 | 57 adapter files import an external or node: module. Needs import content.
B3497e76c | CORRECT | NON-TRIVIAL | 0 of 284 | Repo-wide, only 2 files import a schema-validation library, both in adapters.
B35fd4550 | CORRECT | VACUOUS | 0 of 11 | Zero hits in a small directory (11 admin lib helpers). True of almost any repository.
B3cc1bf04 | CORRECT | VACUOUS | 0 of 40 | Zero hits in a small directory. True of almost any repository.
B3e85a77a | CORRECT | NON-TRIVIAL | 93 of 93 | 93 distinct (importer, imported) workspace-package pairs in non-test source. Every one is declared in the importer's package.json.
B43e762bd | CORRECT | DISCOVERABLE | 22 of 36 | The exceptions match: apps/server, admin, content-preview, crypto and others. Shown by the file tree; domain/app/adapters is restated in architecture.md.
B4ced29f0 | WRONG | - | 185 of 205 (split), 205 of 205 (plain reading) | AMBIGUOUS, resolved against the claim. The 20 "exceptions" are one-word lower-case names (contract.ts, csrf.ts, c.ts). Those are valid kebab-case, so the sentence presents conforming files as violations.
B4decbb4b | CORRECT | NON-TRIVIAL | 11 of 36 | Fan-in of 3 or more and fan-out of 1 or less (code-analysis, crypto, cursor-codec, embedding, enrichment, framing, lazy-load, net-guards, tenancy, text-utils, timeouts). Needs the import graph.
B51a149d3 | CORRECT | DISCOVERABLE | 947 of 950 | Within 2%. The exceptions are app->adapters edges. Restated by architecture.md rule 2 "Depend inward only".
B5435b414 | CORRECT | DISCOVERABLE | 24 of 36 | Shown by the file tree.
B6702299c | CORRECT | NON-TRIVIAL | 5 of 11 | 11 top-level class declarations in chat-model dirs; 5 end in Error.
B69d6fee4 | CORRECT | NON-TRIVIAL | 2 of 3 | ci.yml and publish-knowhow-axi.yml run lint/tsc. llm-provider-live.yml does not.
B6deaecbf | WRONG | - | 41 of 58 (split), 57 of 58 (plain reading) | AMBIGUOUS, resolved against the claim. The kebab exceptions (dedup-observability.ts and others) are lower-case names. The unit (package root plus src) recounts exactly at 58.
B6e692390 | PATTERN | FAITHFUL | 1; 33/36; 34/36; 93/93; 36/36 | Every token recounts exactly: pnpm-workspace.yaml is the only workspace config; the packages without an index are knowhow-axi, admin and apps/server; the packages with no manifest entry are knowhow-axi and admin. The thresholds match the "Package per module workspace" signature. No quantifier words.
B706ef486 | CORRECT | DISCOVERABLE | 5 of 5 | The five Connector implementers all sit in packages/connectors/ next to runtime and webhook. Shown by the tree and restated in spec-connectors.md.
B73732784 | CORRECT | VACUOUS | 0 of 11 | Zero hits in a small directory.
B73a3ccfb | CORRECT | NON-TRIVIAL | 35 of 145 | Top-level class declarations in adapters dirs.
B73d00916 | CORRECT | NON-TRIVIAL | 100 of 227 | Files with exactly one class/interface declaration; base name with separators removed equals the declared name (case-insensitive).
B7db2db6e | CORRECT | DISCOVERABLE | 11 of 11 | All 11 packages/admin/src/lib files have hyphenated lower-case names. True under either reading of kebab-case. Shown by file names.
B7ddc9d18 | PATTERN | UNFAITHFUL | 36; 413-445 of 413-445 (failing); 32/32; 36/36; 47/50; 151/151; 173/174; 1 of 37 | Failing token: "cross-package imports that reach the package through its public entry (423 of 423)". Recount: 413 distinct file-to-package edges (2.4% off) or 445 import statements (5.2% off). It reaches 422 only if `*test-support*` helpers count as non-test source, but those helpers had to be excluded for the role sizes (adapters 205) to recount. AMBIGUOUS, resolved against the claim. The property (100% through a public entry, counting the declared `./http-contract` subpath as an entry) holds under every reading. All other tokens recount and all thresholds match the signature.
B7f8a8f47 | CORRECT | NON-TRIVIAL | 2 of 3 | ci.yml has no `permissions:` block; the other two workflows have one.
B824c9150 | CORRECT | DISCOVERABLE | 33 of 906 | 34 raw matches; 1 is a string literal in a test fixture, not an import. M within 2%. Shown by the manifest.
B842e0396 | PATTERN | FAITHFUL | 152/182; 140/152; 140/148 | All tokens are within tolerance. The thresholds (50%, 70%, 70%) match the "Use-case classes" signature. No quantifier words.
B881fdf7f | CORRECT | NON-TRIVIAL | 13 of 19 | Files with BEGIN/COMMIT text in non-test package and root source (ROLLBACK-only files and testing/ helpers excluded) = 19; 13 are under adapters/ (tenant-scoped.ts and pg-tenant-provisioner).
B8a05df51 | WRONG | - | 0 of 18 | AMBIGUOUS, resolved against the claim. The only "domain" file is packages/conventions/src/domain/measure/transactions.ts. That is the transaction detector itself, whose BEGIN/@Transactional text is pattern text, not a database transaction boundary. No domain file opens a transaction.
B8af06bdb | CORRECT | NON-TRIVIAL | 96 of 190 | Within tolerance.
B8b6bfe60 | CORRECT | NON-TRIVIAL | 8 of 11 | The 11 call sites: main.ts, wp7-smoke-fixture, laws/db-support, oidc-client-http, no-redirect-fetch and 6 tools/ files. The 5 connector `private async fetch(` method declarations are not calls. 8 of the 11 reference a timeout or signal.
B8bf58e78 | CORRECT | NON-TRIVIAL | 11 of 36 | Ten packages each hold a real tenant-scoped transaction, plus apps/server (migrate.ts).
B9989e7b7 | WRONG | - | 744 of 906 | The count recounts exactly, but no appendix template defines this sentence. The parenthetical "(so they are unit tests by default)" asserts a property that was never measured (e.g. the 5 `*.conformance.test.ts` contract tests carry no marker). Property stronger than measured.
B9aa713d0 | WRONG | - | 10 of 10 (.sql CREATE TABLE) | Every package that creates SQL tables, including conventions and tenancy, keeps them in `src/adapters/postgres/migrations/`. The claim that 2 do not depends on an unstated 3-files-per-directory floor (conventions and tenancy have 2 migration files each). States a false exception.
B9e09c060 | CORRECT | NON-TRIVIAL | 152 of 182 | Public non-constructor methods parsed per class in app/services dirs.
B9e26b5de | CORRECT | NON-TRIVIAL | 1 of 5 | The wrapping classes are the 5 that take an instance of their own interface; only CachingTenantResolver has a listed name. DispatchingIdentityResolver takes a Record of resolvers, not an instance, so it is not counted. 1/5 = 0.2 meets the "Some" floor.
Ba4453a60 | PATTERN | FAITHFUL | 1/105; 5/5; 173/174; 7/105 | All tokens are within tolerance. The thresholds match the "Plugin or microkernel" signature. No quantifier words.
Ba9aa0ad9 | WRONG | - | 5 of 123 | N=5 is correct: BoundedConcurrency, Caching, Composite, Memoizing, NotifyingProjectStore. M is off: 123 non-test classes implement a repo-declared interface, including root tools/ CapturingUsageRecorder and NoLlmEnrichment. 123 vs 120 = 2.5%, beyond 2%. The unit names no package, so root classes count. Marginal.
Bab868f55 | CORRECT | DISCOVERABLE | 1 of 37 | Only the root has a Dockerfile with CMD (Dockerfile and docker/postgres.Dockerfile). Shown by the tree.
Bacac32e8 | CORRECT | NON-TRIVIAL | 241-243 of 385-387 | Counts a constructor parameter whose top-level type is a repo-declared interface. Reading it as "any mention inside generics" gives 260, but that reading is unnatural.
Bb00b7ab5 | CORRECT | NON-TRIVIAL | 2 of 205 | accounts/adapters/http/contract.ts and mcp-server tool-registrations.ts.
Bb227a51a | WRONG | - | M = 9 (packages) or 10 (with root) | Unit mis-scoped. "Third-party modules imported by at least 3 source files" gives 9-10 (react, storybook, @storybook/react-vite, @opentelemetry/api, pg, vitest, jose, @tailwindcss/vite, @modelcontextprotocol/sdk, +@quodlex/lexlegis with root). M=16 recounts only when node: built-ins (node:crypto, path, http, fs, url, child_process, net, module, util) count as third-party, and they do not. N could not be reproduced under any directory-role reading (0 single-role).
Bb297ecad | CORRECT | DISCOVERABLE | 10 of 10 | 0001-0011 prefixes. Shown by file names.
Bb88423bd | PATTERN | UNFAITHFUL | 7/105; 173-174 of 188-194; 15 of 105 (failing) | Failing token: "implemented interfaces with two or more implementing classes (12 of 104)". Recount 15: UsageRecorder, Enricher and QueryRewriter gain a second implementer from root tools/ (CapturingUsageRecorder, NoLlmEnrichment). The token text names no package, so root classes count. 12 recounts only with root excluded. Thresholds match the signature.
Bbea6a0c7 | CORRECT | NON-TRIVIAL | 78 of 205 | Exact.
Bc5ed2783 | WRONG | - | 66 of 72 (comments stripped: 69 of 72) | M mis-scoped. 72 .sql files sit in migrations directories; the stated 68 drops conventions (2) and tenancy (2) by an unstated per-directory floor. CORRECT only if that floor is read into "SQL migration files". 3 files have real DROP statements (0006, 0009, llm-usage 0005); 3 more have DROP only in comments.
Bc6498bc0 | CORRECT | NON-TRIVIAL | 44 of 58 | M within tolerance.
Bc9721d49 | CORRECT | NON-TRIVIAL | 3 of 34 | 34 declarations (DiscoveredRepo is declared in 2 packages). Fakes exist for ConventionRunStore, GithubConnectionStore and ProjectStore.
Bcb79080f | PATTERN | UNFAITHFUL | 99/105; 521-523/1402-1466; 271/284; 947/950; 173/174; 152/182; failing: third-party 0 of 9-10 | Failing token (Not met): "third-party modules imported from a single directory role (2 of 16)". Same miscount as Bb227a51a: M=16 needs node: built-ins counted as third-party. Every other token is within tolerance and the thresholds match the "Clean or onion" signature.
Bce45e212 | CORRECT | DISCOVERABLE | 32 of 34 | Entry files from the manifests. apps/server main.ts and content-preview index.ts are not re-export only. Barrels are restated in architecture.md:73.
Bd04c79eb | CORRECT | NON-TRIVIAL | 184 of 190 | Within tolerance.
Bd10f12a3 | CORRECT | NON-TRIVIAL | 2 of 3 | The env-reading packages are apps/server, knowhow-axi and connectors/code. connectors/code has only tsconfig.json.
Bd384eb3d | WRONG | - | 72 of 72 | The property is universal, but M is off by 4 (5.9%). Same unstated per-directory floor as Bc5ed2783.
Bd9b1cc5b | CORRECT | DISCOVERABLE | 14 of 36 | Shown by the tree.
Bdc099f6e | CORRECT | DISCOVERABLE | 32 of 34 | The 2 without one are the DiscoveredRepo declarations, which have no implementer. Restated by architecture.md rule 3 (domain UserRepository, postgres PostgresUserRepository).
Bdf818bc9 | CORRECT | NON-TRIVIAL | 0 of 190 | Exact zero.
Be5a74672 | CORRECT | NON-TRIVIAL | 20 of 36 | Exact.
Be6ffd09a | CORRECT | DISCOVERABLE | 32 of 40 | The exceptions are 7 kebab and 1 camel. Shown by file names.
Bf12abff0 | CORRECT | NON-TRIVIAL | 102 of 1054 | M within 2%.
Bf4ada8af | CORRECT | DISCOVERABLE | 644 of 969 | Within 2%. Shown by the tree.
Bfbc7a5b5 | CORRECT | DISCOVERABLE | 91 of 906 | Exact N. Shown by file names.

### Rediscovery (V7 per-rule table; informational, docs-included variant, NOT the V7 knowhow run)

Rule | blindId
---|---
1 | NONE (Bce45e212 is DISCOVERABLE)
2 | NONE (B51a149d3 is DISCOVERABLE: restated by architecture.md)
3 | NONE (Bdc099f6e is DISCOVERABLE: restated by architecture.md rule 3)
4 | NONE
5 | NONE (only in pattern lines)
6 | NONE
7 | NONE (only in pattern lines)
8 | NONE (Bacac32e8 makes no contrast with inheritance)
9 | B881fdf7f (indirect tx form per V7)
10 | NONE
11 | NONE (B9aa713d0 WRONG; 47 of 50 only in a pattern line)
12 | B8b6bfe60
13 | NONE (151 of 151 only in a pattern line)
14 | NONE

Total 2 of 14. Rubric tension to report: V3 marks a sentence DISCOVERABLE when the repo's docs restate it, and knowhow's architecture.md states all 14 rules. So a sentence that matches a rule's substance tends to be DISCOVERABLE, and V7 credits only NON-TRIVIAL sentences.

## Counts (sentences, n=60)

- CORRECT 49, WRONG 11, UNVERIFIABLE 0. P = 49/60 = 81.7%.
- Value labels (CORRECT only; tallied by script over the table): NON-TRIVIAL 27, DISCOVERABLE 19, VACUOUS 3.
- Patterns (n=6): FAITHFUL 3 (B6e692390, B842e0396, Ba4453a60), UNFAITHFUL 3 (B7ddc9d18, Bb88423bd, Bcb79080f). Faithfulness 50%.
- WRONG causes. Unit scope differs from the unit text: B216b53c3 (root excluded), Ba9aa0ad9 (root excluded, marginal), Bb227a51a (built-ins counted as third-party), and Bd384eb3d, Bc5ed2783, B9aa713d0 (an unstated 3-file floor per migration directory). Case taxonomy splits lower-case from kebab-case: B1d1eeae5, B4ced29f0, B6deaecbf. A detector's own source is counted as a transaction boundary: B8a05df51. A sentence outside the appendix templates with an unmeasured inference: B9989e7b7.

## Pattern TRUTH (scored only after all judgments above were written)

Truth table `packages/conventions/test-fixtures/m2-rubrics/truth-table-v1.md`, sha256 `5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77` (matches the decision-log entry "M5 gate FROZEN before any run"). Section "Ground truth: knowhow". The table has one knowhow section and no separate knowhow-docs section; the same verdicts apply.

blindId | label | table verdict | truth
---|---|---|---
B6e692390 | Package per module workspace | yes | correct
B7ddc9d18 | Modular monolith | yes | correct
B842e0396 | Use-case classes | yes | correct
Ba4453a60 | Plugin or microkernel | yes | correct
Bb88423bd | Strategy or adapter | yes | correct
Bcb79080f | Clean or onion architecture | yes | correct

- Truth precision 6/6 = 100% (not applicable: 0). On its own this repo is under the 8-label minimum; the gate pools labels across repos.
- Recall (reported, not gated): 6 of the table's 10 `yes` labels are published. Not published: layered, hexagonal (legitimately hidden by clean-onion, which cites all of its signals), repository, decorator-wrapper.
- Observation: the appendix constant MAX_PATTERN_LABELS = 3, but the blind list for this repo has 6 pattern lines. Either the blind list holds every evaluated line rather than only published ones, or the cap was not applied. The harness map, which I have not opened, can settle which.
