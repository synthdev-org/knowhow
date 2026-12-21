# Blind judgments: VoiceStudio (gate M5, rubric v4)

Agent-assessed 2026-12-19; owner may overrule.

- Judge: blind judge agent (Opus tier), separate from the extractor builders. Inputs: `/tmp/claude-1000/s/436470015581/scratchpad/p7/run/blind-VoiceStudio.json` (32 items, all `sentence`, 0 pattern lines), the frozen rubric, and the read-only checkout `/home/andy/projects/VoiceStudio`. HEAD: `08a1592e3cb9b4c36beef5fa3185ec2313bb1fea`, clean working tree. I did not read the extractor source, harness maps, universe files, truth files or the truth table before writing section 1.
- sha256 check (`sha256sum packages/conventions/test-fixtures/m2-rubrics/*`), all match the decision log:
  - rubric-v4-addendum `e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850`
  - rubric-knowhow `ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2`
  - rubric-holdout `6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b`
  - v2 `6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef`
  - v3 `aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4`
- Recount scripts: `/tmp/claude-1000/s/436470015581/scratchpad/p7/judge/vs/` (base.py, deps.py). The file set is `git ls-files`. Test files match the appendix TEST_NAME regex. "Non-test source" leaves out test-named files and non-test-named helpers inside `test/` or `tests/` directories (for example `electron/tests/*.mjs` smoke scripts and `electron/src/shared/test/visual/*`).
- **Scoping decision (V2 ambiguity rule, agent-assessed; owner may overrule).** VoiceStudio is about 40 percent Python: 1004 `.py` files, and 304 of 1391 non-test source files are under `backend/`. Some sentences have units that a reader would take to include Python, but the stated M counts only TS/JS. These are "classes", "error classes (... a base whose name ends in Error or Exception)", "source files declaring exactly one class", "non-test source files", "files that make network calls" and "literal environment-variable reads". I scored these as a **mis-scoped unit (WRONG)**. The sentence text does not carry the appendix's per-module `languages:` list, so under V2 the ambiguity goes against the claim. Under the other reading, where the appendix language list binds, 4 verdicts flip to CORRECT: B1c90ccd2, B453db190, B42ec8ad3, Bf25d6a9a. The justifications give both counts.

## Section 1: sentence judgments (written before any truth/harness file was opened)

blindId | verdict | value | N M recount | justification
---|---|---|---|---
B03fab19c | CORRECT | DISCOVERABLE | 0 of 495 (503 incl. 8 helpers in `shared/test/`) | `git grep` finds no import of zod/joi/yup/ajv/valibot/io-ts/typebox/class-validator anywhere, and none is in either manifest. M is within 2 percent of 493. The manifest shows there is no validation library.
B09bbde44 | WRONG | - | >=3 of 10 | `ci.yml:135`, `electron-build.yml:97` and `electron-release.yml:144` run `bun run check:electron`, which is `bun run --cwd electron typecheck && ...` (root package.json:19, electron typecheck = `tsc --noEmit`). So "No CI workflow files run a lint or typecheck command" is false.
B11d40584 | WRONG | - | 56 of 879 TS/JS; M of about 1183 with Python non-test source | N is exact. M counts only TS/JS, but the unit "non-test source files" in this repo includes the Python backend, and the library-use module covers python. Mis-scoped unit. A TS/JS-only recount would match: 56 of 879.
B1c90ccd2 | WRONG | - | TS/JS 15 of 81; with Python 20 of 145 | The unit "source files declaring exactly one class or interface" includes the 64 Python files that declare exactly one top-level class (5 of them have a matching name). Mis-scoped. The TS/JS-only recount is exact (15 of 81): CORRECT under the language-list reading, value NON-TRIVIAL.
B20f7e54d | CORRECT | DISCOVERABLE | 329 of 1178 | Non-test, non-generated source, excluding index.*, with a same-stem test file in the same directory. This is within tolerance. The convention is restated in docs/STRUCTURE.md:170,182 ("Co-located with the component under test", "next to the component").
B21b325b5 | WRONG | - | 4 to 6 of 10 depending on reading | The test-running files are ci.yml (pytest, node --test), install-smoke.yml (node --test), electron-build.yml and electron-release.yml (`check:electron` runs `electron test`). evals.yml (`tests/evals/run_evals.py`) and cosyvoice-dependencies.yml (an import smoke) can also be read as test runs. The counted set is also visibly wrong: docker.yml only uses the shell `test` builtin and is shown as satisfying, while electron-build.yml is listed as an exception. Under the ambiguity rule, the reading with evals gives N=5. Wrong count.
B21e373a9 | CORRECT | NON-TRIVIAL | 10 of 10 | Every workflow has a `permissions:` key (grep counts 1,1,1,1,1,1,2,1,1,3). This needs reading the content. It is not stated in CLAUDE.md, AGENTS.md, CONTRIBUTING or docs, and it is not true of an arbitrary repo.
B2f7a53b8 | CORRECT | NON-TRIVIAL | 2 of 75 | 75 `uses:` lines across the 10 workflows (one commented-out line is excluded). Only the two `dtolnay/rust-toolchain@6bed0761...` refs are 40-hex SHAs. No `.github/actions` directory exists. Not documented.
B2f99af96 | WRONG | - | 3 of 5 | The real Status sections are in SPIKE-01-gguf.md:6, SPIKE-02-singing.md:6 and inbound-node-mode.md:3. apprun-strategy.md has no Status section: its `Status:` lines (55, 76) describe rejected strategy options A and D. SPIKE-01-gguf-research.md has none. 3 of 5 is 60 percent, which gives "Some". "Most (4 of 5)" overstates.
B3ff3b63a | WRONG | - | about 26 to 28 third-party modules, 13 to 15 single-role | The counted modules evidently include the tsconfig path aliases `@shared/api`, `@shared/components`, `@shared/config` and `@shared/utils` (tsconfig.web.json:23 `"@shared/*": ["./src/shared/*"]`). Those are local code, not third-party modules. With aliases included I get 30 to 32 of which 17 to 19 are single-role. Without them I get 26 to 28 and 13 to 15. Not 33 and 17. The "directory role" is also not defined for a reader.
B42ec8ad3 | WRONG | - | TS/JS 0 of 9; with Python 0 of about 89 | The 9 TS/JS error classes are confirmed, and none is in an errors or exceptions file. But the unit text ("a base whose name ends in ... Exception") also covers about 80 Python exception classes (`git grep` class X(...Error/Exception)). M is mis-scoped. Under the TS/JS reading: CORRECT, NON-TRIVIAL.
B453db190 | WRONG | - | TS 3 of 12; with Python, hundreds of `__init__` classes | The TS recount is exact: CaptureSession(Output), DubAsrModelMissingError(AsrModelMissing), ApiError(ApiErrorPayload) of 12 classes with constructor parameters. The unit "classes with a constructor parameter" in this repo also includes JS and Python classes. Mis-scoped. Under the TS reading: CORRECT, NON-TRIVIAL.
B56a70cab | WRONG | - | 284 of 1133 | `@testing-library/*` is imported by 284 test files. 274 is 3.5 percent off, which is outside the 2 percent tolerance. M=1114 also drops 19 test files that the appendix TEST_NAME regex matches (the sibling sentence B708b946c uses M=1133).
B56e9a599 | CORRECT | DISCOVERABLE | 8 of 1133 | The 8 `shared/test/visual/*.visual.spec.ts` files import playwright. M is within 2 percent. Playwright is named in docs/STRUCTURE.md.
B59093827 | WRONG | - | Python: 55 non-test files using httpx/requests/aiohttp/urllib, 48 referencing a timeout; TS/JS about 17 to 23 | The unit "non-test source files that make network calls" includes the Python backend's HTTP clients. Mis-scoped (17 versus 70 or more). Even the TS/JS-only set does not reproduce cleanly. A naive regex gives 23 and 16, which includes comment mentions and the `fetch(request){}` method definitions in deploy/install-worker/worker.mjs and infra/install-redirect/worker.js. donation-goal.tsx passes `signal` in shorthand form.
B6850fdec | CORRECT | NON-TRIVIAL | 40 of 1133 | Python test files with `import unittest` or `from unittest... import`: exactly 40. M is within tolerance. Not restated in the docs, and it needs reading content.
B6d3a81d1 | CORRECT | DISCOVERABLE | 0 of 40 | 40 source files under electron/src/main (including env.d.ts). No validation library exists in the repo.
B708b946c | CORRECT | DISCOVERABLE | 1 of 1133 | Only `dubMultiLangWorkflow.integration.test.jsx` has an integration marker. The `features/integrations/` directory is a feature name, not a marker. File names show this.
B7eea5d1f | CORRECT | DISCOVERABLE | 0 of 5 | docs/adr has SPIKE-01-gguf-research, SPIKE-01-gguf, SPIKE-02-singing, apprun-strategy and inbound-node-mode. None starts with digits. The file tree shows this.
B8a67ebc4 | CORRECT | DISCOVERABLE | 0 of 323 | 325 renderer files minus 2 `renderer/src/test/` helpers. No validation library is imported.
Bb003706f | WRONG | - | 521 of 1133 | 521 test files import from "vitest". 502 is 3.6 percent off, outside the 2 percent tolerance. 19 vitest test files that match the appendix TEST_NAME regex are missing from both N and M.
Bb8fe93ac | CORRECT | DISCOVERABLE | 5 of 9 | The renderer classes are ErrorBoundary, StudioAudioLoader, StudioVideoLoader, DubAsrModelMissingError, LiveDictation, WorkflowValidationError, ApiError, IncompleteTaskStreamError and StreamingPreviewError. 5 end in Error. Class names show this.
Bca2eea9b | CORRECT | DISCOVERABLE | 461 of 1133 | 461 Python test files import pytest. pytest is named in CONTRIBUTING.md:136 and docs/STRUCTURE.md.
Bda1a978c | CORRECT | DISCOVERABLE | 4 of 6 | The shared classes are AuthSessionError, ApiError, TtsGenerationBusyError, ErrorBoundary, TrackedAudioContext and StreamingPreviewError. 4 end in Error.
Bdaf5b72d | WRONG | - | same as B59093827 | Python HTTP-client files are outside M. Mis-scoped. 11 of 17 is not reproduced.
Be8288826 | CORRECT | DISCOVERABLE | 215 of 435 | Shared non-generated TS/JS: 215 PascalCase, 148 camelCase, 66 lower, 6 kebab. M is within tolerance. CONTRIBUTING.md:196 restates "PascalCase for components, camelCase for hooks and utils".
Be93f14fb | WRONG | - | 266 or 321 of 321 | Every renderer file is either hyphenated (266) or a single lower-case word (55: app.tsx, bridge.ts, alert.tsx ...). A single lower-case word is a valid kebab-case name (for example ls-lint's kebab-case). Under that reading the count is 321 of 321, "All". Ambiguity goes against the claim, and the exception list wrongly presents conforming files as violations.
Bef4ff678 | WRONG | - | N>0 | The listed "exceptions" `electron/electron-builder.config.mjs` (9 process.env reads) and `electron/electron.vite.config.ts` (10) are config files. Python config files (backend/core/config.py, backend/services/telephony/config.py) also read env, and there are 495 Python os.environ/getenv hits outside the unit's M. "No ... (0 of 72)" is false.
Bf04caa1d | WRONG | - | 1124 of 1133 by a literal marker reading | This template is not defined in the frozen appendix: test-layout lists only 3 templates. "(so they are unit tests by default)" states more than was measured. The count includes 8 playwright visual specs and smoke tests as "unit tests". Also tests/test_longform_e2e.py, tests/probe/test_probe_asr_e2e.py and 6 `*_contract.py` files carry e2e or contract markers in their file names but are counted as unmarked.
Bf25d6a9a | WRONG | - | TS/JS 0 of 9; with Python N>=7 | All 9 TS/JS error classes extend Error directly. Python classes extend repo-declared bases: GatewayError (4), InboundConnectionError (2), EnrollmentStateError (1). Mis-scoped. Under the TS/JS reading: CORRECT, NON-TRIVIAL.
Bf4b96790 | WRONG | - | 34 or 39 of 39 | All 39 main files are hyphenated (34) or a single lower-case word (backend, index, ipc, protocol, updater). Same kebab ambiguity as Be93f14fb, read against the claim: 39 of 39.
Bf6350177 | WRONG | - | 7 of 7 (electron/) or 13 or more with scripts/ | Every one of the 7 electron/ root files is an all-lower-case name. The "exceptions" (electron-builder.config.mjs, native-helper-build.mjs ...) are lower-case. The scripts/ package root (it has its own manifest) adds 6 TS/JS and 22 Python files to M.

Rule-rediscovery table (V7): not applicable. VoiceStudio is not the knowhow rediscovery repo.

### Section 1 counts

- Scored: 32 sentences, 0 pattern lines.
- CORRECT 14, WRONG 18, UNVERIFIABLE 0. P = 14/32 = 43.8 percent.
- Value labels over CORRECT: NON-TRIVIAL 3 (B21e373a9, B2f7a53b8, B6850fdec), DISCOVERABLE 11, VACUOUS 0.
- Sensitivity (the appendix language list binds, owner may choose): CORRECT 18, WRONG 14, P 56.3 percent. The extra 4 are B1c90ccd2, B453db190, B42ec8ad3 and Bf25d6a9a, all NON-TRIVIAL, which gives NON-TRIVIAL 7.
- Pattern lines: none published for VoiceStudio. Faithfulness is 0 of 0 (nothing to score).

## Section 2: pattern truth (opened truth-table-v1.md only after section 1 was written)

No pattern line was published for VoiceStudio, so no published label needs a truth score (0 yes, 0 partial, 0 no, 0 not-applicable). Recall notes are below.

| label | table verdict | published | truth score |
|---|---|---|---|
| (none published) | - | - | - |

Recall (reported, not gated). The table says `yes` for plugin-microkernel, multi-deployable and strategy-adapter, and none of them was published: 0 of 3 recalled. The table says `partial` for layered, hexagonal and vertical-slice, and none was published. These are the Python ABC registries (TTSBackend, ASRBackend, LLMBackend) and the deploy topology. The TS-only `implementers` module and the TS/JS-only structure modules cannot see them. This is consistent with the language-scope finding in section 1.
