# M5 blind judge: knowhow (docs/ excluded run)

Agent-assessed 2026-12-19; owner may overrule.

Judge input: `/tmp/claude-1000/s/436470015581/scratchpad/p7/run/blind-knowhow.json` (66 items: 60 sentences, 6 pattern lines). Checkout `/home/andy/projects/builder/knowhow` at HEAD f81b499 (read-only). Recount file set = `git ls-files` minus `docs/`. Recount scripts: `/tmp/claude-1000/s/436470015581/scratchpad/p7/judge/w/lib.py`. Non-test source = tracked .ts/.tsx/.js/.jsx/.mjs/.cjs, minus test names, fixture dirs, test-support names and generated files (1042 files, the repo's tools/ and laws/ included).

## Rubric verification (sha256, recorded before scoring)

- rubric-v4-addendum.md e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850 (matches the frozen value)
- rubric-knowhow.md ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2 (matches V0)
- rubric-holdout.md 6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b (matches V0)
- rubric-v2-addendum.md 6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef (matches V0)
- rubric-v3-addendum.md aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4 (matches V0)

## Interpretations applied (so the owner can overrule them)

- I1. Repo-root code. tools/ and laws/ are git-tracked non-test source (V9 default scope). The appendix states no exclusion for them. So they are in the file set for file-level units. A unit named "package" does not include the root unless it says "(and the repository root)".
- I2. "Restated in the docs" (V3). It means the docs state the measured fact itself. It does not mean that docs/rules/architecture.md states the rule that a sentence confirms. The precedent is rubric-knowhow.md A2: it calls "cross-package imports always enter through the package entry (381 of 381)" non-trivial, and rule 14 states that rule.
- I3. Ambiguity goes against the claim (V2). If a reasonable reading of an undefined case term ("lower-case", "kebab-case"), directory depth or unit floor gives a count outside tolerance, the sentence is WRONG and the line is tagged AMBIGUOUS.
- I4. "Take an interface as a constructor parameter" means that the parameter's own type annotation is the interface. A deps-object field or a Record of instances does not count.
- I5. A known slip: one `grep` matched a line in packages/conventions/src/domain/measure/test-layout.test.ts (extractor test code) while I checked a regex false positive for B950274aa. That line only showed that "@testing-library/react" appears there as a fixture string. I did not read any other extractor source.

## Judgments (blindId | verdict | value | N M recount | justification)

B03bc324a | CORRECT | NON-TRIVIAL | 32 34 | 34 packages declare a manifest entry; 32 entry files are only re-exports; the exceptions are apps/server/src/main.ts and content-preview/src/index.ts.
B05846208 | CORRECT | DISCOVERABLE | 32 40 | 40 non-test files under packages/admin/src/screens; 32 PascalCase stems; the other 7 are kebab files. Shown by the file tree.
B0ab7c654 | CORRECT | NON-TRIVIAL | 243 385 | 385 classes with a non-empty constructor; in 243 a parameter's top-level type is a repo interface (I4). 16 more take it only inside a deps object / Pick<>.
B0d59562f | WRONG | - | 0 18 | AMBIGUOUS. The one "domain" file (packages/conventions/src/domain/measure/transactions.ts) is the extractor's BEGIN/COMMIT detector, not a database transaction boundary. Read as real boundaries, N=0 and M=18. Under the text-match reading the count is 1 of 19.
B1340ebdc | CORRECT | DISCOVERABLE | 643 957 | Same-directory <name>.test/.spec sibling; inside the 2% tolerance. Colocation shows in the file tree.
B16433253 | CORRECT | DISCOVERABLE | 1 37 | Only the root Dockerfile has CMD (line 96); docker/postgres.Dockerfile has none; no serverless config exists.
B1b4dfcbb | CORRECT | NON-TRIVIAL | 0 284 | No domain file imports zod/joi/yup/ajv/valibot/io-ts/typebox/class-validator, even in accounts and mcp-server, whose manifests depend on zod.
B232d0b4d | CORRECT | NON-TRIVIAL | 0 190 | As above, for app/ directories (accounts and mcp-server both have app/).
B2938c553 | WRONG | - | 57 58 | AMBIGUOUS case term. Read as "names written in lower case", 57 of 58 package-root files qualify (the 16 kebab names such as dedup-observability.ts are lower case). Stated 41.
B2f68cb93 | CORRECT | DISCOVERABLE | 1 36 | Only packages/accounts imports @casl/ability; this is also in its manifest and ADR 0004.
B3872cedd | CORRECT | NON-TRIVIAL | 100 227 | 227 files declare exactly one class or interface; 100 have a stem (separators and dots ignored) equal to that name, e.g. accounts.config.ts = AccountsConfig.
B3eac97d4 | CORRECT | DISCOVERABLE | 14 36 | 14 of 36 packages have an app/ directory (file tree; CLAUDE.md gives the domain/app/adapters shape).
B475a859a | CORRECT | DISCOVERABLE | 22 36 | 22 packages have both an inner and an outer layer directory; the same at any depth.
B47771fa1 | CORRECT | DISCOVERABLE | 0 11 | 11 apps/server/src/projects-runtime files; the apps/server manifest has no schema library.
B49a4e77c | CORRECT | DISCOVERABLE | 0 11 | All 11 lib/ files are in packages/admin, whose manifest has no schema library.
B4af4fb70 | CORRECT | DISCOVERABLE | 2 205 | accounts/adapters/http/contract.ts and mcp-server/adapters/http/tool-registrations.ts import zod; the zod dependency is in those 2 manifests only.
B55a2072e | CORRECT | NON-TRIVIAL | 152 182 | 182 classes in app/application/services dirs; 152 have exactly one public method (inside tolerance).
B5844fd4f | CORRECT | NON-TRIVIAL | 78 205 | 78 of 205 adapters files import a different @knowhow/* package.
B5ac3f4d2 | WRONG | - | 10 10 | All CREATE TABLE statements of the 10 table-creating packages are in */migrations/*.sql. The only non-migration hits are a code comment (indexing/adapters/age/age-graph-store.ts:661) and the conventions extractor's own pattern text, and neither is a statement. Stated 8.
B5c44c206 | CORRECT | DISCOVERABLE | 0 36 | No package has its own CLAUDE.md or AGENTS.md (file tree).
B5ce117e5 | CORRECT | NON-TRIVIAL | 2 3 | ci.yml and publish-knowhow-axi.yml run lint/typecheck; llm-provider-live.yml does not.
B5ee70b67 | CORRECT | NON-TRIVIAL | 44 58 | 58 classes in domain/ dirs, 44 named *Error (M inside tolerance).
B668adf97 | CORRECT | NON-TRIVIAL | 35 145 | 145 classes in adapters/ dirs, 35 named *Error.
B6a383b68 | CORRECT | DISCOVERABLE | 2 3 | Env readers: apps/server (config/ dir), knowhow-axi (domain/config.ts), connectors/code (none).
B6f1d4731 | CORRECT | NON-TRIVIAL | 1 5 | The 5 self-wrapping classes (Bounded/Memoizing Reranker, CachingTenantResolver, CompositeCodeContainerResolver, NotifyingProjectStore); only Caching* matches the name list.
B6f37c704 | WRONG | - | 26 26 | AMBIGUOUS case term. All 26 config/ file names are lower case in plain English (e.g. code-analysis.config.ts); stated 16, quantifier Some.
B707444c0 | CORRECT | DISCOVERABLE | 24 36 | 24 of 36 packages have domain/ (file tree, CLAUDE.md).
B7340c853 | CORRECT | DISCOVERABLE | 0 40 | admin screens; the admin manifest has no schema library.
B779b78f9 | CORRECT | DISCOVERABLE | 742 906 | Markers: integration 91, e2e 28, contract 3, laws/property 42; inside tolerance. The template is not in the V11 appendix; I scored "by default" as the classification it states. Shown by file names.
B79490cad | CORRECT | NON-TRIVIAL | 184 190 | app/ files without a bare (third-party or node:) import; the exceptions are node:crypto/node:fs users.
B7b6f9779 | CORRECT | NON-TRIVIAL | 102 1042 | console.(log|warn|error|info|debug)( in 102 non-test source files.
B7e43b91a | CORRECT | DISCOVERABLE | 11 11 | All 11 admin lib/ files are hyphenated lower case (true under both case readings).
B82d9849d | CORRECT | DISCOVERABLE | 5 5 | The Connector implementers (code/confluence/github/notion/slack) are all under packages/connectors (7 packages); CLAUDE.md states the plugin layout.
B8737a3e7 | CORRECT | NON-TRIVIAL | 148 205 | adapters/ files without a bare import; inside tolerance.
B950274aa | CORRECT | DISCOVERABLE | 33 906 | 33 admin *.test.tsx files plus 1 false regex hit in a fixture string; M inside tolerance; @testing-library is in the admin manifest.
B9cbeb746 | WRONG | - | 4 34 | AMBIGUOUS "test-support code". Besides ConventionRunStore, GithubConnectionStore and ProjectStore, SealedSecretStore has an in-memory class in test code (MemoryStore, packages/projects/src/app/rewrap-secrets.test.ts). Stated 3.
Ba1943dc3 | CORRECT | NON-TRIVIAL | 11 36 | Fan-in >= 3 and fan-out <= 1 over non-test package imports: code-analysis, crypto, cursor-codec, embedding, enrichment, framing, lazy-load, net-guards, tenancy, text-utils, timeouts.
Ba3b326e5 | CORRECT | NON-TRIVIAL | 11 36 | The unit explicitly says "BEGIN or COMMIT text, or a transaction API call": 11 packages qualify.
Ba9f00c99 | CORRECT | NON-TRIVIAL | 32 34 | 34 declarations (DiscoveredRepo is declared twice and has no implementer); the other 32 are implemented in a different role.
Baa6c5982 | CORRECT | NON-TRIVIAL | 5 11 | llm-provider/src/chat-model: 11 classes, 5 named *Error.
Bb084f2de | CORRECT | NON-TRIVIAL | 140 152 | Single-method app-layer classes with execute/handle/run/invoke/call/perform; inside tolerance.
Bb43b8aad | CORRECT | NON-TRIVIAL | 93 93 | 93 package-to-package import pairs (root excluded, as it is not a package); every pair is declared in the importing manifest.
Bb6a8ac47 | WRONG | - | 72 72 | AMBIGUOUS unit floor. 72 tracked files are in migrations/ dirs (conventions and tenancy have 2 each), all with an ordering prefix. Stated M=68.
Bbd7fd705 | WRONG | - | 2 10 | Unit mis-scoped: it counts node: built-ins (e.g. node:child_process in its own exception list) as "third-party modules". The third-party modules imported by >= 3 files number 10, and 2 of them are single-role.
Bc3412f9c | CORRECT | NON-TRIVIAL | 947 949 | Relative imports between layer dirs inside a package: 947 point inward; 2 point outward (knowhow-axi app/query-command.ts -> adapters). Inside tolerance.
Bc579a88a | CORRECT | DISCOVERABLE | 91 906 | 91 test files carry an integration marker (file names).
Bc57e6e5b | WRONG | - | 145 265 | process.env.X reads in non-test source: 265 (75 in tools/ and laws/), 145 in config/settings/env files = 55% (Some, not Most). It is 145 of 190 only if the repo root is left out, and the unit does not say that.
Bc692f95c | CORRECT | DISCOVERABLE | 1 105 | Only Connector is implemented in >= 3 other packages; CLAUDE.md states the Connector SPI.
Bc73f4563 | WRONG | - | 69 72 | M is 72 (see Bb6a8ac47). Separately, 0006 has only ALTER ... DROP NOT NULL, which is not a DROP statement.
Bc79a05d0 | CORRECT | NON-TRIVIAL | 2 3 | ci.yml has no permissions block; the other 2 do.
Bc7b29725 | CORRECT | NON-TRIVIAL | 96 190 | 96 app/ files import another workspace package.
Bc8e68cd2 | CORRECT | NON-TRIVIAL | 20 36 | 20 packages declare a class extending Error/*Error/*Exception.
Bcc7945e8 | WRONG | - | 205 205 | AMBIGUOUS case term. Single-word lower-case names (contract.ts, csrf.ts, c.ts) are valid kebab-case under the common definition (e.g. unicorn/filename-case), giving 205 of 205. Stated 185.
Bcdf8e8c9 | CORRECT | NON-TRIVIAL | 8 11 | The real fetch / pg-.query files: main.ts, wp7-smoke-fixture, laws/db/db-support, oidc-client-http, no-redirect-fetch, plus 6 tools files. 8 reference a timeout.
Bd68f1dba | CORRECT | NON-TRIVIAL | 5 121 | Same 5 as B6f1d4731 (I4: DispatchingIdentityResolver takes a Record, so it is excluded); 121 implementing classes.
Bdd385b9a | WRONG | - | 9 23 | AMBIGUOUS depth. Counting all of a package's layer-named dirs (e.g. adapters/http), the most common set is {adapters,domain} with 9 packages. 13 holds only for top-level dirs.
Be1fccb06 | CORRECT | DISCOVERABLE | 868 906 | Both N and M inside the 2% tolerance; vitest is in the manifests.
Bf0ab354d | CORRECT | DISCOVERABLE | 3 36 | accounts, identity and oidc-test-fixtures import jose (manifests).
Bf848e8b6 | WRONG | - | 13 18 | AMBIGUOUS, the same as B0d59562f: the extractor's detector file is not a transaction boundary, so M=18 (17 if the get-code-language-telemetry no-op shim is also left out). Stated 19.
Bfed2292f | CORRECT | NON-TRIVIAL | 0 111 | 111 error classes, all extending built-in Error directly; git grep finds no `extends <Repo>Error` outside tests.

### Pattern lines (faithfulness)

B2627add7 (Strategy) | UNFAITHFUL | failing tokens: "implemented interfaces with two or more implementing classes (12 of 104)": the recount is 15, because tools/ classes NoLlmEnrichment (Enricher, QueryRewriter) and CapturingUsageRecorder (UsageRecorder) are non-test implementers. "instantiations ... made from another package (173 of 189)": the recount has M=260 (69 more in tools/ and laws/). Both tokens recount only if the repo root is left out (I1).
B27a886b6 (Clean or onion) | UNFAITHFUL | failing tokens: "third-party modules imported from a single directory role (2 of 16)": node: built-ins are counted; the recount is 2 of 10. "cross-package instantiations made from a single package (172 of 173)": tools/ adds 35 cross-package instantiations, giving 173 of 209. "interface declarations ... (523 of 1410)": with tools/ and laws/ M=1456, outside 2%. Recounted and passing: 98/104 (99/105), 272/283 (267/284), 965/967 (947/949), 153/182.
B3eac73ec (Plugin or microkernel) | UNFAITHFUL | failing token: "cross-package instantiations made from a single package (172 of 173)" (as above). Passing: 1 of 104 (Connector), 5 of 5, 7 of 104.
B85f9f94d (Modular monolith) | UNFAITHFUL | failing tokens: "imported packages never reached through a deep path (32 of 32)": tools/dedup-perf-check.ts:14-17 imports ../packages/indexing/src/adapters/... and ../packages/indexing/src/domain/..., so 31 of 32 (22 of 32 if laws/ support is counted). "SQL tables written only by the package that creates them (47 of 50)": tools/delete-cross-tenant-links.ts writes links and cross_tenant_link_backup, giving 45 of 50 (41 of 50 with laws/). "environment variables read by exactly one package (151 of 151)": 20 more variables are read only in tools/ and laws/, so M=171. "cross-package instantiations (172 of 173)" as above. Passing: 36 packages, 423 of 423 through the entry (426 distinct; @knowhow/accounts/http-contract is a declared export), 36 of 36 acyclic, deployable 1 of 37.
B890ec5f8 (Use-case classes) | FAITHFUL | 153/182 (152), 141/153 (140), 140/148 (140/148); thresholds match V11; no quantifier words.
Ba6c6f7db (Package per module workspace) | FAITHFUL | pnpm-workspace.yaml (1); index 33/36; manifest entry 34/36; declared pairs 93/93; packages with tests 36/36; thresholds match.

Sensitivity (reported, not my verdict): if the owner overrules I1 and leaves the repo root out of every unit, Bc57e6e5b becomes CORRECT (145 of 190), and B2627add7, B3eac73ec and B85f9f94d become FAITHFUL. B27a886b6 stays UNFAITHFUL because of the built-ins token.

## Rule rediscovery (V7; CORRECT and NON-TRIVIAL sentences only; rule key docs/rules/architecture.md; A1 MUST text applied strictly)

| Rule | blindId |
|---|---|
| 1 Bound every module | B03bc324a (entry files are pure barrels, 32 of 34) |
| 2 Depend inward only | Bc3412f9c (965 of 967 edges point inward; 2 app->adapters exceptions) |
| 3 Ports owned by domain | NONE (Ba9f00c99 says "a different directory role", not domain -> adapters) |
| 4 No framework types in domain | NONE (no inner-role external-import sentence was published; B1b4dfcbb is about schema libraries, not ORM/HTTP types) |
| 5 Wire at the edge | NONE (only in an UNFAITHFUL pattern line) |
| 6 New module first | NONE |
| 7 Cross-module via public ports | NONE (only in the UNFAITHFUL modular-monolith line) |
| 8 Composition over inheritance | NONE (B0ab7c654 / Bfed2292f state no cross-module inheritance contrast) |
| 9 No cross-module tx | NONE (Ba3b326e5 only counts packages with a boundary; the rubric's "indirect form" is not stated by any CORRECT sentence) |
| 10 Plain data across ports | NONE (expected) |
| 11 One data owner | NONE (B5ac3f4d2 WRONG; the tables token is only in an UNFAITHFUL line) |
| 12 Port calls like remote calls | NONE under A1's MUST text. Bcdf8e8c9 (8 of 11 I/O files reference a timeout) is the item V7 names, but it is about external network/DB I/O (7 of 11 files are tools/laws/tooling), not cross-module port calls. Owner may overrule to covered. |
| 13 Configure independently | NONE (Bc57e6e5b WRONG) |
| 14 No deep imports | NONE (B03bc324a is producer-side; the consumer-side token is UNFAITHFUL) |

Rediscovered: 2 of 14 (rules 1, 2); 3 of 14 if rule 12 is overruled to covered. Rule 4: not covered. Rule 9: not covered. Rule 12: not covered (contested). Target (>= 9, with 4, 9 and 12 each covered): MISSED.

## knowhow-docs (entry 40, docs-included blind file blind-knowhow-docs-entry40.json; never counted toward rediscovery)

B15bdb400 | CORRECT | DISCOVERABLE | 0 36 | No package has CLAUDE.md/AGENTS.md (file tree).
Bdfd314a7 | CORRECT | DISCOVERABLE | 10 10 | docs/adr has 10 .md files, all 000N-/001N- prefixed (file tree).

## Pattern TRUTH (scored only after every judgment above was written; truth-table-v1.md sha256 5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77, which matches the decision-log entry "M5 gate FROZEN before any run")

| blindId | published label | table verdict | truth |
|---|---|---|---|
| B2627add7 | Strategy or adapter | yes | correct |
| B27a886b6 | Clean or onion | yes | correct |
| B3eac73ec | Plugin or microkernel | yes | correct |
| B85f9f94d | Modular monolith | yes | correct |
| B890ec5f8 | Use-case classes | yes | correct |
| Ba6c6f7db | Package per module workspace | yes | correct |

knowhow truth precision: 6 of 6 published labels match the table (no 'no' or 'partial'; none are 'not applicable'). Recall (reported, not gated): the table says 'yes' to 10 patterns; 6 were published. Not published: layered, hexagonal (Clean hides it when Clean cites all of hexagonal's signals), repository, decorator-wrapper. The 8-label minimum is pooled across repos, so this repo alone cannot satisfy it.
