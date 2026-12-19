# Blind judge: VoiceStudio (gate M5 re-gate v2, rubric v5)

Agent-assessed 2026-12-19; owner may overrule. Judge: a separate blind-judge agent (Opus tier). Caveat from V9: every agent is from the same model family, so judge independence is procedural only.

## Verification before scoring (sha256sum output, quoted)

```
32ade42118839f750a77196b6dcbbbc675333cda9860716c6976871d6264ee13  rubric-v5-addendum.md   (expected 32ade421...6ee13: MATCH)
e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850  rubric-v4-addendum.md   (v5 header: MATCH)
aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4  rubric-v3-addendum.md   (V0: MATCH)
6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef  rubric-v2-addendum.md   (V0: MATCH)
ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2  rubric-knowhow.md       (V0: MATCH)
6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b  rubric-holdout.md       (V0: MATCH)
```

Runner line for this repo (run-log.txt): `"head":"08a1592e3cb9b4c36beef5fa3185ec2313bb1fea","dirty":false,"scorable":true,"truncated":false,...,"newFamilySentences":29,"sampled":false,"blind":29,"patternsPublished":0`. Checkout `git rev-parse HEAD` = `08a1592e3cb9b4c36beef5fa3185ec2313bb1fea` (same). Scorable; 29 sentences, 0 pattern lines.

Inputs used: blind-VoiceStudio.json, the rubric files, the VoiceStudio checkout (read-only). Not opened: harness-map-*, universe-*, profile.md, truth table (until section 2), any earlier judgment, packages/conventions/src.

Recount definitions used (from the V11 appendix where it defines them): test file = TEST_NAME regex (1133 tracked files match, none under NOT_A_TEST_DIR); source = git-tracked, non-test, non-generated file of the template's languages; files under tests/, test/, fixtures/ directories treated as test code. Where the appendix gives no definition, ambiguity is resolved against the claim (V2).

## Section 1: sentence judgments

blindId | verdict | value label | recount | justification
--- | --- | --- | --- | ---
B05992f07 | CORRECT | NON-TRIVIAL | 3 of 12 | 12 TS classes with a constructor parameter (test fake in renderer/src/test excluded); CaptureSession(Output), DubAsrModelMissingError(AsrModelMissing), renderer ApiError(ApiErrorPayload) take repo-declared interfaces.
B1e95b981 | CORRECT | DISCOVERABLE | 0 of 5 | docs/adr has 5 .md files (SPIKE-01-gguf-research, SPIKE-01-gguf, SPIKE-02-singing, apprun-strategy, inbound-node-mode); none has a 3-5 digit prefix; visible from file names.
B24c5194a | CORRECT | NON-TRIVIAL | 0 of 9 | 9 TS/JS error classes, all `extends Error` directly; none extends a repo-declared base.
B3583711e | WRONG | - | 15 of 26 | Third-party modules with >= 3 non-test source importers: 26, single-role 15. The extra one is @vitejs/plugin-react, imported by 4 vite config .ts files at the electron package root (non-test, non-generated TS source). Counts <= 20 must be exact.
B37d0bb6b | CORRECT | DISCOVERABLE | 1 of 1133 | Only electron/src/shared/test/dubMultiLangWorkflow.integration.test.jsx carries an integration marker; features/integrations/* tests are a feature name, not a test kind. Shown by names.
B3e64dec0 | CORRECT | DISCOVERABLE | 461 of 1133 | N exact; M 1133 vs 1114 is within 2 percent (1.7). pytest is declared in the manifest, so the fact is discoverable.
B3f7026a0 | WRONG | - | 12 of 13 | scripts/ has its own package.json (name omnivoice-promo-recorder, dependencies), so it is a package root: its root files add 6, and scripts/record_promo.js is snake_case. electron root has 7 kebab files. "All" fails under that reading.
B4489015f | WRONG | - | 329 of 1141 | No index definition in the appendix; Python __init__.py is a package index file. Excluding index.* and __init__.py (and test dirs) M = 1141 (claim 1175, 2.9 percent off). The claim's own exception list cites backend/api/__init__.py, showing __init__.py was counted as non-index.
B4ed79b9c | CORRECT | NON-TRIVIAL | 10 of 10 | All 10 .github/workflows/*.yml have a `permissions:` key; needs content of every workflow; not restated in docs.
B50e6403c | CORRECT | DISCOVERABLE | 8 of 1133 | 8 visual .spec.ts files import playwright/@playwright/test; M within 2 percent; playwright in root devDependencies.
B568e307a | WRONG | - | 3 of 10 | Running a test command: ci (pytest; `bun run check:electron` runs electron `test`), electron-build (check:electron, node tests/packaged-smoke.mjs, packaging-contract) and electron-release (check:electron, packaged smoke). docker only uses shell `test "$A" = "$B"` guards. The listed exception electron-build does run tests. install-smoke counted only under the reading that favours the claim.
B57fdca7d | CORRECT | NON-TRIVIAL | 4 of 6 | electron/src/shared classes: AuthSessionError, ApiError, TtsGenerationBusyError, StreamingPreviewError end in Error; ErrorBoundary, TrackedAudioContext do not.
B597974c5 | WRONG | - | 56 of 815 | N = 56 matches TS/JS non-test source outside test dirs, but that set has M = 815. Other readings: 141 of 917 (test-dir helpers included) or about 1186 files if Python source counts. No reading gives M = 877 within 2 percent.
B5cbfa57d | CORRECT | NON-TRIVIAL | 40 of 1133 | 40 Python test files import unittest; M within 2 percent. unittest is stdlib, not in a manifest, and mixed with pytest, so it needs content.
B63b2e242 | CORRECT | NON-TRIVIAL | 15 of 81 | 82 TS/JS files declare exactly one class/interface with 16 name matches; minus renderer/src/test/fake-event-source.ts (test support) = 15 of 81.
B64145bef | CORRECT | NON-TRIVIAL | 2 of 75 | 75 `uses:` references across 10 workflows; only the 2 dtolnay/rust-toolchain@6bed0761... refs are pinned to a 40-hex SHA.
B65e5e92a | CORRECT | DISCOVERABLE | 1124 of 1133 | Recount excludes also 2 e2e-named (test_longform_e2e.py, test_probe_asr_e2e.py) and 6 *_contract.py files; 1124 vs 1132 is within 2 percent, quantifier Most still holds. Shown by names.
B77e0bf91 | WRONG | - | 3 of 10 | ci.yml, electron-build.yml and electron-release.yml run `bun run check:electron`, which runs electron `typecheck` (tsc --noEmit). The step is named "Electron typecheck, tests and production contract". "No" is false.
B82a6896b | WRONG | - | 284 of 1133 | 284 test files import @testing-library/* (claim 274, 3.6 percent off). The run appears to drop 19 sensitive-named test files from "test files" without saying so.
B85ad98c7 | WRONG | - | 16 of 23 (files) / package reading far larger | Files calling fetch/HTTP client: 23 (21 in electron), 16 reference timeout/AbortSignal/signal:. Under the package reading ("files in packages that make network calls") M is the whole electron package (about 800). Neither gives 11 of 16.
B96d0ae52 | CORRECT | DISCOVERABLE | 321 of 321 | electron/src/renderer non-test TS/JS outside its test dir: 321, all kebab-case (with the 2 test-dir files, 323 of 323, within tolerance).
B989d40d6 | CORRECT | DISCOVERABLE | 39 of 39 | electron/src/main: 39 non-test TS/JS files, all kebab-case.
Ba1deec08 | WRONG | - | 23 of 77 (TS/JS) / 53 of 445 (with Python) | electron/electron.vite.config.ts (12 reads), electron-builder.config.mjs (9) and vite.web.config.ts (2) are config files. With Python (in the module's languages), backend/core/config.py (16) and routers/settings.py (9) add more. "No ... (0 of 72)" is false. Two of the listed "exceptions" are themselves *.config.* files.
Ba443caae | CORRECT | DISCOVERABLE | 0 of 9 | None of the 9 TS/JS error classes is in an errors/exceptions file. No TS/JS errors.* or exceptions.* file exists, so the tree shows it (the only errors file is backend/worker/errors.py, which is Python).
Bb030d5b6 | WRONG | - | 3 of 5 | Status for the ADR itself: SPIKE-01-gguf, SPIKE-02-singing, inbound-node-mode. apprun-strategy.md's `Status:` lines (lines 55, 76) rate the strategies it considers, not the ADR. SPIKE-01-gguf-research's Status lines are inside template code blocks for other files. 3 of 5 renders "Some", not "Most".
Bb20dfce5 | WRONG | - | 521 of 1133 | 521 test files import vitest (claim 502, 3.8 percent off). The 19-file gap matches exactly the 19 JS test files with sensitive-looking names (auth/token/secret/license/session/key...), all of which import vitest. That is an unstated exclusion from "test files".
Bcd70294d | WRONG | - | 16 of 23 (files) / package reading far larger | Same population as B85ad98c7 (no DB library import + .query in TS/JS source). 23 files call fetch/HTTP client and 16 reference a timeout. Not 11 of 16 under either reading. It also repeats B85ad98c7's fact (same N, M and examples).
Bd4753952 | CORRECT | DISCOVERABLE | 215 of 435 | electron/src/shared non-test TS/JS outside its test dir: 435, 215 PascalCase (M within 2 percent). Restated by .github/CONTRIBUTING.md:196 ("PascalCase for components").
Bf60c654b | CORRECT | NON-TRIVIAL | 5 of 9 | electron/src/renderer classes (test fake excluded): 9, of which DubAsrModelMissingError, WorkflowValidationError, ApiError, IncompleteTaskStreamError, StreamingPreviewError end in Error.

Totals: 29 scored; CORRECT 17, WRONG 12, UNVERIFIABLE 0. P = 17/29 = 58.6 percent (pooled over every entry; per-entry pooling is the harness's job). Value labels on CORRECT sentences: NON-TRIVIAL 9, DISCOVERABLE 8, VACUOUS 0.

Pattern lines: none published (patternsPublished 0), so there is nothing to score for faithfulness. Rediscovery (V7) applies to knowhow only, so it is not applicable here.

Defect classes seen (general, for the builders; not patches):
- Unit silently narrowed: sensitive-named files dropped from "test files" in the framework sentences only (M 1114 here vs 1133 in the marker sentences).
- Index-file definition misses Python package __init__.py.
- CI command detection reads only literal tokens: it counts the shell `test` builtin as a test command, and misses tests and typechecks run through package scripts (`bun run check:electron`).
- Config-file detection misses `*.config.*` names and Python config modules.
- ADR Status detection matches any line starting `Status:` anywhere in the file.
- Network-resilience unit does not recount under the file or the package reading; there is also a duplicate fact (B85ad98c7 and Bcd70294d).
- Package roots miss a directory with its own package.json that is not in workspaces (scripts/).

## Section 2: pattern truth (written after Section 1 was complete; truth table opened only now)

truth-table-v1.md sha256 `5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77` (matches the value in the v5 header).

Published pattern labels for VoiceStudio: none (runner `patternsPublished: 0`). Truth precision: no published labels, so nothing enters the denominator (0 correct, 0 wrong).

Recall (reported, not gated): the table says `yes` for plugin-microkernel, multi-deployable and strategy-adapter, and none of the three was published (recall 0 of 3). It says `partial` for layered, hexagonal and vertical-slice; none was published. Note: the table's yes verdicts rest mainly on Python evidence (backend ABCs, engine registry, worker deploy). The implementers, package-topology and feature-slices modules are TS/JS only, so they cannot see the Python evidence.
