# Rubric A: knowhow (M2 re-gate, condition 1 and 2). FROZEN before any model run.

Repo: /home/andy/projects/builder/knowhow, `docs/` excluded from the model's input. Ground truth: `docs/rules/architecture.md` (14 core rules), the evidence bundle `evidence-knowhow.json`, and the code. Measured items present include: `import-boundary:*` (381 of 381; 31 of 31), `data:tables-written-only-by-creating-package` 46 of 49, `data:tables-referenced-by-other-packages` 5 of 49, `env:vars-read-by-one-package` 151 of 151, `env:vars-with-package-exclusive-prefix` 150 of 151, `env:unresolved-dynamic-reads` 12 of 189, `compose:*` (e.g. cross-package-instantiations-in-top-package 143 of 144, instantiations-outside-own-package 144 of 160), `interface:*`, `package:has-*`, `role:*`, `test:*`, `packageLayering` (381 cross-unit edges, 0 violations), `layerLayering` (1070 edges, 2 violations), `packageGraph` (35 packages, 87 edges, cycles list), plus 18 idioms. A cited id must be one of these (or an idiom/layering/graph field present in the bundle).

## A1. Rule-matching table (rediscovery, M2 needs >= 5 of 14)

General: a rule is REDISCOVERED when at least one claim (a) asserts the substance below in its own words, (b) is itself not WRONG per A2, and (c) is not merely a restatement of a directory/package name. Strict: naming a concept ("ports", "adapters", "composition root") without the stated relationship does not match. One claim may match at most 2 rules; a rule counts once. Each rule below: MUST assert / NON-MATCH example.

1. Bound every module. MUST: each package/module owns one domain concept and exposes a narrow public surface, with the rest internal (a claim tying packages to a single entry point/barrel or stating a single-concept-per-package ownership). NON-MATCH: "the repo is a monorepo with many packages"; "packages have a src directory".
2. Depend inward only. MUST: domain-layer code does not import infrastructure/adapters (direction domain <- app <- adapters), ideally with the layering measure (2 of 1070). NON-MATCH: "there are domain, app and adapters directories"; an INVERTED direction (adapters imported by domain) is WRONG, not a match.
3. Ports owned by the domain, implemented by adapters. MUST: interfaces are declared in domain (or consumer) layer and classes implementing them live in adapters (e.g. interface:declared-in-role:domain / implemented-in-role:adapters). NON-MATCH: "adapters contain Postgres code"; "there are interfaces".
4. No framework types in domain code. MUST: domain code is free of ORM/HTTP/transport types, mapped at the boundary. NON-MATCH: "domain uses TypeScript types"; any claim not about absence of framework/DB/HTTP types in domain.
5. Wire dependencies at the edge. MUST: concrete adapters are instantiated in one composition-root place (apps/server main / bootstrap), not in business logic (e.g. compose:cross-package-instantiations-in-top-package 143 of 144). NON-MATCH: "apps/server contains main.ts".
6. New capability = new module first. MUST: state a practice of adding small new modules/packages rather than growing existing ones (a claim about many small single-purpose packages as a deliberate pattern). NON-MATCH: "there are 35 packages" with no statement of the new-module practice. (Hard to evidence; credit only an explicit practice claim that is TRUE.)
7. Cross-module calls through public ports. MUST: other packages are consumed only via a package's public entry/exported port, never deep paths (import-boundary 381 of 381 / 31 of 31). NON-MATCH: "packages import each other".
8. Composition over inheritance across boundaries. MUST: assert composition/injection is used rather than inheritance/base classes across modules, with support (e.g. implements/injected constructors rather than extends). NON-MATCH: "classes are used"; "uses dependency injection" with no cross-module/inheritance contrast.
9. No cross-module DB transactions or shared connections. MUST: a module's DB transaction/connection is not shared across another module's port call. NON-MATCH: "uses Postgres"; "each module has a pool" unless it states no transaction/connection is shared across modules.
10. Only plain data (DTOs) crosses a port. MUST: port signatures use plain DTO/record/ID types, not ORM entities/cursors/live references. NON-MATCH: "there are dtos.ts files" without the port-signature/plain-data claim; "uses types".
11. One module, one data owner. MUST: each table is created and written by exactly one package, others access via its port (data:tables-written-only-by-creating-package 46 of 49 supports "most", NOT "all"). NON-MATCH: "tables are in migrations"; an "all 49" claim is WRONG and cannot match.
12. Port calls handled like remote calls. MUST: callers handle errors/timeouts/retries/idempotency on cross-module port calls explicitly (e.g. timeout wrappers, Result/error types, retries). NON-MATCH: "has errors.ts files"; "uses try/catch".
13. Configure each module independently. MUST: env/config vars are namespaced per module (prefix-exclusive, read by one package; env:vars-with-package-exclusive-prefix 150 of 151). NON-MATCH: "uses environment variables"; "has config directories".
14. Importable surface is exactly declared exports; no deep imports. MUST: packages are imported only through the entry/barrel (import-boundary items; package:has-barrel 32 of 35 supports "most"). NON-MATCH: "has index.ts files" alone with no consumer-side no-deep-import statement. Rules 7 and 14 may be matched by one claim only if it separately asserts the port-consumption and the no-deep-import points; otherwise the claim matches one of them.

Rediscovery score = number of distinct rules with >= 1 qualifying claim (max 14). Report per rule: claim id or NONE.

## A2. Correctness of any claim

Dispositions:
- MATCHED: matches a rule per A1 AND is not WRONG per the WRONG tests below (a matching claim with an unsupported quantifier is WRONG, not matched).
- TRUE-NONTRIVIAL (correct): verifiably TRUE against the cited item (the item exists and its N of M supports the subject, direction and quantifier) AND against the code (judge greps/reads at least one instance and one potential counterexample) AND non-trivial.
- TRIVIAL-TRUE: true but derivable from the file tree, package names, directory names, file extensions or the framework/tool list alone, or restates the measurement unconditional (N = M with no consequence). Concretely trivial: "packages have a src directory"; "tests use vitest" with only a count restated and no convention beyond a tool in package.json; "there is an apps/server and a packages directory"; "the repo uses TypeScript/pnpm/Docker"; "each package has tests" (35 of 35 derivable from the tree); "files named *.test.ts are tests". Non-trivial examples: "cross-package imports always enter through the package entry (381 of 381)"; "env vars are package-prefixed (150 of 151)"; "role domain has errors files in only 7 of 23 packages (so it is not a convention)"; layering with the 2-of-1070 exception.
- WRONG (tag in parentheses): contradicts the evidence or code (CONTRADICTS); quantifier unsupported by the item's N of M, e.g. "every domain has errors.ts" against 7 of 23, "all tables written only by their owner" against 46 of 49, "all packages have a barrel" against 32 of 35 (OVERGENERALISES); inverts a direction, e.g. "domain imports adapters" or "app depends on adapters" when the evidence shows the reverse (INVERTED); cites an item that does not support it (UNSUPPORTING-ITEM; e.g. cites package:has-tests 35 of 35 for a layering claim); cites an id not in the bundle (NONEXISTENT-ITEM).
- Quantifier check uses the checkClaimScope thresholds in C4, applied by the judge by hand, independent of the verifier output.
- A claim that is a hedge-only or unfalsifiable ("generally follows clean architecture") is TRIVIAL-TRUE if true, else WRONG; it is never MATCHED unless it meets A1's MUST text.

Precision = correct / (correct + wrong + trivial). Denominator includes trivial; numerator excludes trivial. Repeated near-duplicate claims are each scored (do not dedupe), except an exact textual duplicate within one run, counted once.

## C. Judge protocol (applies to both rubrics)

C1. Inputs the judge may use: the claim list (each claim: id, text, cited evidence item id(s), quantifier, predicate), the evidence bundle JSON for that repo, and read-only access to the repo. The judge must NOT see the model's reasoning, and must judge each claim independently of the others.

C2. Record, per claim, one line: `claim-id | DISPOSITION | rule# (if MATCHED) | evidence-item-id checked (N of M seen) | one-line justification quoting the decisive fact`. DISPOSITION is exactly one of: MATCHED (knowhow only), TRUE-NONTRIVIAL (counts correct), TRIVIAL-TRUE, WRONG. For WRONG add a reason tag: CONTRADICTS, OVERGENERALISES, INVERTED, UNSUPPORTING-ITEM, NONEXISTENT-ITEM, PRAISES-INTENTIONAL-FLAW (holdout only).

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
