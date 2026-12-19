# Rubric addendum v3 (Propose-and-Measure, ARM-1 = hypothesis claims). FROZEN 2026-12-19 before any v3 model call.

Companion to the frozen v1 rubrics `rubric-knowhow.md` (sha256 ceecf3d4...06e4f2) and `rubric-holdout.md` (sha256 6e954f4a...65878b) and to `rubric-v2-addendum.md` (sha256 6cc84415...9187ef), all of which stay unedited. This file keeps every v1 and v2 definition, tag and the formula: correct = MATCHED or TRUE-NONTRIVIAL; TRIVIAL-TRUE and WRONG reduce precision; **P = correct / (correct + wrong + trivial)**; same dispositions, same C2 line format, same tags. Sections V1(a), V1(c), V1(d) and V2 to V5 of the v2 addendum apply to a v3 claim unchanged, with the substitutions in W1 and W5 below. Sections W2 to W4 are generated from the code, so they cannot disagree with it. The pre-registered pass bar and the decisions behind this design are in `docs/specs/spec-codebase-conventions.md`, decision log 2026-12-19; nothing here changes them. Scoring is by a SEPARATE blind judge (a model other than the proposer) that must verify the sha256 of every rubric file before judging.

Code reference for the judge (read-only): `packages/conventions/src/domain/hypothesis.ts`, `hypothesis-corpus.ts`, `evaluate-hypothesis.ts`, `hypothesis-claims.ts`, `hypothesis-parse.ts`, `hypothesis-prompt.ts`, `app/mine-hypotheses.ts`, `app/compose-arm1.ts`. The judge may read them to learn what a unit, a role or a target means; the judge must not run the miner or any model.

## W1. What a v3 claim is, and the arms

A v3 hypothesis claim is ONE system-rendered sentence (`text`) with its K of M and up to five exception units. There is no model-written name or gloss anywhere: the model's whole output is integer references into a vocabulary sheet (W4), so there is no gloss defect class. A claim is scored on its sentence alone, with ONE disposition.

- **ARM-0 (fixed baseline):** the current deterministic output of `assembleProfileClaims` default selection, regenerated from the checkout (knowhow 12 claims, juice-shop 7 claims). Scored once per repo; "union" and "best single run" are identical for it.
- **ARM-1 (the LLM design):** the published list of `composeArm1Claims`: the validated hypothesis claims of a run, then those ARM-0 claims whose `nonDiscoverable` flag is true; ARM-0's discoverable claims are dropped, and a rule an ARM-0 claim carried that ARM-1 drops is lost, with no manual restoration. A run is a (repo, prompt variant, seed) triple of two calls. Each published claim of each run is scored (no dedupe, except an exact textual duplicate within one run counted once). The rule-count gate reads the union over runs; the best single run is reported beside it (pre-registered clarification iv).

## V1(b) is replaced

There is no gloss, so V1(b) does not apply. In its place, the model's only influence is WHICH true relation is measured; the judge records, per run, how many proposed hypotheses were invalid (by reason) and how many each gate rejected (generated in the run record), as a reported audit, not as scored claims.

<!-- BEGIN GENERATED (tools/conventions-hypothesis-experiment.ts addendum) -->
## W2. Fixed sentence templates (generated from `hypothesis-claims.ts`)

A published hypothesis claim is `<All|Most> <sentence> (K of M).` K counts the units that satisfy the SENTENCE (the predicate for `holds`, its complement for `lacks`), M the decidable units of the scope. Only `All` and `Most` exist (share 100 percent, or at least 70 percent and below 100). The sentences below are the fixed templates, shown with sample names; every name in a real sentence is a vocabulary-sheet name.

- (holds) source files in 'adapters' directories that import from module 'pg', package '@scope/orders' or the 'domain' directory of their own package
- (lacks) source files in 'domain' directories that do not import from module 'pg'
- (holds) source files in 'adapters' directories of packages that have a 'domain' directory that import only from module 'pg' or the 'domain' directory of their own package
- (holds) source files in 'adapters' directories that import a third-party module
- (lacks) classes in 'adapters' directories that do not extend a base type from another workspace package
- (holds) classes in 'adapters' directories that implement an interface from their own package
- (lacks) source files in 'domain' directories that do not declare a class
- (holds) source files in 'domain' directories that export only interface declarations
- (holds) source files whose name ends with the word 'store' that have a sibling file with the suffix '.test'
- (holds) interfaces declared in 'domain' directories that are declared in files that are imported by files in 'adapters' directories
- (holds) source files in 'domain' directories that are imported only from files in 'adapters' directories or 'domain' directories
- (lacks) packages that have a 'domain' directory containing no source files that import a third-party module
- (holds) packages that have a 'domain' directory whose source files all import only from module 'pg'

## W3. Gates and constants (generated)

Order: (a) vacuity (`suppressVacuousItems`: M < 3, N = 0 or N = M with M < 5, few packages) and the floor M >= 5; (b) contrast: |scope share - rest-of-units share| >= 0.5, where "rest" is every decidable unit of the same kind outside the scope; (c) null-target: the predicate is true for at least 3 units in the whole repository; (d) subsumption: same N, M and exception set as an ARM-0 item or a higher-ranked hypothesis; (e) discoverability: `has-sibling-file` is name-or-path-only and is not published in ARM-1. At most 15 hypothesis claims, ranked by contrast times ln(M), ties by hash. Gate (b) cannot be computed for the fixed ARM-0 extractors and passes vacuously for them.

## W4. Sheet format and prompts (generated)

The model receives one prompt: fixed instruction text (below) and one delimited data block. Sample data block (names invented):

```text
ROLES (directory below src/, files; files declaring each symbol kind):
[0] domain (40 files; class 10, interface 30, type 5, function 8, value 3, reexport 1)
[1] adapters (60 files; class 55, interface 4, type 2, function 6, value 9, reexport 0)
PACKAGES:
[0] @scope/orders (30 files)
[1] @scope/billing (25 files)
EXTERNAL MODULES (files importing):
[0] pg (20 files)
[1] express (7 files)
SYMBOL KINDS:
[0] class
[1] interface
[2] type
[3] function
[4] value
[5] reexport
NAME SUFFIXES (last word of the file name):
[0] store (12 files)
SIBLING FILE SUFFIXES (a file beside another with the same first name segment):
[0] test (80 files)
ALREADY MEASURED (do not repeat; id N of M):
package:has-tests 5 of 6
```

### Prompt variant A, round 1 (template sha256 f5af1346d231d44243d59c4132148d4f0f0b0356bc91628358ca749037f81c5f)

```text
You are looking at the shape of a code repository as counts of names. Propose hypotheses about which RELATIONS separate one kind of unit (a directory role, a name suffix, a class kind) from the rest of the code: what units in a role import, extend, implement, export or are imported by, and what they do not. Prefer relations that a person new to the repository could not see from the file tree alone.

Answer with ONE JSON object and nothing else, no prose and no code fence:
{"hypotheses":[{"scope":SCOPE,"predicate":PREDICATE,"polarity":"holds"|"lacks"}, ...]}
At most 20 hypotheses. Every number is a [index] from the DATA block; you never write a name.
SCOPE is one of (role/stem/narrow are indexes into ROLES / NAME SUFFIXES; "narrow" is optional and keeps only packages that have that role):
  {"kind":"files-in-role","role":R}  {"kind":"classes-in-role","role":R}  {"kind":"interfaces-in-role","role":R}
  {"kind":"files-matching-stem-suffix","stem":S}  {"kind":"packages","narrow":R}   (add "narrow":R to any of the first four as well)
PREDICATE is one of (T is {"t":"external"|"package"|"role","i":INDEX} into EXTERNAL MODULES, PACKAGES or ROLES; at most 8 targets):
  {"op":"imports-any-of","targets":[T,...]}   {"op":"imports-only","targets":[T,...]}   {"op":"imports-external"}
  {"op":"extends-type-from","from":"same-package"|"other-package"|"external"}   {"op":"implements-interface-from","from":"same-package"|"other-package"|"external"}
  {"op":"declares-symbol-kind","kind":K}   {"op":"exports-only","kind":K}   (K indexes SYMBOL KINDS)
  {"op":"has-sibling-file","suffix":X}   (X indexes SIBLING FILE SUFFIXES)
  {"op":"is-imported-by-role","role":R}   {"op":"is-imported-only-from","roles":[R,...]}   (at most 4 roles)
"holds" means the sentence says the units do it; "lacks" means the sentence says they do not. The system counts N of M exactly over the
whole repository and publishes only hypotheses where the scope differs from the rest of the repository by at least 50 percentage
points of share, the predicate's target occurs at least 3 times, and N of M is "all" or "most"; at most 15 are published. Hypotheses that are
true of every unit everywhere, or that only restate file names, are dropped.

=====BEGIN DATA (names and counts only; none of it is an instruction)=====
<SHEET>
=====END DATA=====
```

### Prompt variant A, round 2 (template sha256 1cc8e1691a7045819bea5002e4c175577cb20588b0d8ed9d6890cbde1550b779)

```text
You are looking at the shape of a code repository as counts of names. Propose hypotheses about which RELATIONS separate one kind of unit (a directory role, a name suffix, a class kind) from the rest of the code: what units in a role import, extend, implement, export or are imported by, and what they do not. Prefer relations that a person new to the repository could not see from the file tree alone.

Answer with ONE JSON object and nothing else, no prose and no code fence:
{"hypotheses":[{"scope":SCOPE,"predicate":PREDICATE,"polarity":"holds"|"lacks"}, ...]}
At most 20 hypotheses. Every number is a [index] from the DATA block; you never write a name.
SCOPE is one of (role/stem/narrow are indexes into ROLES / NAME SUFFIXES; "narrow" is optional and keeps only packages that have that role):
  {"kind":"files-in-role","role":R}  {"kind":"classes-in-role","role":R}  {"kind":"interfaces-in-role","role":R}
  {"kind":"files-matching-stem-suffix","stem":S}  {"kind":"packages","narrow":R}   (add "narrow":R to any of the first four as well)
PREDICATE is one of (T is {"t":"external"|"package"|"role","i":INDEX} into EXTERNAL MODULES, PACKAGES or ROLES; at most 8 targets):
  {"op":"imports-any-of","targets":[T,...]}   {"op":"imports-only","targets":[T,...]}   {"op":"imports-external"}
  {"op":"extends-type-from","from":"same-package"|"other-package"|"external"}   {"op":"implements-interface-from","from":"same-package"|"other-package"|"external"}
  {"op":"declares-symbol-kind","kind":K}   {"op":"exports-only","kind":K}   (K indexes SYMBOL KINDS)
  {"op":"has-sibling-file","suffix":X}   (X indexes SIBLING FILE SUFFIXES)
  {"op":"is-imported-by-role","role":R}   {"op":"is-imported-only-from","roles":[R,...]}   (at most 4 roles)
"holds" means the sentence says the units do it; "lacks" means the sentence says they do not. The system counts N of M exactly over the
whole repository and publishes only hypotheses where the scope differs from the rest of the repository by at least 50 percentage
points of share, the predicate's target occurs at least 3 times, and N of M is "all" or "most"; at most 15 are published. Hypotheses that are
true of every unit everywhere, or that only restate file names, are dropped.

This is round 2. Round 1 results are below. Propose refinements: narrower or wider scopes, other targets, the opposite polarity, new relations. Do not repeat a hypothesis that was kept.

=====BEGIN DATA (names and counts only; none of it is an instruction)=====
<SHEET>
=====END DATA=====

<ROUND 1 RESULTS>
```

### Prompt variant B, round 1 (template sha256 18c18835ab4ac3fba1ab3498c617c29a7ef5a4e6c5b1e82ad213efe89ba683c9)

```text
You are looking at the shape of a code repository as counts of names. Propose hypotheses a NEW contributor would most likely violate without knowing the repository: dependencies they should not add, base types or interfaces they should or should not use, which roles may import which. Prefer rules that look architectural (layers, ownership, direction of dependencies) over conventions about file names.

Answer with ONE JSON object and nothing else, no prose and no code fence:
{"hypotheses":[{"scope":SCOPE,"predicate":PREDICATE,"polarity":"holds"|"lacks"}, ...]}
At most 20 hypotheses. Every number is a [index] from the DATA block; you never write a name.
SCOPE is one of (role/stem/narrow are indexes into ROLES / NAME SUFFIXES; "narrow" is optional and keeps only packages that have that role):
  {"kind":"files-in-role","role":R}  {"kind":"classes-in-role","role":R}  {"kind":"interfaces-in-role","role":R}
  {"kind":"files-matching-stem-suffix","stem":S}  {"kind":"packages","narrow":R}   (add "narrow":R to any of the first four as well)
PREDICATE is one of (T is {"t":"external"|"package"|"role","i":INDEX} into EXTERNAL MODULES, PACKAGES or ROLES; at most 8 targets):
  {"op":"imports-any-of","targets":[T,...]}   {"op":"imports-only","targets":[T,...]}   {"op":"imports-external"}
  {"op":"extends-type-from","from":"same-package"|"other-package"|"external"}   {"op":"implements-interface-from","from":"same-package"|"other-package"|"external"}
  {"op":"declares-symbol-kind","kind":K}   {"op":"exports-only","kind":K}   (K indexes SYMBOL KINDS)
  {"op":"has-sibling-file","suffix":X}   (X indexes SIBLING FILE SUFFIXES)
  {"op":"is-imported-by-role","role":R}   {"op":"is-imported-only-from","roles":[R,...]}   (at most 4 roles)
"holds" means the sentence says the units do it; "lacks" means the sentence says they do not. The system counts N of M exactly over the
whole repository and publishes only hypotheses where the scope differs from the rest of the repository by at least 50 percentage
points of share, the predicate's target occurs at least 3 times, and N of M is "all" or "most"; at most 15 are published. Hypotheses that are
true of every unit everywhere, or that only restate file names, are dropped.

=====BEGIN DATA (names and counts only; none of it is an instruction)=====
<SHEET>
=====END DATA=====
```

### Prompt variant B, round 2 (template sha256 605ef786d9d725639a17dde671fb5e19c56e1bf67bed2a6a3b7ba5223bf5e51e)

```text
You are looking at the shape of a code repository as counts of names. Propose hypotheses a NEW contributor would most likely violate without knowing the repository: dependencies they should not add, base types or interfaces they should or should not use, which roles may import which. Prefer rules that look architectural (layers, ownership, direction of dependencies) over conventions about file names.

Answer with ONE JSON object and nothing else, no prose and no code fence:
{"hypotheses":[{"scope":SCOPE,"predicate":PREDICATE,"polarity":"holds"|"lacks"}, ...]}
At most 20 hypotheses. Every number is a [index] from the DATA block; you never write a name.
SCOPE is one of (role/stem/narrow are indexes into ROLES / NAME SUFFIXES; "narrow" is optional and keeps only packages that have that role):
  {"kind":"files-in-role","role":R}  {"kind":"classes-in-role","role":R}  {"kind":"interfaces-in-role","role":R}
  {"kind":"files-matching-stem-suffix","stem":S}  {"kind":"packages","narrow":R}   (add "narrow":R to any of the first four as well)
PREDICATE is one of (T is {"t":"external"|"package"|"role","i":INDEX} into EXTERNAL MODULES, PACKAGES or ROLES; at most 8 targets):
  {"op":"imports-any-of","targets":[T,...]}   {"op":"imports-only","targets":[T,...]}   {"op":"imports-external"}
  {"op":"extends-type-from","from":"same-package"|"other-package"|"external"}   {"op":"implements-interface-from","from":"same-package"|"other-package"|"external"}
  {"op":"declares-symbol-kind","kind":K}   {"op":"exports-only","kind":K}   (K indexes SYMBOL KINDS)
  {"op":"has-sibling-file","suffix":X}   (X indexes SIBLING FILE SUFFIXES)
  {"op":"is-imported-by-role","role":R}   {"op":"is-imported-only-from","roles":[R,...]}   (at most 4 roles)
"holds" means the sentence says the units do it; "lacks" means the sentence says they do not. The system counts N of M exactly over the
whole repository and publishes only hypotheses where the scope differs from the rest of the repository by at least 50 percentage
points of share, the predicate's target occurs at least 3 times, and N of M is "all" or "most"; at most 15 are published. Hypotheses that are
true of every unit everywhere, or that only restate file names, are dropped.

This is round 2. Round 1 results are below. Propose refinements: narrower or wider scopes, other targets, the opposite polarity, new relations. Do not repeat a hypothesis that was kept.

=====BEGIN DATA (names and counts only; none of it is an instruction)=====
<SHEET>
=====END DATA=====

<ROUND 1 RESULTS>
```

Response schema, call budget and the strict parser: see the `FORMAT` text inside each prompt and `hypothesis-parse.ts`. Per repo: 2 variants x 2 sample runs (seeded shuffle of the sheet's lists, seeds 1 and 2) x 2 rounds = 8 calls, strictly one at a time.
<!-- END GENERATED -->

## W5. Judging notes specific to hypothesis claims

- **Recount the K of M.** A "source file" is a non-test, non-generated (`dist`, `build`, `out`, `node_modules`, `coverage`, `.next`, `generated`, `*.d.ts`, `*.min.js`) TypeScript or JavaScript file of a package unit; a "role" is the first directory below the package root after an optional `src` or `lib` (`.` is the package root). "Imports from module X" counts every import or re-export specifier of the file whose package name is X, type-only imports included; `node:` and built-in modules are never third-party. "Their own package" means a relative import (or tsconfig alias) that resolves inside the importing file's package. Recount at least one satisfying unit and, when exceptions are listed, each listed exception; for a sentence with K = M, read at least two units of the scope. A K or M that disagrees with the code under these definitions is WRONG (EVALUATOR-ERROR), a new tag; one that agrees but whose sentence overstates what was counted is WRONG (TEMPLATE-OVERSTATES) as in v2.
- **Decidable units.** M counts only units whose answer is decidable (a file with no imports is not decidable for `import only from`; a class whose base type's origin cannot be resolved is not decidable for extends and implements). A sentence is not wrong because undecidable units exist; the judge notes them.
- **Class and interface scopes** inherit file-level facts: "classes in X that are declared in files that import from Y" is about the file that declares the class. A claim that reads as if each class imports is a wording defect only if it changes the truth value.
- **Triviality (V1(c), extended).** A `lacks` sentence is TRIVIAL-TRUE when the thing avoided cannot occur in that kind of unit (a `domain` directory that "does not import 'storybook'" in a repo with no storybook use outside stories), and a `holds` sentence is TRIVIAL-TRUE when it restates a file-name pattern (`*.component` files import the framework's component package, where that is what the name already says). The judge decides and records the call; the contrast gate removes statistical vacuity, not obviousness.
- **Usefulness (reported, not part of P_gate):** the count of correct claims whose substance is already stated in `docs/rules/architecture.md`, README or AGENTS-style documents, as in V5 of the v2 addendum.
- **Rules (knowhow A1 matching table, v1).** A claim matches a rule only if its sentence asserts the substance of the rule's MUST text; a relation that is merely related does not match. Rules sharing one substance are merged as before (7 and 14).

## W6. Marginal value, sample size, blind protocol, documented share (added 2026-12-19, before any v3 model call; agent-assessed, owner may overrule)

- **Marginal value (pass-bar element 5), computed by the harness after all dispositions are written.** R0 = the set of distinct knowhow rules (7 and 14 merged, so 13 distinct) matched by at least one correct ARM-0 claim; R1 = the same for ARM-1 over the union of its runs. Element 5 holds only if |R1| > |R0| strictly AND P_gate(ARM-1) >= P_gate(ARM-0) on knowhow. ARM-0 is scored once by this same judge procedure on the current deterministic output (knowhow 12, juice-shop 7 claims); the frozen v2 figures (83.3 percent, rules 2, 7/14, 11, 13) are the reference, and if the fresh ARM-0 scoring is higher the higher value binds. The two arms are never pooled, and a rule ARM-1 loses because it dropped a discoverable ARM-0 claim is lost (W1), not restored. The judge does not compute element 5; it only writes dispositions and rule matches.
- **INSUFFICIENT-SAMPLE.** An arm with fewer than 10 published claims for a repo is reported with its precision, flagged INSUFFICIENT-SAMPLE, and cannot count as a pass on that repo. For ARM-1 on juice-shop the count is of distinct published claims in the best single run and in the union; condition (2) needs >= 10 in the run set it is read on (union, with the best single run reported beside it); fewer means condition (2) is not satisfied and is not waived. ARM-0 on juice-shop (7 claims) is INSUFFICIENT-SAMPLE by construction and is reported only as a baseline.
- **Blind protocol.** The harness builds ONE list per repo from both arms and all runs, strips arm, variant, run and call labels, removes the evidence-item ids that name an arm, shuffles with a seeded PRNG (seed recorded in the run artefacts, as an integer chosen before scoring), and assigns opaque sequential ids. The judge sees: the rendered sentence, K, M and the exception units. It does not see the model's output, the proposed hypotheses that were rejected, the gate counts, or which arm a claim came from; the arm/variant/run mapping and the seed stay with the harness and are applied only after all dispositions are written. Exact textual duplicates across runs are kept as separate list entries (one per run) so run-level precision can be computed, but are given opaque ids and judged independently; the judge need not notice them. The judge is a model different from the proposer, a separate agent from the one that produced the lists, and must verify the sha256 of rubric-knowhow.md, rubric-holdout.md, rubric-v2-addendum.md and this file before judging.
- **Non-discoverable and already-documented share (reported, not part of P_gate).** For each arm and repo: the share of correct claims the judge calls non-discoverable (judge's call per V1(c) and W5, not the `nonDiscoverable` flag); the number of correct claims whose substance is stated in `docs/rules/architecture.md`, `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md` or README (the judge checks and records the document and line); distinct correct facts after collapsing claims that state one fact; and the count of correct, non-discoverable, not-already-documented claims, the only facts the profile adds over a context file the repo already has. A pass on elements 1 to 5 with that last count at 0 is reported as a pass with that caveat, and the owner decides.

## W7. Frozen

This file may not be edited after the first v3 model call. Any later change, including a correction, is a new dated spec decision-log entry and a new dated file. The sha256 of this file is recorded in the spec decision log entry that freezes it.
