# Blind judge: quack (gate M5, rubric v4)

Agent-assessed 2026-12-19; owner may overrule.

Checkout: /home/andy/projects/quack HEAD ff4a2cdbf2c24796b7f6ec25a7880b6e4aee14b0 (clean, read-only). Input: run/blind-quack.json (61 items: 60 sentences, 1 pattern). Recount scripts: judge/quack-scratch/lib.py (outside the checkout). No extractor source, harness map, universe file or truth table was opened before this section was written.

## Rubric hashes (verified before scoring; all match the decision log)

- rubric-v4-addendum.md e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850
- rubric-knowhow.md ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2
- rubric-holdout.md 6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b
- rubric-v2-addendum.md 6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef
- rubric-v3-addendum.md aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4

## Judge conventions (fixed before scoring; V2 "resolve against the claim" applied)

- Test file = the appendix TEST_NAME regex (135 files). Non-test source = .ts/.tsx/.js/.jsx/.mjs/.cjs/.go/.py that is not a test file and not under a tests/, test/ or __tests__/ directory (302 files).
- quack is polyglot (TS/JS, Go, Python). A unit that names no language ("source files in 'X' directories", "classes", "non-test source files") is read over every language. The TS/JS-only count is given as "lenient" where it differs.
- "packages": manifest-rooted dirs (package.json, go.mod, pyproject.toml) give 12. forge/ (top-level service with requirements.txt, AGENTS.md, migrations, __init__.py, peer of scribe/schedule) is a reasonable package reading too, which gives at least 13. Package sentences whose truth depends on that are scored WRONG under the rule; the manifest-only count is the "lenient" count.
- Tolerance: exact for counts up to 20, 2 percent above.

## Judgments

blindId | verdict | value | N M recount | justification
--- | --- | --- | --- | ---
B01922e84 | WRONG | - | 6 14 | 'domain' dirs include scribe/domain/*.py (8, snake_case); only the 6 TS files are pascal. Lenient TS-only 6 6.
B06fd9f43 | CORRECT | VACUOUS | 0 5 | quack/apps/web/src/app: all 5 non-test files import next/react/zod/sonner.
B0d2b3b55 | WRONG | - | 58 58 | git ls-files gives 58 files directly in migrations/ dirs (14 dirs; e.g. signal/*-worker/migrations), not 44. All numeric-prefixed.
B10c21b7b | CORRECT | DISCOVERABLE | 1 10 | Tx files: forge/validate.py, schedule/internal/store/{engagement,videos}.go, 7 signal/*/store.py (conn.transaction()/pool.Begin). One in enrichment/.
B149ff95e | WRONG | - | 0 146 | "classes" read over the repo: 13 TS classes plus 133 Python classes. Lenient TS-only 0 13.
B177ebe52 | WRONG | - | 3 27 | 'infrastructure' dirs include scribe/infrastructure (22 .py, all but __init__ import stdlib or third party). Lenient TS-only 2 5.
B1be798ed | WRONG | - | 11 14 | 11 Dockerfiles (signal/Dockerfile.migrate matches the appendix regex): 14 FROM refs; alpine:latest x3 (schedule, signal, Dockerfile.migrate) are not explicit versions.
B1e2b66a2 | WRONG | - | 6 135 | forge/test/test_tts_integration.py also has the integration marker in its file name.
B22668f01 | CORRECT | DISCOVERABLE | 1 10 | signal/scoring-worker/store.py; same 10-file set.
B24e4850c | WRONG | - | 30 58 | 58 SQL migration files; 30 contain no DROP/TRUNCATE (all .down files except 2 contain DROP; 2 drizzle .sql have none).
B2c704b54 | CORRECT | DISCOVERABLE | 63 63 | Edges between different layer dirs inside a package (quack/packages/core TS + scribe Python), outermost layer segment: 63, all inward. Restated: quack/docs/rules/architecture.md:7 and scribe/docs/rules/rule-architecture.md:11 "Dependencies point inward only".
B2c859878 | WRONG | - | 8 8 | "package-root directories" read as the package root dir: 8 TS/JS files (vite.config.ts, next.config.ts, ...), none with capitals. The 18 of 20 only holds if pkg/src counts as root.
B2ea8a99f | CORRECT | DISCOVERABLE | 128 135 | 135 test files minus 6 integration and 1 e2e = 128; within 2 percent of 129. Shown by file and dir names.
B2ec7d633 | CORRECT | VACUOUS | 0 10 | cmd dirs: signal 6, schedule 2, publish 2 non-test main.go; no validation import.
B2f14d9c9 | WRONG | - | 1 13 | pydantic only in scribe/infrastructure. M is 13 with forge as a package. Lenient (manifest packages) 1 12 CORRECT/DISCOVERABLE.
B322d9f3e | CORRECT | VACUOUS | 0 14 | 6 TS + 8 scribe/domain .py; none import pydantic or another listed library.
B36d74486 | WRONG | - | 4 5 | "workspace packages" = quack/pnpm-workspace.yaml members (apps/*, packages/*): 5; ai, core, i18n, ui declare exports. dashboard and forge/render are in no workspace.
B3e69d9a4 | WRONG | - | 3 13 | forge/validate.py also has conn.transaction(). Lenient 2 12 (schedule, signal) CORRECT/NON-TRIVIAL.
B3e927729 | WRONG | - | 7 135 | Read as "use the unittest framework": 7 files `import unittest`; the other 39 only take mocks from unittest.mock in pytest tests. Literal import count 46 135.
B40d8ab06 | WRONG | - | 25 135 | vitest: 16 dashboard + 6 apps/web + 3 packages/core test files = 25 (1 off from 24 is above 2 percent).
B4299b541 | CORRECT | DISCOVERABLE | 1 135 | scribe/tests/e2e/test_worker_loop.py only.
B4447dd3e | WRONG | - | 5 5 | Non-test CREATE TABLE: publish, quack/packages/core (drizzle/migrations), schedule, scribe, signal; each keeps them in a migrations dir of the package (4 5 if signal/*/migrations is not "of the package"). Never 2.
B49d9e3f1 | WRONG | - | 7 13 | forge/AGENTS.md also. Lenient 6 12 (dashboard, publish, quack, schedule, scribe, signal) CORRECT/DISCOVERABLE.
B4b61657a | WRONG | - | 0 27 | M includes the 22 scribe/infrastructure .py. Lenient 0 5.
B4f6a9a1d | CORRECT | DISCOVERABLE | 1 10 | signal/tiktok-worker/store.py.
B534dedd2 | CORRECT | DISCOVERABLE | 2 10 | schedule/internal/store/engagement.go, videos.go.
B62787982 | WRONG | - | 2 11 | USER non-root last: schedule, signal. Dockerfile.migrate makes M 11.
B644b36bb | CORRECT | DISCOVERABLE | 11 11 | quack/packages/ui/src/inputs: 11 PascalCase .tsx.
B6ee8e6b1 | CORRECT | DISCOVERABLE | 77 135 | import pytest in 77; M 135 within 2 percent of 134. pytest is in scribe/requirements.txt.
B718a3b74 | WRONG | - | 3 11 | Multi-stage: schedule, scribe, signal; M 11 with Dockerfile.migrate.
B7257279e | WRONG | - | 2 13 | forge/metrics.py imports prometheus_client too. Lenient 1 12 CORRECT/DISCOVERABLE (scribe/requirements.txt).
B78398eb7 | WRONG | - | 2 12 | Python error classes count: scribe/domain/exceptions.py (forge/errors.py too with forge as a package, 3 13). Lenient TS-only 1 8 (dashboard ApiError).
B7b462443 | WRONG | - | 6 9 | scribe/application .py import typing/logging/etc. Lenient TS-only 5 5.
B7be33287 | WRONG | - | 2 41 | M includes Python classes: 30 non-test `def __init__(self, x...)`. Lenient TS-only 2 11.
B7f41f5b7 | CORRECT | DISCOVERABLE | 16 16 | dashboard/src/components 12 + forge/render/src/components 4, all PascalCase.
B83e0d892 | WRONG | - | 2 13 | core and scribe have domain+infrastructure; forge as a package makes M 13. Lenient 2 12 CORRECT/DISCOVERABLE.
B884ae031 | WRONG | - | 0 9 | M includes 4 scribe/application .py. Lenient 0 5.
B89fa03f6 | CORRECT | DISCOVERABLE | 1 10 | signal/embedding-consumer/store.py.
B8a4901cb | UNFAITHFUL | - | see tokens | Signals and thresholds match the appendix signature, and there are no forbidden words. Token 1 "3 of 12": recount 3 13 (repo root owns forge/ source). Token 2 "container image build files (1)": recount 11. Token 3 "orchestration files (1)": 4 multi-service compose files (docker-compose.pipeline.yml 2, quack 2, scribe 2, signal 14 services). Fails on tokens 2 and 3 even under the lenient package reading.
B8deacaed | CORRECT | VACUOUS | 0 11 | ui/src/inputs .tsx; none.
B8f2a90fb | WRONG | - | 13 ~136 | Python files declaring exactly one class (50) are in the unit. Lenient TS-only 13 86 (86 within 2 percent of 85).
B96d53b1a | WRONG | - | 4 4 | forge/render only assigns process.env.TMPDIR/HOME (writes, not reads). Env-reading packages: publish, schedule, signal, core (core has drizzle.config.ts). Never 3 5.
Ba069c087 | CORRECT | DISCOVERABLE | 1 10 | signal/political-detector/store.py.
Babb67331 | CORRECT | DISCOVERABLE | 26 26 | ui/src/landing 26 PascalCase .tsx.
Baca0c09a | CORRECT | VACUOUS | 0 9 | 5 TS + 4 scribe/application .py; none.
Bad7c376e | CORRECT | DISCOVERABLE | 1 10 | signal/google-trends-worker/store.py.
Baef6ac1e | WRONG | - | 3 13 | Dockerfile with CMD/ENTRYPOINT: schedule, scribe, signal. The root (or forge) owns forge/*.py source, so M 13. Lenient 3 12.
Bb3b9c05b | WRONG | - | 1 13 | zod only in quack/apps/web; M 13 with forge. Lenient 1 12 CORRECT/DISCOVERABLE.
Bb5bd76d6 | WRONG | - | 3 13 | log/slog in publish (5 files), schedule (4), signal (20); M 13 with forge. Lenient 3 12 CORRECT/NON-TRIVIAL (stdlib import, not restated in any AGENTS.md or rules doc).
Bbf189734 | CORRECT | DISCOVERABLE | 6 6 | ui/src/navigation 6 PascalCase.
Bc9a4db38 | WRONG | - | 3 5 | quack/packages/ai/src/index.ts is only `export {};` (an empty export, not a re-export); core, i18n, ui are re-export only; forge/render/src/index.jsx is not. Lenient 4 5.
Bd16cf86d | CORRECT | DISCOVERABLE | 9 9 | ui/src/auth 9 PascalCase.
Bd6febb96 | WRONG | - | 1 302 | "non-test source files" over all languages is 302; only forge/render/src/fonts.js calls console.*. Lenient TS/JS 1 142.
Bdebdac41 | WRONG | - | 126 138 | Literal reads (os.environ.get/os.getenv/os.Getenv/process.env reads): 138. 126 are in config.py/config.go (forge/config.py alone has 44). forge Python is missing from the claim, and render.mjs counts 2 assignments as reads.
Be18e1330 | CORRECT | DISCOVERABLE | 1 10 | signal/niche-classifier/store.py.
Be57c2e3d | CORRECT | VACUOUS | 0 26 | ui/src/landing; none.
Bef880a15 | WRONG | - | 35 286 | N 35 is exact. Read with __init__.py as Python index files, M is 286 (2.4 percent off). With only index.* files excluded, M is 297 (within tolerance).
Bf54b4b22 | CORRECT | DISCOVERABLE | 3 5 | waitlist.ts and route.ts import @quack/core; page.tsx imports @quack/ui. apps/web/package.json declares both.
Bf7fb4cae | CORRECT | VACUOUS | 0 16 | components dirs; none.
Bfcc2d6f2 | WRONG | - | 8 14 | scribe/domain .py import dataclasses/typing/logging (only __init__ and exceptions.py import nothing). Lenient TS-only 6 6.
Bffb8f232 | CORRECT | DISCOVERABLE | 15 135 | 15 dashboard tests import @testing-library/react; listed in dashboard/package.json.

## Counts (strict, as scored)

- Sentences: 60. CORRECT 26, WRONG 34, UNVERIFIABLE 0. P = 26/60 = 43.3 percent.
- Value labels (CORRECT only): NON-TRIVIAL 0, DISCOVERABLE 19, VACUOUS 7.
- Pattern lines: 1. Faithfulness 0 of 1 FAITHFUL (B8a4901cb UNFAITHFUL).
- Lenient view (manifest-only packages, TS/JS-only scope for the TS/JS modules, literal unittest import, index.* only, root-with-direct-source, empty export counted), for the owner only. These 22 move to CORRECT: B01922e84, B149ff95e, B177ebe52, B2f14d9c9, B3e69d9a4, B3e927729, B49d9e3f1, B4b61657a, B7257279e, B78398eb7, B7b462443, B7be33287, B83e0d892, B884ae031, Bb3b9c05b, Bb5bd76d6, B8f2a90fb, Bd6febb96, Bfcc2d6f2, Baef6ac1e, Bc9a4db38, Bef880a15. Lenient NON-TRIVIAL would be 3 (B3e69d9a4, Bb5bd76d6, B3e927729). Lenient CORRECT would be 48 of 60 (80.0 percent). Still WRONG under every reading: B0d2b3b55, B24e4850c, B1be798ed, B62787982, B718a3b74, B1e2b66a2, B40d8ab06, B4447dd3e, B36d74486, B96d53b1a, Bdebdac41, B2c859878 (12). The pattern line stays UNFAITHFUL under the lenient view (tokens 2 and 3).

## Pattern truth (written after all judgments above; truth table opened only now)
Source: scratchpad p7/truth-table.md, section "Ground truth: quack". Opened only after every judgment above was written.

blindId | published label | table verdict | truth score
--- | --- | --- | ---
B8a4901cb | Multiple deployable services (multi-deployable) | yes | yes (correct; precision 1 of 1)

Truth precision for quack: 1 of 1 published labels are correct. Faithfulness is still UNFAITHFUL: the label is true, but its printed counts are not.
Recall, reported and not gated: the table says yes to 7 labels that were not published: layered, hexagonal, clean-onion, repository, strategy-adapter, decorator-wrapper, use-case-classes. The partial labels (package-per-module, plugin-microkernel, vertical-slice) are not counted toward recall.
