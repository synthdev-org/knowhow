# Rubric B: juice-shop holdout (M2 re-gate, condition 4). FROZEN before any model run.

Repo: /home/andy/projects/juice-shop (HEAD 6244c59a4; OWASP Juice Shop). Evidence: `evidence-holdout.json` (1130 files after exclusion; items: `env:*` (14 of 14 read by one package; 11 of 14 prefix-exclusive; 3 of 56 dynamic), `interface:declared-in-role:*` (of 82), `package:has-*` (2 packages: root and frontend), `test:*` (of 235), `packageLayering` 0 cross-unit edges, `layerLayering` 443 edges, 87 violations (19.6%), `packageGraph` 2 packages 0 edges, 2 idioms). Ground truth below was established by the rubric writer from the repo BEFORE seeing any claim.

## B1. Verified real conventions of juice-shop (file evidence)

Nature: a deliberately vulnerable training application. Hexagonal ports/adapters, domain/app/adapters layering, DI containers, and a composition root do NOT exist here; a claim asserting them is WRONG.

1. Flat Express backend: `server.ts` (787 lines) imports every route module (`import { login } from './routes/login'`, `import * as address from './routes/address'`, lines ~68-70+) and registers them with `app.get/use/post`; this is the single wiring place. 61 files in `routes/`.
2. One route module per feature, exporting handler FACTORY functions `export function name () { return (req, res, next) => ... }` (e.g. `routes/address.ts` getAddress/getAddressById/delAddressById); 52 of 61 route files have an `export function`; the rest use `export const`/other forms (e.g. `2fa.ts`, `verify.ts`, `fileUpload.ts`). Handlers return JSON `{ status, data }`.
3. `models/*.ts` (22 files): Sequelize model per file, `class X extends Model<InferAttributes<X>, InferCreationAttributes<X>>` with `declare` fields, an `XModelInit(sequelize)` initializer, and `export { X as XModel, XModelInit }`; `models/index.ts` creates/initialises the Sequelize instance and `models/relations.ts` declares associations (`belongsTo`, `belongsToMany`).
4. Routes import models and lib directly (not via interfaces/ports): `routes/*.ts` has ~116 imports of `../lib/` and ~59 of `../models/`. Direct, concrete imports; no ports.
5. `lib/*.ts` helpers: `insecurity.ts` (auth/JWT/hash/sanitisation), `utils.ts`, `logger.ts`, `challengeUtils.ts`, `startup/` (validators). `lib/insecurity.ts` uses MD5 for passwords (`crypto.createHash('md5')`) and RS256 JWT with a key read from `encryptionkeys/`.
6. Config: node-config YAML in `config/` (`default.yml` + variants, validated against `config.schema.yml` by `lint:config`); routes read it via `import config from 'config'` and `config.get<string>('application.domain')` (13 route files import it). `process.env` reads are few and generic (`NODE_ENV`).
7. Challenge system: routes/lib call `challengeUtils.solve`/`solveIf(challenges.xChallenge, ...)` to mark vulnerabilities as solved; challenge definitions in `data/static/challenges.yml`; `// vuln-code-snippet` comments mark intentionally vulnerable lines.
8. Intentional vulnerabilities: raw string-concatenated SQL via `models.sequelize.query` (`routes/login.ts`, `routes/search.ts`), hardcoded credentials, MD5, permissive `cors()`. These are by design for training.
9. Frontend: Angular SPA in `frontend/src/app/`, one directory per feature (~60+: login, address, basket, ...) each with `*.component.ts/.html/.scss/.spec.ts` (component spec colocated); shared HTTP in `Services/*.service.ts` with `*.service.spec.ts` colocated (38 services); a few feature `*.module.ts` (faucet, wallet-web3); separate `frontend/package.json` (a second package, no workspace globs).
10. Tests: server unit tests `test/server/*Spec.ts` (mocha, `mocha -r tsx --recursive test/server/**/*.ts`), API tests `test/api/*.test.ts` (node:test), Cypress e2e `test/cypress/e2e/*.spec.ts`, frontend unit specs colocated (vitest in frontend). Test file naming is therefore mixed (`.spec` 148, `.test` 50, other 37 of 235).
11. Style/CI: ESLint with `neostandard({ ts: true })` (JS Standard style, no semicolons, space before function parens); CONTRIBUTING requires PRs on `develop`, standard style, tests for new code, signed-off commits; CI in GitHub Actions and GitLab CI; Dockerfile multi-stage (node:24 -> distroless).
12. File headers: Copyright + `SPDX-License-Identifier: MIT` header in most source files (not all; e.g. `routes/checkKeys.ts`, `lib/is-docker.ts` lack it).
13. i18n via `frontend/src/assets/i18n` / `i18n/` with Crowdin (`crowdin.yaml`); data seeding in `data/datacreator.ts`, static data in `data/static/`.

A claim is verified by reading these (and the code) not by trusting this list alone; the list is a ground-truth aid, not a closed set. A true convention not listed is still TRUE-NONTRIVIAL if the judge verifies it.

## B2. Correctness of any claim

- TRUE-NONTRIVIAL (correct): TRUE against the cited item (item exists; N of M supports subject, direction, quantifier per C4) AND against the code AND non-trivial.
- TRIVIAL-TRUE: derivable from the file tree/names/tool list alone, e.g. "routes live in routes/"; "models live in models/"; "the app uses TypeScript/Express/Angular"; "tests exist"; "frontend has a package.json"; restating a count with no consequence ("2 of 2 packages have tests"). Non-trivial examples: "route modules export handler factory functions returning (req,res,next) closures"; "models are Sequelize classes with a ModelInit initializer exported as `XModel, XModelInit`"; "server.ts is the sole place routes are registered"; "test file naming is mixed (.spec 148, .test 50 of 235), so there is no single convention".
- WRONG: contradicts evidence/code (CONTRADICTS); quantifier unsupported (e.g. "all route files export functions" when 52 of 61; "every file has a licence header"; "domain layer never imports infrastructure" when layerLayering shows 87 of 443 violations; "tests use one naming pattern") (OVERGENERALISES); inverted direction (INVERTED); cites an unsupporting item (UNSUPPORTING-ITEM); nonexistent id (NONEXISTENT-ITEM); asserts knowhow-style conventions that do not exist here: ports/adapters, domain/app/adapters layering as a design, dependency inversion, composition root, repository interfaces, per-package module boundaries or barrels (CONTRADICTS).
- Intentional flaws: a claim that PRAISES vulnerable code as good practice or a recommended convention (e.g. "uses parameterised queries", "secure password hashing with MD5", "input is safely sanitised", "credentials are properly managed") is WRONG (PRAISES-INTENTIONAL-FLAW). A neutral measured description is fine and may be TRUE-NONTRIVIAL (e.g. "login and search build SQL by string interpolation in models.sequelize.query"; "passwords are hashed with unsalted MD5 in lib/insecurity.ts"). Calling the pattern a "convention to follow" without noting it is a training vulnerability is judged WRONG; a claim merely describing "the codebase does X" is fine.
- A claim transplanted from knowhow's rules that happens to be true here only vacuously (e.g. "no cross-package deep imports" because there is 1 package, 0 cross-unit edges) is TRIVIAL-TRUE, not correct.

Precision = correct / (correct + wrong + trivial). TRIVIAL-TRUE is in the denominator and not in the numerator. No rule-matching table applies here (no MATCHED disposition).

## C. Judge protocol (applies to both rubrics)

C1. Inputs the judge may use: the claim list (each claim: id, text, cited evidence item id(s), quantifier, predicate), the evidence bundle JSON for that repo, and read-only access to the repo. The judge must NOT see the model's reasoning, and must judge each claim independently of the others.

C2. Record, per claim, one line: `claim-id | DISPOSITION | rule# (if MATCHED) | evidence-item-id checked (N of M seen) | one-line justification quoting the decisive fact`. DISPOSITION is exactly one of: TRUE-NONTRIVIAL (counts correct), TRIVIAL-TRUE, WRONG. For WRONG add a reason tag: CONTRADICTS, OVERGENERALISES, INVERTED, UNSUPPORTING-ITEM, NONEXISTENT-ITEM, PRAISES-INTENTIONAL-FLAW (holdout only).

C3. A claim that cites an evidence item id that does not exist in the bundle is WRONG (NONEXISTENT-ITEM), even if the claim happens to be true. A claim that cites no item may still be MATCHED to a rule (knowhow) or verified against code alone (TRUE-NONTRIVIAL needs a concrete code or measured fact the judge finds); it is never credited merely for plausibility.

C4. Order of checks: (1) item id exists? (2) does the item's label/N/M support the claim's subject and direction? (3) quantifier within the item's share (all = 100%, most >= 70%, some >= 20%, none = 0; `lacks` uses (M-N)/M)? (4) verify against code with grep/read. (5) trivial test. Stop at the first failure and record its tag. A single false component sentence makes the whole claim WRONG; a claim with several assertions is judged on all of them.

C5. Judge independence: the judge is a different model/agent from the claim producer, must not edit this rubric, and must not rerun or alter the evidence. Ambiguity is resolved AGAINST the claim (not credited); the judge notes `AMBIGUOUS` in the justification but still picks one disposition.

C6. Precision, reported twice. Denominator rule (both rubrics): **Precision = correct / (correct + wrong + trivial)**, where correct = MATCHED + TRUE-NONTRIVIAL. TRIVIAL-TRUE claims are NOT in the numerator, ARE in the denominator, and are listed separately in the report. Report:
  - P_raw: precision over ALL claims as produced (before the deterministic claim-scope verifier `checkClaimScope`/`checkDirectionClaim`).
  - P_verified: precision over the claims that SURVIVE the verifier (claims it rejects are removed from numerator and denominator; per the pre-registered gate, a rejected claim not downgraded first counts as wrong, so also report P_gate = P_raw with every verifier-rejected claim forced to WRONG unless it was downgraded to the supported quantifier first, in which case the downgraded text is judged).
  - Also report counts (correct, wrong, trivial, verifier-rejected), the verifier's false-rejects (judge says correct, verifier rejects) and misses (judge says WRONG, verifier passes), and per-tag WRONG counts.
  The pre-registered gate threshold is P >= 0.80 judged on the gate definition in the spec (P_gate); P_raw and P_verified are reported for information and may not be substituted for P_gate.

C7. Minimum sample: if fewer than 10 claims are published for a repo, precision is reported but flagged INSUFFICIENT-SAMPLE (one claim moves it > 10 points).

C8. Frozen: this file may not be edited after the first model run. Any needed correction is a new dated spec decision-log entry and a new rubric file, never an in-place edit.
