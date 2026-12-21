# Blind judgments: chaptered (gate M5, rubric v4)

Judge: blind judge subagent (Opus 5.5 tier; builders ran on a different tier). Agent-assessed 2026-12-19; owner may overrule.

Rubric hashes verified before scoring (sha256sum output):
- rubric-v4-addendum.md e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850 (match)
- rubric-knowhow.md ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2 (match)
- rubric-holdout.md 6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b (match)
- rubric-v2-addendum.md 6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef (match)
- rubric-v3-addendum.md aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4 (match)

Checkout: /home/andy/projects/chaptered HEAD 41e6201e38037c2c1b45216c13f4a65753b6b1e3 (read-only; untracked entities.json, mempalace.yaml ignored). Recount = git ls-files minus node_modules/, dist/, vendor/, coverage/, build/, out/; test files by the appendix TEST_NAME; test support (fixtures/, fake-*, test-support) excluded from source; generated (.d.ts etc.) excluded except where noted. Scratch scripts: /tmp/claude-1000/s/436470015581/scratchpad/p7/judge/*.py.

Global observation (stated, not used to excuse any count): chaptered has 7,318 eligible tracked files (> MAX_FILES 5000). Many stated M values are consistent with a run that saw only an alphabetical prefix ending inside src/presentation/ (e.g. 'presentation' 227 of 1,137 files; src/stores, src/presentation/features, supabase/migrations absent), and the root Dockerfile and .github/workflows/docker-publish.yml are also absent from the stated counts. Per V9 the judge counts the checkout; the harness owns the truncation report (V1: a truncated run is `scorable: false`).

Ambiguity notes: (a) "application-layer directories" read relative to each package root (the top-level services/ directory holds packages with their own manifests, so it is a workspace container, not a layer directory); under the literal any-directory reading, B245f6d0f would be 12 of 13 and B37ca86a0 13 of 38. (b) lawsuite/vitest.config.mts is not a source file under the appendix's TS_JS regexes (no .mts), so "packages with non-test source files" = 8.

## Section 1: judgments (written before opening any truth table or harness map)

blindId | verdict | value | N M recount | justification
---|---|---|---|---
B00543dc0 | WRONG | - | 6 of 7 | 7 Dockerfiles (Dockerfile, Dockerfile.dev, services/{canary,collab-materializer,collab-server,moderation,status}/Dockerfile); 6 have >1 FROM stage (root has 5). Stated 5 of 6.
B03b41483 | WRONG | - | 252 of 1164 | Non-test TS/JS files with exactly one class/interface declaration: 1164 (src/presentation full of Props interfaces); stated M 745.
B03dbeb65 | WRONG | - | 211 of 2608 | N matches (211 import playwright/@playwright/test) but TS/JS test files = 2608, stated 1948.
B07a073e0 | CORRECT | NON-TRIVIAL | 0 of 56 | 56 non-test files under src/lib incl. 4 .d.ts (52 without); none import zod/joi/yup/ajv/valibot/io-ts/typebox/class-validator.
B0aa8de4d | CORRECT | NON-TRIVIAL | 115 of 618 | Exact: 115 of 618 src/application non-test files have no bare (non-relative, non-@/) import.
B10f7943f | CORRECT | DISCOVERABLE | 1 of 8 | Only root '.' has src/domain + src/infrastructure; Go services have handlers/metrics/middleware but no inner layer; collab-* none. Visible in tree.
B18072101 | WRONG | - | 0 of 123 | 123 repo-declared *Repository/*Repo/*Store/*Dao/*Gateway interfaces (incl. 6 in src/stores: BinderStore, EditorStore, PreferencesStore, ProjectNotesPanelStore, ReferenceDrawerStore, SessionStore); stated M 117 (5.1% off).
B1882301a | WRONG | - | 920 of 2608 | @testing-library/* importers 920 of 2608 TS/JS test files; stated 422 of 1948.
B18a35bc3 | WRONG | - | 14 of 53 | Third-party modules (non-builtin) imported by >=3 non-test files: 53; 14 confined to one role (role = first dir under package root, src stripped); stated 8 of 45.
B1dbf6fd6 | CORRECT | NON-TRIVIAL | 1 of 618 | Only src/application/email/signedLinkEmail.ts imports a schema-validation library.
B1f3c443d | WRONG | - | 1920 of 3406 | Non-test non-index source files 3406, with same-stem test beside 1920; stated 1341 of 2458.
B1fd0a2f9 | WRONG | - | 915 of 1137 | src/presentation has 1137 non-test TS/JS files (stem before first dot PascalCase 915); stated M 227.
B211476f2 | CORRECT | DISCOVERABLE | 3 of 6 | Env-reading packages: ., billing-reconciliation, canary, collab-materializer, collab-server, moderation; config file at depth<=3: collab-materializer/src/config.ts, collab-server/src/config.ts, moderation/config.go. Root's only "settings" hits are .vscode/.claude editor settings and a deep route dir, not app config. Visible in tree.
B245f6d0f | CORRECT | DISCOVERABLE | 12 of 12 | Package-relative app-layer classes with exactly one public method (static counted) = 12, all named execute; docs/specs/spec-sending-email.md shows the execute() use-case shape.
B2f0e7808 | CORRECT | DISCOVERABLE | 2 of 8 | jose imported in '.' and services/collab-server; manifest dependency.
B3115295a | CORRECT | DISCOVERABLE | 205 of 328 | Exact with stem before first dot ^[a-z][a-z0-9]*$ (page, route, layout...). Next.js app-router names.
B37ca86a0 | CORRECT | NON-TRIVIAL | 12 of 24 | 24 classes in package-relative app/application dirs; 12 have exactly one public method (static createDefault counts, which removes the 5 staff OIDC/magic-link use cases).
B3938f607 | CORRECT | DISCOVERABLE | 8 of 8 | Classes in files directly at package root (src stripped): 6 in services/collab-server/src/errors.ts, 2 in services/collab-shared/src/errors.ts, all *Error; shown by errors.ts names.
B3bd80c1a | WRONG | - | 21 of 352 | N matches (21 getenv("...") reads in services/moderation/config.go) but literal env reads total 331 process.env/os.Getenv/import.meta.env + 21 = 352; stated M 337 (4.5% off).
B3dcd5810 | WRONG | - | 15 of 15 | 15 external base-image FROM references across 7 Dockerfiles (root Dockerfile has 4; 'FROM deps' is a stage alias), all tagged; stated 11 of 11.
B3fe24373 | WRONG | - | 234 of 283 | 283 distinct metric names (34 camelCase .count('...') names in src/presentation/features/staff/publishing/*); stated M 249 (13.7% off).
B48e18b6e | WRONG | - | 1 of 7 | Tx-boundary files: postgresStorage.ts, collab-shared materializer/pipeline.ts, collab-shared sequences.ts, public/sw.js, src/infrastructure/repositories/offline/mutationQueue.ts, plus 2 supabase/migrations/*.sql with BEGIN;/COMMIT; lines (family covers sql). Stated M 5.
B53e735de | CORRECT | DISCOVERABLE | 52 of 55 | Exact; docs/rules/error_handling.md names the domain/errors error classes.
B55087190 | CORRECT | NON-TRIVIAL | 1 of 128 | 128 interfaces with an `implements` class; only IEmailSender has >=3.
B5b4a70a8 | CORRECT | DISCOVERABLE | 3 of 4 | TS/JS packages ., collab-materializer, collab-server, collab-shared; materializer has no error class. errors.ts names + error_handling.md.
B5f3de975 | CORRECT | DISCOVERABLE | 112 of 621 | Within tolerance (M 620 vs 621); AGENTS.md: "Domain has zero external dependencies. Zod only exception."
B5f54bc46 | WRONG | - | 109 of 123 | N matches but M is 123 repo-named interfaces (6 in src/stores); stated 117.
B6325f3aa | WRONG | - | 6 of 6 | 6 workflow files (incl. docker-publish.yml), all with permissions; stated 5 of 5.
B637d7500 | WRONG | - | 1 of 62 | Feature roots src/application/features (26) and src/presentation/features (36) = 62; stated M 26.
B64dc9a91 | CORRECT | DISCOVERABLE | 0 of 8 | 8 docs/adr/*.md, none with ^\d{3,5}[-_]. Visible in tree.
B6d3ff87a | CORRECT | NON-TRIVIAL | 30 of 328 | Within tolerance (M 327 vs 328).
B7772a9dc | CORRECT | NON-TRIVIAL | 4 of 8 | log/slog (stdlib, not in go.mod) in billing-reconciliation, canary, moderation, status.
B7aab94d3 | CORRECT | NON-TRIVIAL | 257 of 475 | Within 2% (stated 255 of 474).
B7c14ecd9 | WRONG | - | 27 of 111 | Network-call files (bare fetch(, axios, http(s).request/get, got(; comments stripped) 111 (120 unstripped), 27 with timeout/AbortSignal; stated 24 of 103.
B7d3bfaff | CORRECT | DISCOVERABLE | 5 of 8 | Status heading/line in character-knowledge, character-management-layout, deferred-moderation, lore, moderator-role; the ADRs themselves show it.
B7e54f899 | CORRECT | DISCOVERABLE | 36 of 52 | 52 TS/JS non-test, non-support files under e2e/ (fixtures/ and fake-oidc-idp.ts excluded); kebab by stem before first dot.
B7f613a42 | WRONG | - | 2160 of 2646 | 2646 test files (TS/JS + Go); stated 1622 of 2104.
B8150a1d2 | CORRECT | DISCOVERABLE | 4 of 8 | prometheus/client_golang in the 4 Go services' go.mod/imports.
B876542d7 | CORRECT | NON-TRIVIAL | 3 of 8 | '.', collab-server, collab-shared contain tx boundaries (literal BEGIN/COMMIT, .transaction(, BEGIN; in .sql).
B8e57be51 | CORRECT | DISCOVERABLE | 4 of 8 | prom-client in ., collab-materializer, collab-server, collab-shared manifests/imports.
B8ea899aa | WRONG | - | 57 of 62 | 62 feature dirs (36 presentation features omitted from stated M 26).
B8f9efc48 | WRONG | - | 0 of 1137 | Property true but M is 1137 presentation files, stated 227.
B9a5a0dad | CORRECT | DISCOVERABLE | 18 of 22 | Exact; *UseCase.ts file names.
B9b175c7a | CORRECT | DISCOVERABLE | 1 of 5 | 5 JS manifests (root, lawsuite, collab-materializer, collab-server, collab-shared); only collab-shared has main/types.
B9b7bcf82 | CORRECT | DISCOVERABLE | 0 of 475 | Within tolerance; the root app's manifest does not depend on any services/* package (only comments mention them).
B9f4fb94b | CORRECT | DISCOVERABLE | 1 of 8 | openid-client only in root manifest/imports.
B9fceef2a | WRONG | - | 31 of 119 | Network files (111, stripped) plus files importing a DB library and calling .query = 119; 31 reference timeout; stated 27 of 111.
Ba1612313 | WRONG | - | 1 of 7 | Same tx-file set as B48e18b6e; M 7 not 5.
Ba5a996a0 | CORRECT | DISCOVERABLE | 28 of 33 | Exact; exceptions copy, index, narration, theme, (+1).
Bb0668254 | CORRECT | DISCOVERABLE | 113 of 164 | Exact; infrastructure/repositories/*Repository.ts names.
Bb1fd1984 | WRONG | - | 2332 of 2608 | vitest importers 2332 of 2608 TS/JS test files; stated 1634 of 1948.
Bb69dc591 | CORRECT | NON-TRIVIAL | 53 of 328 | Within tolerance (M 327 vs 328).
Bc56984bf | CORRECT | DISCOVERABLE | 1 of 8 | Only root has AGENTS.md/CLAUDE.md.
Be0b5777d | WRONG | - | 1 of 7 | Same tx-file set; M 7 not 5.
Be3c54896 | CORRECT | DISCOVERABLE | 0 of 618 | Exact; root manifest has no services/* dependency.
Be562b4db | CORRECT | DISCOVERABLE | 29 of 139 | Within tolerance (138 vs 139); AGENTS.md: "Repositories consumed via interface ... never concrete class."
Bf09e8ced | WRONG | - | 249 of 3473 | Non-test TS/JS files 3473, console callers 249; stated 220 of 2471.
Bf4bcc584 | WRONG | - | 196 of 2646 | Integration-marked tests 196 of 2646; stated 191 of 2104.
Bf710fa05 | WRONG | - | 5 of 6 | docker-publish.yml runs no test command; stated "All ... (5 of 5)".
B35ad40d3 | PATTERN FAITHFUL | - | 12/24, 12/12, 20/22 | Use-case classes: all three tokens recount exactly (package-relative app-layer roles, static methods public); thresholds 50/70/70 match the appendix signature; no quantifier words; nothing beyond signals.
Bcd93aeb9 | PATTERN UNFAITHFUL | - | 6/8; 7; 3 | Multiple deployable services: deploy token 6 of 8 recounts (root, canary, collab-materializer, collab-server, moderation, status). Failing tokens: "container image build files detected (1...)", 7 Dockerfiles; "multi-service orchestration files detected (1...)", 3 compose files (deploy/docker-compose.yml 7 services, deploy/docker-compose.test.yml 4, docker-compose.dev.yml 4). Thresholds match the appendix.

Sentence totals: CORRECT 33 (NON-TRIVIAL 10, DISCOVERABLE 23, VACUOUS 0), WRONG 27, UNVERIFIABLE 0; P = 33/60 = 55.0%. Patterns: 1 of 2 FAITHFUL.
Rule rediscovery (V7) applies to knowhow only: not applicable here.

## Section 2: pattern TRUTH (opened truth-table-v1.md only after Section 1 was written)

truth-table-v1.md sha256 5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77 (matches the "M5 gate FROZEN" decision-log entry).

blindId | published label | table verdict | truth score
---|---|---|---
B35ad40d3 | Use-case classes | no ("application layer is custom hooks ... not single-method interactor classes") | WRONG (no). Note: the 12 *UseCase classes with execute() exist (src/application/email, src/application/staff), but the owner-proxy table rules the repo-level label 'no'.
Bcd93aeb9 | Multiple deployable services | yes | CORRECT (yes); faithfulness still fails on the two "(1)" tokens.

Truth precision (chaptered): 1 of 2 published labels correct (50%). Recall (reported, not gated): table 'yes' labels = layered, hexagonal, clean-onion, multi-deployable, repository, strategy-adapter; published 1 of 6 (multi-deployable). 'partial' labels (modular-monolith, plugin-microkernel, vertical-slice) not published.
