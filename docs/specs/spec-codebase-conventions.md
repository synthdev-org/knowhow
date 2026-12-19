# Codebase Conventions Profile — PRD

Status: **Decided (2026-12-18)**: D1–D18 adopted by the owner's instruction to implement
`docs/plans/plan-codebase-conventions.md` (the repo's precedent, `spec-projects.md`, treats that instruction as
ratification). Two calls stay with the owner and are **not** ratified here: the human-approval alternative to D12
(decided **before Plan Phase 5**) and the LLM go/no-go gate (Plan Phase 3). Nothing is built beyond the
docs. **Amended 2026-12-18 (agent-assessed; owner may overrule): v1 ships the DETERMINISTIC profile built from system-rendered claims; the LLM selection/gloss layer and R5-R8-style LLM naming and discovery are deferred (see D2 and the decision log).** **Amended 2026-12-19 (agent-assessed; owner may overrule): the deterministic pattern catalog (R57-R72, D21; `docs/plans/plan-conventions-pattern-catalog.md`) adds registered measure modules and a pattern-signature mechanism; every new module is `experimental` (hidden from the published profile) until a pre-registered gate scores it.** · Owner: Andy Beak · Last updated: 2026-12-19

Specs a new capability that reads an indexed code container and produces an evidence-backed
**conventions profile**: which frameworks and tooling it uses, how its layers depend on each other,
which named design patterns it uses, and which repeated idioms are particular to it. The profile is
indexed as ordinary searchable documents so agents (and people) retrieve it with `knowhow_search`.
Builds on `spec-code-ast-analysis.md` (deterministic parse, import edges), `spec-indexing.md`
"Container indexing policy" (whether content may reach an LLM), `spec-fact-context.md` (trust tier,
`components`), and `spec-multi-altitude-retrieval.md` (derived documents as ranked candidates).
Implements within `docs/rules/architecture.md` and `docs/rules/rule-testing.md`. Sequenced by
`docs/plans/plan-codebase-conventions.md`; module decision in `docs/adr/0011-conventions-module.md`.

Tags used below: **[decided]** = stated by the owner (2026-12-18) or by an existing spec;
**[adopted]** = proposed in the plan review, adopted by the owner's implementation instruction on 2026-12-18
(a threshold marked [adopted] is a starting value, tuned only by a dated decision-log entry);
**[owner call]** = still the owner's to make, at the gate named.

## Problem & Goal

**Who is hurt.** An LLM agent (Claude Code, `knowhow-axi`, other MCP clients) about to write code in
a repository indexed by knowhow, and the human directing it. Asked "add a new connector" or "where do
errors get mapped", the agent gets code chunks ranked by similarity. Chunks show *what* exists, not
*how code is written here*: that ports live in `domain/`, that use cases are classes with `execute()`,
that adapters never import each other. The agent infers a convention from two or three chunks, guesses
wrong, and writes code a reviewer then has to correct. Humans onboarding to a repo have the same gap.

**Why existing features do not close it.** `code-analysis/` gives exact declarations, calls and
imports, but no statement of convention. RAPTOR summaries and communities
(`spec-multi-altitude-retrieval.md`) say what the repository *does*, derived from content. Nothing says
how it is *built*.

**Goal.** For each indexed code container, an agent can retrieve a short, evidence-backed profile of
its conventions in one search or fetch, and can tell what is measured fact, what is a named pattern
and what is an inference.

**Success measures** (starting thresholds [adopted]; the owner records the verdict in the decision log):
- **M1 Evidence integrity:** 100% of evidence references in a published profile resolve to a real
  file and line range in the indexed commit (checked deterministically, not by the LLM).
- **M2 Precision on a known repo:** run on this repository (knowhow) with `docs/` excluded from the
  indexed input, at least 80% of published idioms are judged correct by the owner against
  `docs/rules/architecture.md` and the code, and the profile rediscovers at least 5 of that document's
  14 rules without being shown it. Excluding `docs/` is what makes "without being shown it" true; Plan
  Phase 6 pre-registers the rubric for matching a rediscovered rule and the minimum sample behind 80%.
- **M3 Agent value:** on a fixed set of 10 "write code in this repo" tasks, an agent given the profile
  needs at least 30% fewer convention-related review corrections than the same agent without it
  (the owner counts corrections against a pre-registered rubric; the task set is fixed in Unit 6 before
  Unit 5 ships).
- **M4 Cost:** one full profile run for a 2,000-file repository stays inside a per-run token budget
  (default 400k input tokens; a **global** default, a narrowing of "tenant-configured" recorded in D17), with the
  run aborting cleanly when it is reached; a per-tenant daily cap bounds the sum of runs (R20).

## Scope

### In scope
1. **Deterministic evidence** from an already-indexed container: frameworks, languages and tooling
   (manifests, lockfiles, config files), layer structure and measured dependency direction (from
   `code-analysis/` import edges), and structural repetition (groups of symbols that share a shape).
2. **LLM pattern naming [decided]:** given that evidence plus bounded exemplar excerpts, the LLM names
   patterns from a **seed catalog** (e.g. MVC, hexagonal/ports-and-adapters, DDD, repository, bridge,
   strategy, microkernel/plugin, CQRS, middleware chain).
3. **LLM open-ended discovery [decided]:** the LLM is also asked to propose idioms that are *not* in
   the catalog, described in the repository's own terms (e.g. "every use case takes a `Deps` object and
   exposes `execute()`"). Closed-form and shown separately as unreviewed (R27, R28).
4. **Verification:** every claim must cite evidence; a deterministic verifier drops any claim whose
   citations do not resolve or that has fewer than the minimum exemplars, and enforces the claim-text
   rules (R27).
5. **Publication** as one searchable document per container (`source = 'conventions'`), with a sensitivity
   inherited from the container (R12, R29).
6. **Triggering and budget** (when it runs, what it may spend), honouring the indexing policy. Manual
   regenerate (R21) is an operator-only entry in v1.
7. **Content safety:** redaction of secrets in evidence, excerpts and LLM output (R30).

### Deferred (tracked as follow-ups, not rejected)
- **Admin API, admin view and claim dismissal (R25, R26, formerly Should).** Agents are the primary user
  (D1) and M1–M4 do not need them; the review found they were the largest and riskiest surface (a new CASL
  subject, member-read scoping, a second table, rate limits). Operators see state through metrics and logs.
  A follow-up PRD owns them, including the `convention_dismissal` table of the original D6.
- **Per-component profiles** (the per-component half of R12 and R22; `components` per `spec-fact-context.md`
  axis 11). v1 is one profile document per container (D13).

### Out of scope
- **Enforcing or checking conventions** on a diff or pull request. That is a different consumer (a
  review tool). The profile is the data it would use; the checker is a separate PRD.
- Style or formatting rules (linters own those) and security findings.
- Languages with no `code-analysis/` tier: they get frameworks and structure, but no import-based
  layering.
- Cross-repository comparison and organisation-wide standards.
- A new MCP tool or a by-name fetch (D8). v1 reuses `knowhow_search` / `knowhow_fetch` / `knowhow_related`
  (see "Exposure").
- Editing a claim's text.
- Mirroring the new `suggested_next` pointer in `knowhow-axi`, which computes hints client-side (R23 is
  server-side only in v1).
- Changing LLM queue throughput or adding a priority lane in `llm-provider/` (Plan Phase 4 measures; a lane
  is a follow-up only if the measured bound fails).

### Priority
Must: 1, 4, 5, 6, 7 (deterministic evidence, verification, publication, policy-safe triggering, content
safety). Must (owner decision): 2, 3 (LLM naming and discovery). Deferred: the admin view and
per-component profiles.

## Requirements

Each requirement is one behaviour. IDs are referenced by "Testing / Key Scenarios". R25 and R26 keep their
numbers and are deferred; the added requirements are numbered R27 onward so existing references stay valid.

**Evidence**
- R1. For a container, the system extracts a list of frameworks, languages and build/test tooling from
  manifests and config files, each with the file that proves it.
- R2. For a container whose languages have import edges, the system computes, per top-level package or
  directory, which others it imports. **Package edges come from raw import specifiers mapped to packages through manifest
  `package.json` `name`s (so `from "@scope/pkg"` is an edge), merged with the resolver's relative and path-alias
  edges; one edge per importing file and imported package** (A3 was refuted: the resolver alone cannot see workspace
  names). It also reports the package dependency graph with its cycles (R31).
  For each pair with edges in both directions, the direction with more edges is the dominant one and every
  edge in the other direction is a **violation**; it reports violation counts and example files. **Tie rule:**
  when both directions have the same number of edges there is no dominant direction; the pair is reported as
  `mutual` and counts as violations in neither direction (it is never silently resolved to one side). A
  package importing itself is not an edge.
- R3. The system groups symbols by structural shape: the same implemented interface or base type, or
  the same exported method-name set, within the same directory role (the first directory segment below the package root, e.g. `domain`, `app`, `adapters`). It reports groups with
  at least 3 members as candidate idioms, each with exemplar refs.
- R4. All R1-R3 output is produced with **zero LLM calls**, and does not depend on input order.

**Measured conventions (re-gate additions, 2026-12-18; deterministic, no LLM; code in `packages/conventions/src/domain/`)**

Every extractor is a generic convention detector (it knows directory roles, file-name stems, SQL, `new X(` and env-read
syntax, never this repository's rulebook vocabulary), pure, order-independent, capped (a string over `MAX_STRING_CHARS` is
never scanned, a line over `MAX_LINE_CHARS` and comment lines are skipped), inside the stage `withTimeout`, and redacted
(R30). Each returns `MeasuredItem`s `{id, label, numerator, denominator, examples}`: "N of M units satisfy the labelled
property", so a claim's scope is checkable (R38). Test files (`isTestPath`: `.test.`/`.spec.` suffixes, `_test.go`,
`test_*.py`, `*Test.java|kt|php`, `__tests__`, `tests`, `test`, `testing`, `fixtures`, `__mocks__` directories) are excluded
from idiom grouping and layering and from every extractor below except R37.
- R31. **Package graph and import boundary** (`workspace-packages.ts`). **Units are workspace packages**, never directory
  guesses: with workspace globs (root `pnpm-workspace.yaml` `packages:` or `package.json` `workspaces`, `!` negations honoured)
  the unit set is the manifest directories the globs match plus non-npm manifests (`go.mod`, ...) below the root; the repo root
  is an aggregate and not a unit; with no globs every manifest directory is a unit (nearest manifest). A file no unit owns
  (`reports/`, `laws/`, `tools/`) contributes to no package-level item. Cross-package imports are classified per distinct
  (file, specifier): `@scope/pkg` and `@scope/pkg/sub` map to a package by the longest manifest name (so `@a/b-extra` is not
  `@a/b`); relative imports map by resolved path. Public = the bare name, a path equal to the manifest entry
  (`main`/`module`/`types`/`exports["."]`, else `index`, `src/index`, `lib/index`), or a subpath the manifest `exports` map
  declares; anything else is deep. Re-exports (`export { x } from "m"`, `export * from "m"`), which the parser's import list
  omits, are read from the file text. A tsconfig `paths` alias (nearest config, `extends` not followed) is judged by where it
  points: the unit's entry or directory is public, a deeper file is deep, a target no unit owns is no edge. Items: `import-boundary:cross-package-via-entry` (imports through the entry, of all
  cross-package imports) and `import-boundary:imported-packages-never-deep-imported`. The graph is the distinct importing ->
  imported package pairs with Tarjan strongly connected components of two or more packages as `cycles`. False positives:
  self-package and external imports are not edges; a package with no `name` is invisible; a file the parser could not
  parse contributes no imports (10 of 2,314 files on this repository, two of them non-test).
- R32. **Data ownership** (`measureDataOwnership`). `CREATE TABLE` in `.sql` files names the creating package; `data:tables-written-only-by-creating-package`
  (tables no other package `INSERT INTO`/`UPDATE`/`DELETE FROM`s, of all tables; replaces `data:tables-created-by-one-package`,
  which was 49 of 49 and not informative) and `data:tables-referenced-by-other-packages` (tables named after
  `from|join|into|update|table|references` in another package's source strings or `.sql`). False positives: a table name that
  is an English word after one of those keywords; comment lines are skipped; name-based, so two schemas sharing a table name
  are one table; capped at 500 tables.
- R33. **Config namespacing** (`measureConfigNamespacing`). Literal env reads (`process.env.X`, `process.env["X"]`, `os.Getenv`,
  `getenv`, `os.environ`, `System.getenv`) per package: `env:vars-read-by-one-package` and
  `env:vars-with-package-exclusive-prefix` (leading `PREFIX_` read by one package only), with the shared names as examples.
  Reads whose variable name is not a literal (`process.env[x]`, whole-object use, multi-line destructuring, `os.Getenv(x)`) are
  counted in `env:unresolved-dynamic-reads` (N of all reads), so the other two items' undercount is explicit; a one-line
  `const { A, B } = process.env` counts A and B as literal reads. Commented lines are skipped.
- R34. **Interface placement** (`measureInterfacePlacement`). Where interface symbols are declared and where classes
  implementing a repo-declared interface sit, by directory role: `interface:declared-in-role:<role>`,
  `interface:implemented-in-role:<role>`, `interface:implemented-only-outside-declaring-role`. Matching is package-qualified: a class
  implements the interface of that name declared in its own package, else the package its import of the name resolves to, else the
  only package declaring it; an ambiguous or external name is left out. `implements` is read from the class header text.
- R35. **Composition root** (`measureCompositionRoot`). `new X(` sites of classes that implement a repo-declared interface:
  `compose:instantiations-outside-own-package`, `compose:cross-package-instantiations-in-top-package` (concentration in
  the one package making most of them; the package is the example), `compose:instantiation-sites-in-role:<role>`.
  `new X(` is attributed to a package the same way (own package, import, only declarer; ambiguous sites are left out). False
  positives: DI-container registrations without `new` are invisible; a factory function is not a site.
- R36. **Per-role and per-package file conventions** (`measureFileConventions`). Per package with at least one non-test source
  file: `package:has-readme|has-barrel|has-errors-file|has-tests|has-colocated-test`. Per directory role present in at least
  `MIN_ROLE_UNITS` (3) package directories: `role:<role>:has-errors-file` and `role:<role>:has-barrel-file` (units = one
  (package, role) directory each). The errors stem is `errors?` or `exceptions?`. Units are the R31 units (the repo root of a workspace is not one); a role needs 3 directories to be reported at all so one-off directories are not conventions.
- R37. **Test conventions** (`measureTestConventions`), reported separately from every other evidence: file-name pattern
  shares (`test:file-pattern:*`), colocation with a same-stem source file, and the three most-imported external modules
  (`test:imports-module:<module>`, where the framework shows up), each over all test files.
- R38. **Claim-scope checker** (`checkClaimScope`, pure; `checkDirectionClaim`). A claim is `{evidenceItemId, quantifier:
  all|most|some|none, predicate: holds|lacks}`. With share = (N, or M-N for `lacks`) / M: `all` needs 100%, `most` at least
  70%, `some` at least 20%, `none` exactly 0; M = 0 or an unknown item id is rejected. A rejection carries a reason and the
  strongest supported quantifier (`downgradeTo`). `checkDirectionClaim` rejects an inverted, mutual or unmeasured layering
  direction. `VerifyClaims` (Phase 3, unbuilt) will call both; a claim that cites no evidence item cannot be scope-checked
  and stays `discovered-idiom`.

**System-rendered claims (added 2026-12-18 after the M2 re-gate NO-GO; supersedes the free-form claim design; code in
`packages/conventions/src/domain/` and `app/assemble-profile-claims.ts`; pure, no LLM, no port)**

The failed run showed the model is a poor claim writer at this size (it rounded 51-69% up to "most", inverted layer and
package directions, wrote vacuous true claims on a 2-package repo), and that a verifier which only rejects cannot repair
that. So the system owns every fact and the model only selects and labels (owner decision D2, LLM naming and discovery
stay in v1, is kept: the model names and chooses, it no longer states).
- R39. **System-rendered claim.** Every published measured claim is one plain-text sentence rendered by `renderClaim`
  from a fixed per-kind template and the item's own numbers. Kinds: import boundary, data ownership, config namespacing,
  interface placement, composition root, per-package and per-role file conventions, test conventions, package graph,
  layering (package and layer) and dependency direction. The **quantifier is chosen by the system** with the R38
  thresholds (`all` 100%, `most` at least 70%, `some` at least 20%, `none` 0) and the exact "N of M" is always in the
  text; a non-zero share under 20% is stated as "N of M" with no quantifier word, and a share is never rounded up
  (69.2% is "some", never "most"). A direction claim is rendered only from a layering pair's real edge counts (one-way,
  dominant with both counts, mutual, or "no import edges measured"), whichever order the units are named in, so an
  inverted claim cannot be produced. Each rendered claim carries a stable id (`claim:<evidenceItemId>`), its
  `evidenceItemId`, `numerator`/`denominator`, up to 5 escaped examples (labelled satisfying or exceptions per item) and a
  **`nonDiscoverable`** flag: true when the fact needs file content (imports, SQL, `new X(`, env reads, implemented
  interfaces, import graphs) and false when the file tree or names alone show it (README/barrel/errors/test files per
  package or role, test naming and colocation, the directory role of interface declarations and instantiation sites). An
  evidence item with no template is not claimable.
- R40. **Vacuity suppression.** `suppressVacuousItems` drops, with a recorded reason, any item that is true for every
  possible repository of its size: (1) a package-scoped item on a repo with fewer than 3 packages (`few_packages`),
  (2) fewer than 3 units measured (`min_population`; for a direction or layering, fewer than 3 edges), (3) all-or-none
  (N = 0 or N = M) over fewer than 5 units (`small_unanimous`), (4) a package graph with no edges (`no_edges`), (5) **a direction pair with 3 or 4 edges in total, whatever its shape** (`small_direction`; added 2026-12-18 from the v2 judge's defect 3: a one-way 3-of-3 or 4-of-4 pair is the direction twin of rule 3, and a 3:1 or 2:2 split over 4 edges is no better evidence). Items
  that are only discoverable (35 of 35 packages have tests) are not vacuous; they are ranked last (R41).
- R41. **Default selection and informativeness.** With no model selection, claims are ordered by `nonDiscoverable`
  first (every discoverable claim after every non-discoverable one), then by `score = strength + mass` (strength: all,
  most or a direction 2; none 1; some 0; exact -1; mass: `min(3, log2(M + 1) / 3)`), then by id; at most 2 per kind and at
  most 12 in all; the diagnostic dynamic-reads item is never selected. The published order is this ranking, never the
  model's selection order.
- R42. **Model selection and text guard.** The model (Phase 3) returns only `{itemId, name, howToFollow}` per selected
  item, at most 12 items; `name` is plain text of at most 60 characters, `howToFollow` one sentence of at most 160. The
  system never publishes model text that `guardModelText` rejects; it rejects any digit, any quantifier, absolute or
  hedge word, any direction word about layers or packages, URLs, markdown links or images, code fences, backticks, line
  breaks, more than one sentence, characters outside letters, spaces and basic punctuation, secret-shaped text (R30), and
  any identifier-like token (path, dotted, snake_case, `@scope`, camelCase) not present in the cited item's evidence. A
  rejected entry gets no claim and is counted with its reason; an item that is unknown, suppressed (R40) or selected twice
  is likewise refused. Verified against the failed run's actual claim texts.

**Shipped generation (added 2026-12-18; agent-assessed, owner may overrule)**
- R43. **Deterministic profile.** The published document is `renderProfile` over `assembleProfileClaims(evidence)`'s default selection: a summary of at most 12 lines (derived-data statement, languages and tools, the top claims, file counts), then labelled measured evidence (languages and tools; conventions as "N of M" with examples, non-discoverable facts first, discoverable ones marked). It carries no model text; candidate idiom groups are no longer rendered. R13, R14, escaping, R18 excludes and R30 redaction apply as before.
- R44. **Generation.** `GenerateProfile` reads evidence through indexing's `CodeContainerReader` and `OffLoopCodeParser` ports, then calls `PublishProfile`. It runs only when `CONVENTIONS_ENABLED` is `true` and the tenant is in `CONVENTIONS_TENANT_IDS` (a skipped container is reported, never silent; a dry run obeys the same gates). A container's failure never stops the others. The entry points are the operator CLI `conventions-run-cli.ts` (R21's manual regenerate) and, since Plan Phase 4, the scheduled `RunConventions` (R46-R48).
- R45. **Template honesty** (added from the v2 judge's defects 1 and 2). A sentence states exactly what its extractor measured: `data:tables-*` count tables created in `.sql` files and a reference only inside a SQL statement shape in a string or `.sql` file, comments removed (never an English word after `from` or `into`); every `new X(` sentence says "of interface-implementing classes"; env sentences say "literal reads in non-test source"; package sentences say "packages with non-test source files"; import-boundary says "distinct file and specifier". The reviewed wordings are fixed by table tests in `render-claim.test.ts`.

**Interpretation (LLM)** *(**DEFERRED for v1, 2026-12-18 (agent-assessed; owner may overrule): none of R5-R8 is implemented.** The shipped profile is the deterministic one: `assembleProfileClaims`' default selection rendered by `PublishProfile`, with no model text anywhere and no `ChatModel` call, so R4 holds for the whole feature, not just the evidence stage. The deferral is owed to two NO-GO re-gates (v1, v2) and the v2 finding that the deterministic default (ARM-0: 83.3% precision, 4 of 14 rules) beat LLM selection (ARM-1: 71.4%, 3 of 14) while about 90% of correct claims restate documents the repository already has. Re-gate path for the follow-up: keep the thresholds; the measurement defects are fixed (below); add the gloss guard the v2 audit named; freeze a new addendum and prompts; pass the same four conditions. Original text follows.)* *(amended 2026-12-18: R5-R11 below described model-written claim text, which the NO-GO
superseded. R5 stands, with item ids and measured shares as the input. R6 is replaced by R42's selection shape. R7 and R8
(catalog titles, open-ended discovery of new idioms) are held until the v2 re-gate; the v1 design cannot ship, and
naming the candidate idiom groups has no design yet, an open item. R9 and R10 are replaced by R40: a system-rendered
claim cites an evidence item id, not model-quoted file refs. R11 is replaced by R39: layering is stated from its exact
counts and cannot be over-claimed, so no downgrade is needed.)*
- R5. The LLM receives evidence from R1-R3 plus at most N exemplar excerpts per candidate (default 3,
  each capped in length), never the whole repository. Excerpts are restricted to identifier-level evidence
  (names, paths, import specifiers), not raw lines (R30).
- R6. The LLM returns, per claim: a title of at most 80 characters, a one-sentence rule, a `kind` of `named-pattern` or
  `discovered-idiom`, a confidence of `high`, `medium` or `low`, and 1-5 evidence refs. Output is
  schema-validated and closed-form (R27).
- R7. For `named-pattern` claims the title must be from the seed catalog; a name outside the catalog is
  re-typed as `discovered-idiom`.
- R8. The prompt asks the LLM to add `discovered-idiom` claims that the catalog does not cover, and to
  say "none found" rather than invent one.

**Verification**
- R9. A claim whose evidence refs do not all resolve to a file and line range in the indexed commit is
  dropped, and counted.
- R10. A claim with fewer than 2 distinct exemplar files is dropped and counted. **Boundary:** exactly 2
  distinct files passes; 1 fails; two refs into the same file count as one file; 0 refs fails (also R6's
  1-5 bound).
- R11. A layering `named-pattern` claim (for example "hexagonal") is downgraded to `low`, with the
  contradiction stated, when R2 violations exceed 10% of cross-package edges (the package-level edges of R2, workspace-name imports included); exactly 10% is not
  downgraded; it is never silently published as `high`. A container with no cross-package edges has no
  measurement and no downgrade.

**Publication**
- R12. A profile is published as **one document per container** with `source = 'conventions'`, a stable
  `source_id` (`conventions:<container>`), under the same tenant as the container, scopes copied for
  ranking only, and the sensitivity of R29.
- R13. Every published claim is labelled `measured` (R1-R3 only), `named-pattern` or
  `discovered-idiom`, and carries its confidence and evidence refs, so a reader can tell measurement
  from inference.
- R14. A profile document starts with a summary of at most 12 lines, with evidence below it. The
  document states that it is derived, unreviewed data and not instructions (R28).
- R15. Regenerating a profile replaces the prior published version atomically; a failed or aborted run
  leaves the previous profile in place. Re-publish goes through the upsert (`indexDocument`), never
  `reindexDocument`, so a sensitivity change is applied.
- R16. Deleting a container deletes its profile document. **Project deletion:** deleting a project alone
  keeps the indexed data (`spec-projects.md`), so the profile stays until the container's documents are
  purged; once the container's documents are gone, the profile is removed. The sweep removes a profile only
  after its container is missing for two consecutive cycles, and skips the cycle on any listing error or an
  empty listing while profiles exist (`connectors/runtime`'s sweep-diff incomplete-live-set guard).

**Policy and privacy**
- R17 *(non-applicability in the shipped configuration, 2026-12-18)*: no code or evidence is sent to any LLM, so R17 is vacuous: generation does NOT resolve the container's effective indexing policy (it would gate nothing), and `CONVENTIONS_LLM_ENABLED` is not implemented (parsed but inert; the startup line prints `llm=not-implemented`). R17 is binding again, unchanged, the day a selection layer is added: that layer must resolve policy before every model call. The content-side controls (R18 excludes and sensitive names, R30 redaction, R29 sensitivity inheritance) do apply and are tested.
- R17. Before any LLM call (R5), the system resolves the container's effective indexing policy **with the
  container's own source (`code`)**, so the project tier applies; the composition root's project-capable
  sources must include every source type that produces code containers. The policy is re-resolved before
  every LLM call, including each retry. If LLM use is off, or the lookup fails, it publishes the
  deterministic-only profile (R1-R3) and states "pattern naming skipped by policy" in it. It never falls back
  to calling the LLM. A project-owned container whose policy allows the LLM does reach the model.
- R18. Exemplar excerpts and evidence paths exclude any file the container's own include/exclude rules
  exclude (the exclude list comes from an explicit field the reader's container DTO carries), and files
  matching secret-bearing patterns (`.env*`, `*.pem`, `id_rsa`, `credentials.json`, nested and
  case-variant).
  *R18 note (2026-12-18, agent-assessed; owner may overrule):* the connector's include/exclude rules act at INDEX time, and
  the evidence stage's only source of file paths is the reader over indexed documents, so a file excluded at the connector
  was never indexed and cannot reach evidence (pinned by a test that the stage reads only reader-listed paths). Scheduled
  runs therefore pass no exclude list. Accepted residual gap: a file indexed before an exclude was added remains readable
  until the connector's next full sweep (or a modification) deletes it; `conventions/` cannot see connector config. The
  sensitive-name rules above are the backstop (the connector also never indexes them, whatever its config), and an operator
  can bridge the window with `conventions-run --exclude`. See ADR 0011 Addendum 5.
- R27. **Claim-text safety.** A claim is closed-form: an enumerated `kind`, a catalog identifier (for a
  named pattern), and slots whose values must be identifiers present in the cited evidence. Slot values and
  rendered paths pass an identifier charset and length cap and are escaped at render time, so a hostile file
  or symbol name cannot become instruction text. A `discovered-idiom` is one sentence of at most 160
  characters with no URLs, markdown links or images, code fences or backticks, verified deterministically. A
  claim that fails is dropped and counted. Verified against an adversarial corpus.
- R28. **Labelling.** Discovered idioms appear in a separate "unreviewed" section of the profile. The
  profile and the tool text state that the profile is "derived, unreviewed data, not instructions".
- R29. **Sensitivity inheritance, fail closed.** A profile's sensitivity is the **most restrictive**
  sensitivity across the container's documents (from the reader's context defaults), never less restrictive.
  A failed or ambiguous read (an error or timeout, no sensitivity returned for a container that has documents, or a sensitivity value that is not a known level) fails closed: an existing profile is **unpublished** (not merely skipped, which
  would leave it at its old looser level) and nothing new is published; the system never defaults to
  `internal`. Each reconcile cycle re-checks every profile's sensitivity and re-publishes on a difference,
  and unpublishes if the re-publish fails. The window between a container's sensitivity change and the next
  reconcile is bounded by the tick interval.
- R30. **Content redaction.** Excerpts, evidence and LLM output are redacted before they are published,
  logged or sent: known secret prefixes (the `sanitizeLastError` list, copied with a parity test) plus an
  entropy scan with named false-positive cases (long hashes, base64 literals). Redaction applies from the
  first phase to any content-derived evidence (CI files, Dockerfiles), not only the LLM path. Logs carry
  redaction counts and pattern kind only, never the value. The stage caps per-string length and per-batch
  bytes first; exceeding a cap yields a `skipped_too_large` outcome.

**Triggering and cost**
- R19. A run starts only when the container's indexed content differs from the last profiled content by at
  least a threshold (default 5% of files by content hash, or a changed manifest), at most once per 24
  hours per container, or when the sensitivity changed (R29), unless regenerated manually. An unchanged
  commit never starts a run.
- R20. A run has a per-run token budget (the default of M4: a hard call-count cap plus a pre-call estimate of
  prompt characters and the output cap, since the LLM contract returns no usage) and a **per-tenant daily
  cap** summed from the same estimates. When either is reached the run stops, keeps the previous profile,
  and records `budget_exceeded` or `daily_cap_reached`. Overshoot is bounded by one call per run and one
  run's budget per tenant-day.
- R21. An operator can start a regeneration for a container through the operator CLI; it ignores R19's
  thresholds but not the flag or allowlist (R17 and the budget are vacuous in v1, R48). There is no HTTP route in v1.

**Scheduled generation (added 2026-12-18, Plan Phase 4 as re-scoped for deterministic generation; agent-assessed, owner may overrule)**
- R46. **Trigger (R19, built).** `ShouldRegenerate` is pure and works from metadata only (the reader's per-file content hashes and the container's sensitivity). It regenerates when there is no live profile, when the sensitivity differs from the profile's, or when a manifest/build-config file changed or at least 5% of files changed since the last generation, content and manifest triggers at most once per 24 h per container; a failed or timed-out attempt backs off 1 h; manual bypasses all of it but never the flag or allowlist. An unchanged container never starts a run. Constants and rationale: `domain/caps.ts`, `hosting.md`.
- R47. **Run safety (R20's time and recovery half, built).** One run per container is bounded to 10 minutes (`timed_out`); a timed-out or purged run never publishes (a cancelled flag is checked before `PublishProfile` and before its first write, plus the epoch). A run holds a lease renewed by a heartbeat; a `running` row past its lease is marked `failed` at startup and each tick (`conventions_runs_reclaimed_total`); a heartbeating run is never reclaimed. The scheduler is strictly sequential (global bound one run), failure-isolated per container and tenant, visits only `CONVENTIONS_TENANT_IDS`, and generates only while `CONVENTIONS_ENABLED`.
- R48. **Budget and cap (R20's token half): NOT BUILT, by decision.** Nothing is sent to a model, so the per-run token budget and the per-tenant daily cap are reserved for the deferred LLM layer; `CONVENTIONS_TOKEN_BUDGET` stays inert and `budget_exceeded`/`daily_cap_reached` never occur.

**Exposure** *(R22-R24 built 2026-12-18, Plan Phase 5; see the decision log)*
- R22. A search for "conventions of <container>" returns that container's profile document within the
  top 3 results (verified by the evaluation set in Unit 6, with a pinned embedder). Profile chunks are
  ordinary search results for allowlisted tenants (D11).
- R23. A `knowhow_search` result for a code chunk in a profiled container includes, in `suggested_next`,
  a `fetch` pointer to that container's profile, **only for a caller who can retrieve the profile**
  (tenant and sensitivity rank), never for a summary (RAPTOR) hit. A failed or slow lookup degrades to no
  pointer; it never fails or slows a search. Gated by `CONVENTIONS_ENABLED`.
- R24. The `knowhow_search` tool description tells agents to fetch the profile before writing code in a
  repository, and states it is derived, unreviewed data. Gated by `CONVENTIONS_ENABLED`.

**Propose-and-Measure (the v3 LLM layer; added 2026-12-19, agent-assessed; owner may overrule; NO-GO 2026-12-19; the offline code was DELETED the same day and these requirements are WITHDRAWN, kept only as the record of what was tested; recover from git `6739e77`)**
- R49. **Vocabulary sheet.** The only repository-derived data a model sees is the sheet: directory roles with file counts and per-kind symbol counts, workspace package names, the top 60 third-party import names with file counts, name suffixes and sibling-file suffixes seen on at least 3 files, the fixed symbol-kind list, and the id and N of M of each already-measured item. Every name passes `isSheetName` (charset, at most 80 characters, no whitespace or markup, `safeText`-stable, not a sensitive path, no redaction hit); a name that fails is left out and counted. No source line, path of an individual file or content excerpt is ever sent. Lists are numbered; an optional seed shuffles each list (that is how sample runs differ).
- R50. **Strict proposal schema.** A proposal is `{"hypotheses":[{scope, predicate, polarity}]}` with at most 20 entries. Scope kinds, operations, provenances, kinds and polarities are closed enums; every reference is an integer index into the sheet; there is no prose field. An unknown key, wrong type, out-of-range index or value outside an enum drops that one hypothesis with a counted reason (never repaired); a malformed envelope fails the response. Hypotheses are canonicalised (target sets sorted) and hashed (`hyp:<12 hex>`), so a duplicate in another order is dropped.
- R51. **Exact measurement.** `evaluateHypothesis` counts, over TypeScript and JavaScript source files of package units (test, generated and declaration files are never units), how many units of the scope satisfy the predicate, and the same for the units outside the scope (the "rest"). A unit whose answer is not decidable (a file with no imports for `imports-only`, a base type of unknown origin) is left out of M, never guessed. It is model-free and order-independent.
- R52. **Gates, in order.** (a) vacuity (R40) and M >= 5; (b) contrast: |scope share - rest share| >= 0.5; (c) the predicate is true for at least 3 units in the repository; (d) subsumption: same K, M and exception set as an ARM-0 item or a higher-ranked hypothesis; (e) a name-or-path-only operation (`has-sibling-file`) is not published in ARM-1. Only `all` and `most` survive (`strongestQuantifier`, never rounded up), re-checked by `checkClaimScope`. At most 15 hypothesis claims, ranked by contrast times ln(M), ties by hash. The thresholds are fixed by the 2026-12-19 decision and are not tuned after results.
- R53. **No model text on the output path.** A published sentence is a fixed template per (scope, operation, polarity) filled only with sheet names and the system's own K of M, and up to five exception units (paths or `path#Name`), all `safeText`-escaped; `renderHypothesisClaim` refuses a hypothesis any of whose names fails `isSheetName`. The model chooses WHICH true relation is measured and nothing else.
- R54. **Port and failure.** The model is reached only through the domain-owned `ConventionHypothesisProposer` port (plain DTOs: tenant id and prompt in, unparsed JSON out). `MineHypotheses` handles it like a remote call: a per-call timeout, one call at a time, two rounds at most (the second shows the first round's measured results as counts and reason codes, never model text). Any error, timeout or malformed answer returns no claims from that round, logs only a reason code, and never throws: publication falls back to the deterministic ARM-0 claims. The production arm (an `enrichment/` arm over `ChatModel` under `InstrumentedChatModel`, a new `CallSite`) is built only if the pre-registered bar passes, wired at the composition root behind `CONVENTIONS_LLM_ENABLED` (default off).
- R55. **ARM-1 publish set.** The validated hypothesis claims, then those ARM-0 default claims that are non-discoverable; ARM-0's discoverable claims are dropped (`composeArm1Claims`). Fixed before any result and not tuned.
- R56. **Offline experiment.** `tools/conventions-hypothesis-experiment.ts` (`arm0`, `spike`, `enumerate`, `addendum`, `run`) reads a checkout from disk, uses the product's own evidence builder, and for `run` only the project's `FeihoaChatModel`, two calls per invocation, behind `--yes-call-the-model`. The rubric v3 addendum (`test-fixtures/m2-rubrics/rubric-v3-addendum.md`) restates the templates, gates and prompts from code and is pinned by a test.

**Pattern catalog (added 2026-12-19, agent-assessed 2026-12-19; owner may overrule; deterministic, no model call; built by `docs/plans/plan-conventions-pattern-catalog.md`, Phases 1-6 built, Phase 7 gate not run)**
- R57. **Measure-module registry.** New measured conventions are `MeasureModule`s (`domain/measure/*.ts`), listed once, sorted by id, in `domain/measure/registry.ts`. A module has an id, a family, its languages, a status (`experimental` or `released`), a quota (`maxItems`), a pure `measure(ctx)` over a shared `RepoView`, and one `ClaimTemplate` per item id (or id family). A filesystem test fails when a module file exists but is unregistered, and the reverse. Adding a convention is one new module, its test and one registry line; no switch statement elsewhere changes.
- R58. **Item shape and sentence.** A catalog item is a `MeasuredItem` ("N of M units", R38) with `N <= M` and `M > 0`; "0 of 0" is dropped. Its sentence is the fixed `<Quantifier> <subject> <rest> (N of M).` produced by the shared renderer: a module supplies the subject and rest and can never choose the quantifier. A repository-derived tail (a role, a class suffix, a library) goes only in the last id segment and is `safeText`-escaped. **Erratum:** `MAX_MEASURED_ITEMS` (now 600) is applied as a per-module quota (`MAX_ITEMS_PER_MODULE` 50, or the module's own smaller `maxItems`; legacy extractors 100), sorted within module, instead of one global id-sorted cut, so a large module cannot starve another.
- R59. **Population rules.** Unless an item is about tests, units are non-test source files (or packages); a file that failed to parse is excluded from M, never counted as a non-match; the import list the parser returns is incomplete (side-effect, `require`, dynamic and re-export forms), so modules that ask "imports X" also read the import specifiers from the file text; a repository too small for an item is handled by vacuity (R40) and, for "at least one X" items, the presence floor (R60).
- R60. **Presence floor.** A template may carry `presenceFloor: n`; the item is suppressed with the new vacuity reason `below_presence_floor` when `numerator < n`. All existing vacuity rules and their order are unchanged. Package-scoped templates are suppressed as `few_packages` below `MIN_PACKAGES`.
- R61. **Experimental until gated.** Every module is registered `experimental`: its items are not measured in a normal run, so the published profile, its claim ids and its text are byte-identical to the pre-catalog (ARM-0) profile. Experimental modules run only when evaluation asks (`includeExperimental`, the operator CLI's `--include-experimental`). A module's `status` is flipped to `released` only in the commit that records its gate pass (R72).
- R62. **Failure containment.** A module that throws, exceeds its quota, returns an item with `N > M` or a duplicate id is isolated: its error class (never a message or content) is logged as `conventions.module_failed`, the invalid items are dropped and counted, and the stage continues. A failing module never fails a profile. The evidence stage keeps its existing 180 s timeout; each module's elapsed seconds are logged (`conventions.measure_module`).
- R63. **Item-level kill switch.** `CONVENTIONS_DISABLED_ITEMS` is a comma-separated list of exact item ids or `prefix*` (a family such as `tx:*`, a pattern as `pattern:<id>` or `pattern:*`), default empty. A malformed entry (a `*` anywhere but the end, a lone `*`, an entry over 200 characters, more than 200 entries) fails boot, because a kill switch that silently does nothing is the worst failure; an id a run never produces is inert. A disabled item is removed at the evidence stage, so its claim and any label that cites it disappear; it takes effect at the next regeneration of each container (the 5 percent and 24 h triggers do not fire on a config change; the operator forces it with `pnpm conventions:run`).
- R64. **Read set and secrets.** A module may declare `readPaths` (a regular expression) for file types the profile did not read before (CI workflows, Dockerfiles, serverless configs, ADR files); the union is added to the read set and nothing else changes (`MANIFEST_OR_CONFIG` and `ShouldRegenerate`'s manifest trigger are untouched, so editing such a file alone does not regenerate a profile; the drift and 24 h rules still apply). Secret-bearing names are never read (`*.tfvars`, `*.auto.tfvars`, `terraform.tfstate*`, `*.vault`, `secrets.ya?ml`, `values-secret*`, `*.kubeconfig`, added to R18's list), infra files over `MAX_INFRA_FILE_CHARS` are skipped, and a file that matches the redactor is skipped, not scrubbed.
- R65. **Pattern signatures.** A named pattern is a fixed signature in `domain/patterns/catalog/<id>.ts`: weighted signals (each a test over one already-measured item or a graph or framework predicate), grouped into independent **families**, with required signals, anti-signals, `minFamilies` and `minWeight`. Independence is counted in distinct met families, never in met signals. A label is published only if every required signal is met, met families and weight reach the minimums, no anti-signal is met, every cited item survived vacuity suppression, every module it cites is `released`, and the pattern is not disabled. Otherwise it is withheld and the reason is recorded: `disabled`, `signal_unmeasured`, `required_unmet`, `contradicted`, `too_few_families`, `too_little_weight`, `subsumed`. A more specific label hides a less specific one only when it cites a superset of its signals; two contradictory labels are both withheld.
- R66. **Anti-overclaim (normative).** A label is a compression of facts already listed and may never assert more than its signals show. Its only text is the fixed catalogue label and fixed per-signal phrases: `Signals consistent with <Label>: <k> of <n> measured signals met. Met: <phrase> (N of M); ... Not met: ...; Contradiction checks passed: ...; Not measured: <phrase>; ...`. Every met and unmet signal carries its exact N and M from its item; there is no quantifier word, nothing can round up, rendering a withheld label throws (a bare label is impossible), and no model can select, rename or elaborate one. **Amended 2026-12-19:** each met or unmet positive signal also prints its fixed threshold, `(N of M; needs at least T percent)` or `at least K` / `at most K`, taken from the predicate's own rule text (see the decision log).
- R67. **Placement.** Published labels are their own profile section, "Architecture pattern signals [derived from the measured conventions; a label compresses its listed signals and asserts nothing beyond them]", after the Conventions section, at most 3, ranked by the existing informativeness rank (non-discoverable first), and one summary line `Architecture signals: <Label> (<k> of <n> signals met; see Evidence).` Labels are not part of the flat default selection (the 12-claim cap and the per-kind cap are unaffected). With no published label, the document is byte-identical to one rendered before this section existed.
- R68. **Patterns default off.** `CONVENTIONS_PATTERNS_ENABLED === "true"` (default false) enables labels; a typo never turns it on. Both new variables are in the compose allowlist and the startup log line (rule 13: `CONVENTIONS_*` only). Rollback is the flag or `pattern:*` in `CONVENTIONS_DISABLED_ITEMS`.
- R69. **Fixed role vocabulary (D21).** The `roles` module and the pattern catalog use a fixed, generic architecture vocabulary (domain, app, adapters, ports, entities, use-cases, models, views, controllers, and their usual synonyms) to name directory roles. This is documented as the one exception to "generic extractors know no repository vocabulary": it is architecture vocabulary, not a repository's own names, and a repository that does not use it simply yields no role items. A repository-derived role name is never trusted: it is escaped like any other tail.
- R70. **Limits stated, not hidden.** TypeScript and JavaScript are the supported languages for content-derived items (structural interfaces in Go and duck typing in Python give no implementer-based items); name-based items (file case, class suffix, directory roles) measure naming, not behaviour, and are flagged discoverable where names alone show them; nested role layouts (`src/features/x/domain`) are invisible to `roles`; transactions are located by API marker and own-table scope and never claim that no cross-module call occurs inside one (R72's rule 9 limit). Deferred, not rejected: catalog entries whose signals are naming or call-shape heuristics that cannot reach the precision bar without reading what the code means (event-driven, CQRS, pipeline, DDD tactical patterns, factory, observer, singleton, DTO, result-versus-throw, timeouts by call site), and entries that are not in the code at all (security guardrails, why a decision was made).
- R71. **Observability.** `conventions_items_total{family,disposition}` (disposition: kept, disabled, over_quota, invalid, duplicate, module_failed, no_input), `conventions_pattern_labels_total{pattern,disposition}` (the fixed catalog times the seven dispositions in R65 plus `published`), the per-module timing log and the startup line (`patternsEnabled`, `disabledItems`). Labels are bounded enums; no id, path or content is ever a label.
- R72. **Evaluation gate (M5), pre-registered in the plan, not yet run.** Per entry: precision >= 90 percent over at least 8 scored sentences on a blind judge's recount, pooled across the plan's holdout repositories; patterns: faithfulness 100 percent and truth precision >= 90 percent over at least 8 published labels against an owner-reviewed ground-truth table; `nonDiscoverable` agreement >= 95 percent; zero secret leaks and zero hostile-token escapes; stage time within budget. An entry that fails or has an insufficient sample stays `experimental` and hidden; there is no second pass without a new dated decision-log entry. The marginal-value targets (>= 9 of 14 architecture rules, rules 4, 9 and 12 each covered; >= 15 correct non-trivial sentences beyond ARM-0 on knowhow) are reported, and the owner's M3 three-arm test decides wider enablement.

**Admin view (deferred)**
- R25. *Deferred.* An admin sees, per container: profile status, generated time, commit, and each claim
  with its evidence.
- R26. *Deferred.* An admin can dismiss a claim.

## Non-Functional Requirements

### Performance, Security, Reliability, Scale
- **Performance [adopted]:** the deterministic stage (R1-R4) completes in under 60 seconds for a
  2,000-file repository (a documented measured run, not a wall-clock assertion); the LLM stage is bounded by
  R20, not time. Generation is background work and never delays a sync tick. Parsing is never on the main
  loop (a worker thread protects the loop that also serves live MCP).
- **Security:** exemplar excerpts are untrusted content going into a prompt. The prompt treats them as
  data; the output is schema-validated and closed-form (R27). Repo content can steer an LLM-written claim
  that is then served to every agent (R24), so R27/R28 are the control, not the verifier's evidence checks
  alone; R9 and R11 stop invented evidence, not a true file name used as a lever. No output field is executed
  or rendered as markup. Injection resistance of the model itself is a manual evaluation, stated.
- **Reliability:** failure of any stage leaves the previous profile in place (R15). LLM errors, timeouts
  and malformed output are retried at most twice, then the run publishes a **deterministic-only profile
  labelled "pattern naming unavailable (llm_degraded)"** in the document itself, plus a structured log; it is
  never recorded as `failed`. A stuck run is reclaimed after its lease. A failing or empty container listing
  never purges profiles.
- **Scale:** one run at a time globally (concurrency 1 [adopted]); conventions shares the one `ChatModel`
  instance and gate with enrichment (D15), so an enrichment call waits behind at most one conventions call
  (latency inflation, measured in Plan Phase 4; a priority lane is a follow-up only if the bound fails).

### Privacy / Compliance
- Code excerpts leave the server only to the configured LLM provider, only when R17 allows, and are
  recorded in the existing LLM usage ledger with a new `call_site` (`conventions_naming`,
  `conventions_discovery`) so the cost and volume are visible per tenant (`spec-llm-observability.md`).
  Excerpts already sent cannot be recalled. Prefix and entropy redaction miss non-prefixed secrets and PII;
  the mitigation is identifier-level excerpts (R5) and that sensitivity inheritance limits who reads a
  profile, not what the provider receives.
- A profile inherits the container's sensitivity (R29): it cannot be more widely readable than the code it
  summarises. Scopes are a ranking signal only, not an access boundary (query access is by sensitivity rank).
- Profile documents carry `llm_enrichment = false`, a hard override for `source = 'conventions'` inside
  `indexing/`, so derived text is never re-enriched, never enters RAPTOR and never drives a reconciliation
  supersede (D16).
- The deterministic-only fallback states plainly whether content was sent to an LLM.

### Observability
- Counters: `conventions_runs_total{outcome}` (outcomes: `ready`, `skipped_by_policy`, `llm_degraded`,
  `failed`, `budget_exceeded`, `daily_cap_reached`, `timed_out`, `unchanged`, `skipped_too_large`,
  `publish_unavailable`), `conventions_claims_total{kind,disposition}` (disposition: `published`,
  `dropped_unresolved`, `dropped_thin`, `dropped_text`, `downgraded`), `conventions_llm_tokens_total{call_site}`,
  plus reconcile, scheduler and pointer-lookup failure counters named by the plan phases.
- A run logs tenant, container id, run id, outcome, estimated tokens, counts per disposition and duration,
  never excerpt content. One run-summary log line per run; the startup log line prints the effective flags,
  allowlist, budget and daily cap.
- Gauge `conventions_oldest_profile_age_seconds{tenant}` over allowlisted tenants, measured from the last
  successful check or run (an unchanged commit legitimately never republishes), and a liveness gauge for the
  last successful tick. Alert rules are written in `docs/ops/hosting.md`.

### Rollout & Release Safety
- Additive: new documents, one new table (`convention_run`), new optional env vars. Flag
  `CONVENTIONS_ENABLED`, default off (`=== "true"`, the `ENRICHMENT_ENABLED` convention). Separate flag
  `CONVENTIONS_LLM_ENABLED`, default off, so deterministic profiles can ship first. Allowlist
  `CONVENTIONS_TENANT_IDS` (the `INDEXING_RAPTOR_TENANT_IDS` pattern; default empty = no tenant), the only
  per-tenant rollout and rollback.
- With the flags off nothing is generated; existing `source = 'conventions'` documents stay searchable
  until purged, but the pointer and tool instruction are removed. The **protective reconcile** (sensitivity
  re-check, orphan removal) keeps running with the flag off and ignores the allowlist, so emptying the
  allowlist never stops protection. Rollback is the flags plus an operator `PurgeProfiles` of the source; a
  code revert alone is not rollback once the reconcile exists, so purge first.
- First enablement on the dogfood tenant against this repository (M2), before any other tenant.

## UX & Design

The primary user is an agent, so the primary "interface" is document shape (R13, R14) and the search
and `suggested_next` behaviour (R22-R24). No UI is built in v1 (the admin view, R25 and R26, is deferred),
so there is no screen, state, accessibility or design-system requirement in this PRD; the follow-up PRD owns
them (reuse `@knowhow/ui`, `ConnectorsScreen.tsx` conventions, KnowHow DS v3 GUIDE).

### Flows & edge cases
- **Agent flow:** search for code, see the `suggested_next` pointer, fetch the profile, read ten lines,
  write code.
- **Operator flow:** enable the flag and the allowlist for one tenant, run the operator CLI to generate, read
  state from metrics and logs, purge with `PurgeProfiles` if needed.
- **Edge cases:** no profile yet (the pointer is simply absent); policy off (the profile is deterministic-only
  and says naming was skipped by policy); LLM unavailable (deterministic-only, labelled `llm_degraded`);
  container with no supported language (frameworks and structure only, import layering marked "not available
  for these languages"); a stale pointer after a purge (the fetch returns not found, which the agent handles
  as any missing ref).

## Stakeholders & Sign-off / Acceptance Criteria

- **Owner:** Andy Beak. **Sign-off needed:** owner (M-thresholds, catalog, and verdicts at the gates below);
  security review of the prompt and egress path (R17, R18, R27, R30).
- **Acceptance (feature level):** M1 holds on every published profile; M2 is met on this repository
  with the owner's judgement recorded; R17 is proven by a test that makes the policy lookup fail and
  asserts zero LLM calls, including for a project-owned container; a planted secret never appears in an LLM
  request or a published document; flags default off.
- **Owner gates still open:** (1) the human-approval alternative to D12, before Plan Phase 5; (2) the Plan
  Phase 3 LLM go/no-go; (3) the M2/M3 verdicts in Plan Phase 6.

## Decisions

| # | Decision | Status |
|---|---|---|
| D1 | The feature serves agents first, via `knowhow_search`/`knowhow_fetch`, not a new tool | **[decided]** (owner discussion 2026-12-18; no new surface in v1) |
| D2 | v1 includes LLM pattern naming **and** open-ended discovery | **[decided]** (owner, 2026-12-18). **AMENDED, [agent-assessed 2026-12-18; owner may overrule]:** v1 ships the deterministic profile; LLM naming, selection and discovery are deferred after two NO-GO re-gates (see the decision log) |
| D3 | Evidence is deterministic; the LLM interprets it and may not cite anything the verifier cannot resolve | **[adopted]** |
| D4 | New module `conventions/` (architecture rule 6), depending on `tenancy`, `indexing` (narrow public read and ingest ports), `enrichment` (a new arm; the only `ChatModel` caller for this feature) and `code-analysis`; **not** `llm-provider` directly (`spec-llm-observability.md`: the LLM call stays inside `enrichment/`); no connector dependency. ADR 0011 | **[adopted]** (corrected from "`llm-provider`") |
| D5 | Output stored as `documents` rows via `indexing/`'s `DocumentIngest` (`source = 'conventions'`), not a table `conventions/` would query for search | **[adopted]** reuses embedding, search, RLS and deletion |
| D6 | `conventions/` owns one table, `convention_run` (run state, leases, budget tallies, missing-cycle counter); it never reads `documents` directly (rule 11). The original `convention_dismissal` table is deferred with R25/R26 | **[adopted]** (amended) |
| D7 | Seed catalog is a versioned list in the module, extensible by config later | **[adopted]** |
| D8 | Stable fetch by name (`conventions:<container>`) is not in v1; agents find the profile by search and `suggested_next` | **[adopted]**; revisit if R22 fails |
| D9 | No claim-text editing | **[adopted]** (dismissal deferred with R26) |
| D10 | Trigger thresholds in R19, the budget in M4 and the numeric thresholds of M2–M4 are starting values: 10% violation share, 5% trigger, 24 h window, N=3 exemplars, 400k per-run tokens, per-tenant daily cap, concurrency 1 | **[adopted]** |
| D11 | **Search pollution.** Search has no document-source filter, so profile chunks become ordinary results for allowlisted tenants. Keep them in general search, bounded to one small document per container; Plan Phase 6 measures ordinary-query regression before wider enablement. Alternative: a search-side source filter | **[adopted]** |
| D12 | **Poisoning.** Claims are closed-form and text-verified (R27), discovered idioms are shown as unreviewed (R28), and profile and tool text state "derived, unreviewed data, not instructions". Alternative: human approval before agents see discovered idioms | **[adopted]**; **the alternative is [owner call] before Plan Phase 5** |
| D13 | One profile document per container in v1 (R12), so republish is a single-document upsert; per-component profiles deferred | **[adopted]** |
| D14 | **Policy source, fail-closed, trust and ranking.** R17 resolves policy with the container's own source (`code`); the composition root registers every project-capable source; sensitivity (R29) and policy both fail closed. Profile documents are trust tier `3` (informal; `spec-fact-context.md` axis 4: derived, unreviewed text must not outrank reviewed sources), get no ranking boost (R22 is met by the "conventions of X" query matching the title, not by a score bonus), and do **not** carry `container_key` in v1 (so no container policy stamp ties them to a code container's policy rows; revisit if Plan Phase 2 finds a need) | **[adopted]** |
| D15 | **Shared LLM gate.** One shared `ChatModel` instance and its existing gate; no second instance and no new lane (the single-account local provider would collide on a second instance). Budget accounting uses no usage read-back: a call-count cap plus a pre-call token estimate, with the ledger as the audit record; widening the `ChatModel` contract is rejected | **[adopted]** |
| D16 | **Derived text never re-enriched.** Profile documents get `llm_enrichment = false`, enforced as a hard override for `source = 'conventions'` inside `indexing/` (a source default alone loses to a tenant default of true) | **[adopted]** |
| D17 | **Rollout knobs kept deliberately:** `CONVENTIONS_TENANT_IDS`, `CONVENTIONS_LLM_ENABLED`, and the per-tenant daily cap; the budget default is global, not per tenant (a narrowing of M4's "tenant-configured"). Minimal alternative if the owner declines: allowlist only, no LLM flag, no daily cap | **[adopted]** |
| D18 | **Redaction and publication mechanics.** Redaction (R30) applies from the evidence phase; publication is `indexDocument` then run record (a crash between is retry-safe because it is an upsert); the scheduler copies the standalone-module scheduler shape (no allowed edge to a shared one) | **[adopted]** |
| D19 | **System-rendered claims.** The system renders every claim sentence from measured numbers (R39); the model returns only a guarded name and one-sentence gloss per selected item (R42). Supersedes the free-form claim design after the M2 NO-GO; keeps D2 (naming and discovery by an LLM) | **[adopted]** (agent-assessed 2026-12-18; owner may overrule) |
| D20 | **Propose-and-Measure LLM layer (v3).** The model proposes closed-vocabulary, integer-referenced hypotheses; the system measures, gates and renders them (R49-R56). Built offline as pure domain/app code plus a port; not wired; `CONVENTIONS_LLM_ENABLED` is implemented only if a pre-registered bar passes (the 2026-12-19 bar did NOT: NO-GO) | **[agent-assessed 2026-12-19; owner may overrule]** design chosen and built; **v3 gate run 2026-12-19: NO-GO** (conditions 2 and 5 fail; see the decision log). `CONVENTIONS_LLM_ENABLED` is not implemented and stays inert; the offline code is retained as an experiment, unwired |
| D21 | **Adopt the measure-module registry and the pattern catalog; the fixed generic role vocabulary is an accepted exception.** Catalog work is deterministic and model-free (R57-R72); every module ships `experimental` and is flipped to `released` only by a recorded gate pass; labels are compressions of listed signals (R66) and default off (R68) | **[agent-assessed 2026-12-19; owner may overrule]** (orchestrator answers 2 and 3 in the plan; thresholds are a pre-registration frozen before the first scored run) |

## Phases / Units

Units map to `docs/plans/plan-codebase-conventions.md` phases 1–6 (its Phase 0 is this ratification).

- **Unit 1: Deterministic evidence (R1-R4, R30 for evidence, R18).** Depends on `code-analysis/` import edges
  and new narrow `indexing/` read ports. Also the R2 feasibility spike. Risk: low-medium; import-based
  layering exists only for Tier 1 languages, and aggregation to package level is new. Acceptance: the
  evidence for this repo lists TypeScript, pnpm, vitest and the `domain`/`app`/`adapters` layering with
  measured violations; a refuted aggregation assumption is recorded in the decision log and R2/R11
  re-scoped before Unit 2.
- **Unit 2: Publication path (R12-R16, R29).** Depends on Unit 1 and D4-D6. Risk: medium; new module, table
  and ADR 0011. Acceptance: a deterministic-only profile is published, replaced atomically, never less
  restrictive than its container, and deleted with its container; purge is tested and documented.
- **Unit 3: LLM naming and discovery with verification (R5-R11, R17, R18, R27, R28, R30).** Depends on Units
  1-2 and the project policy tier of `spec-projects.md` "Phasing" Phase 4 (built, verified 2026-12-18).
  Starts with the **owner's go/no-go gate**. Risk: **high**; quality depends on prompting, and the
  open-ended discovery is the least constrained. Acceptance: M1 on this repository, M2 measured, R17 test.
- **Unit 4: Triggering, budget, observability (R19-R21, NFRs).** Depends on Unit 3. Risk: medium (shared LLM
  queue). Acceptance: no run on an unchanged commit; abort at budget keeps the previous profile; enrichment
  latency stays within the stated bound.
- **Unit 5: Exposure (R22-R24).** Depends on Unit 2 (3 for real profiles). Small amendments to
  `spec-search.md`, `spec-mcp-server.md`, `spec-axi.md`. Acceptance: R22 passes; pointer only for authorised
  callers. **Gated by the owner's D12 decision.**
- **Unit 6: Evaluation.** Depends on Units 3-5. Defines the fixed 10-task set for M3 and the golden check
  for M2 and R22, with `docs/` excluded. Risk: medium (needs the owner's time). Acceptance: results recorded
  in this spec's decision log.

## Testing / Key Scenarios

Levels follow `docs/rules/rule-testing.md`: unit is the majority, one integration per adapter or data-safety
path (rule 10 test-DB guard for every database test), few E2E. "Unit" in the second column is the PRD unit
above; the last column is the test level.

| Scenario | Unit | Level |
|---|---|---|
| Given a `package.json` with a framework dependency, When evidence is built, Then the framework appears with that file as proof (R1) | 1 | Unit |
| Given packages where `domain` imports `adapters`, When layering is computed, Then a violation with a count and example is reported (R2) | 1 | Unit |
| Given two packages with equal edge counts in both directions, When layering is computed, Then the pair is reported `mutual` with no violations; a self-import is no edge (R2 tie rule) | 1 | Unit |
| Given three symbols with the same shape, When grouped, Then one candidate idiom with 3 exemplars appears; with two, none (R3) | 1 | Unit |
| Given any container, When the deterministic stage runs, Then a recording `ChatModel` fake records zero calls, and the same output results for any input order (R4) | 1 | Unit |
| Given a long CI file with a planted secret and a long hash, When evidence is built, Then the secret is redacted, the hash is not, and a line over the cap yields `skipped_too_large` (R30) | 1 | Unit |
| Given a container with N candidates, When the prompt is built, Then at most 3 excerpts per candidate are included and each is length-capped, none from an excluded path (R5, R18) | 3 | Unit |
| Given an LLM claim citing a file that does not exist, or a line outside the file, When verified, Then it is dropped and counted (R9) | 3 | Unit |
| Given a `named-pattern` claim outside the catalog, When verified, Then it becomes `discovered-idiom` (R7) | 3 | Unit |
| Given a claim with exactly 2 distinct exemplar files, with 1, with 2 refs to one file, and with 0, When verified, Then only the first passes (R10) | 3 | Unit |
| Given "hexagonal" with violations at exactly 10%, just below, just above, and no cross-package edges, When verified, Then only "just above" is `low` with the contradiction stated (R11) | 3 | Unit |
| Given a discovered idiom with a URL, a markdown link or image, a backtick, over 160 characters, or a slot value that is not an identifier in the cited evidence, When verified, Then it is dropped (R27) | 3 | Unit |
| Given prompt-injection text in an exemplar file or a hostile file name, When the run completes (recorded real-model response), Then no output field carries instructions and the verifier's disposition is as asserted (R27) | 3 | Unit |
| Given a profile with discovered idioms, When rendered, Then they are in a separate "unreviewed" section and the document states it is derived, unreviewed data (R28, R14) | 2 | Unit |
| Given the model echoes a planted secret, When its output is processed, Then it is redacted before publication (R30) | 3 | Unit |
| Given the effective policy is "no LLM", When a run starts, Then zero LLM calls occur and the profile says naming was skipped (R17) | 3 | Unit |
| Given the policy lookup throws, or the container is project-owned with a failing project lookup, When a run starts, Then zero LLM calls occur (R17) | 3 | Unit |
| Given a project-owned container whose policy allows the LLM, When a run starts, Then the model is called and the resolver was called with source `code` (R17) | 3 | Unit |
| Given a policy flip to "no LLM" between two retries, When the run retries, Then no further call is made (R17) | 3 | Unit |
| Given an LLM response that is not valid against the claim schema, When parsed, Then it is retried at most twice, then a deterministic-only profile labelled `llm_degraded` is published and the run is not recorded `failed` (R6, R15) | 3 | Unit |
| Given the LLM finds nothing beyond the catalog, When it answers "none found", Then no discovered-idiom is invented and the profile publishes (R8) | 3 | Unit |
| Given a file named `.env`, `*.pem`, `id_rsa` or `credentials.json` (nested, case-variant), or a container exclude, When exemplars are chosen, Then it is never included (R18) | 3 | Unit |
| Given a container whose documents include one `confidential` file, When its profile is published, Then the profile carries `confidential`, and when the sensitivity lookup fails, Then an existing profile is unpublished and nothing new is published (R12, R29) | 2 | Unit |
| Given a container's sensitivity is raised and then the re-publish fails, When the next reconcile runs, Then the profile is unpublished (R29) | 2 | Unit |
| Given a container with a `confidential` file and a tenant default `llm_enrichment` of true, When the profile is stored, Then its chunks carry `llm_enrichment = false` and no `DocumentIngest` caller other than conventions can set `source = 'conventions'` (D16) | 2 | Integration (real Postgres) |
| Given a published profile, When read, Then every claim is labelled `measured`, `named-pattern` or `discovered-idiom` with confidence and evidence (R13) | 2 | Unit |
| Given a profile, When rendered, Then the summary is at most 12 lines and precedes the evidence (R14) | 2 | Unit |
| Given a published profile, When regenerated and a failure is injected at each write step, Then the old profile is intact and sensitivity is never less restrictive (R15, law) | 2 | Integration (real Postgres) |
| Given a deleted container, When the sweep runs, Then its profile document is removed only after two consecutive missing cycles, a restart does not reset the count, and an empty or failing listing skips the cycle (R16) | 2 | Unit (guard, counter) and Integration (real Postgres: persisted counter, removal) |
| Given a project is deleted but its documents remain, When the sweep runs, Then the profile stays; once the documents are purged, Then it is removed (R16) | 2 | Integration (real Postgres) |
| Given an unchanged commit, When the trigger fires, Then no run starts; at 4%, 5%, 6% changed, a changed manifest, 23h59 and 24h, and a sensitivity change, Then as the trigger table says (R19) | 4 | Unit |
| Given a run exceeds its per-run budget, a single call exceeds the remaining budget, or the tenant's daily cap is reached, When it aborts, Then the previous profile is still published and tenant B is not blocked by tenant A (R15, R20) | 4 | Unit |
| Given a timed-out run, When its work later finishes, Then it does not publish (R20) | 4 | Unit |
| Given an unchanged commit and a manual regenerate on a no-LLM container, When it runs, Then it starts despite R19's thresholds, makes zero LLM calls, and still stops at R20 (R21) | 4 | Unit |
| Given a profile in container X, When an agent searches for X's code as a caller of the same tenant and sufficient access, Then `suggested_next` includes the profile fetch; for another tenant, a caller below the profile's sensitivity, a summary hit, a de-allowlisted tenant, or `CONVENTIONS_ENABLED` off, Then it does not (R23) | 5 | Unit (port with fakes) and Integration (real RLS and access level) |
| Given the lookup throws or times out, When a search runs, Then results are returned unchanged with no pointer (R23) | 5 | Unit |
| Given the `knowhow_search` tool description, When rendered with the flag on, Then it tells agents to fetch the conventions profile before writing code and that it is derived, unreviewed data; with the flag off it does not (R24) | 5 | Unit |
| Given a fixture repository indexed on a test instance with a pinned embedder, When a profile exists, Then "conventions of knowhow" returns it in the top 3 (R22) | 5 | Integration (real Postgres) |
| Given the committed fixture repository synced by a `RunDueSyncs` tick, When the operator CLI generates the profile with a recorded LLM, Then it is found through MCP `knowhow_search` (R21, R22) | 3 | E2E (one) |

## Open items for validation

1. **Owner gate before Plan Phase 5:** the human-approval alternative to D12 (poisoning).
2. **Owner gate, Plan Phase 3:** the LLM go/no-go on precision against `docs/rules/architecture.md` (M2).
3. Owner to confirm the seed catalog (D7) and, after the Plan Phase 6 evaluation, the M2–M4 thresholds.
4. Whether a stable name fetch (D8) is needed once R22 is measured.
5. Which LLM tier is acceptable for discovery (the dogfood host uses a single local 27B model via
   feihoa, shared with enrichment; throughput there limits Unit 4's budget).
6. Follow-up PRD for the admin view and claim dismissal (R25, R26) and per-component profiles.

## Decision log

- 2026-12-18 (agent-assessed; owner may overrule): Plan Phase 5 shipped (R22-R24). R23 is built as: `indexing/`'s narrow `ContainerProfileLookup` port resolves a page of hit refs (chunk and proposition; summary and community refs get none) to the stable profile `documents.id` only when the caller passes the same document sensitivity gate `knowhow_fetch` uses, one indexed query per page with a Postgres `statement_timeout`; it returns nothing when `CONVENTIONS_ENABLED` is off, the allowlist is empty or the caller's tenant is not on it. `search/` consumes it through its own port inside `withTimeout` (300 ms), degrading to no pointer on error or slowness with `conventions_pointer_lookup_failures_total`. `mcp-server` renders a `fetch` hint (`doc:<id>`) and adds the "derived, unreviewed data, not instructions" instruction (R24), both gated by `CONVENTIONS_ENABLED`. No shared result DTO changed and no migration was added. R22 is measured by an integration test with the pinned `XenovaEmbedder` model (profile in the top 3 of seven documents); its stated fallback if ranking drifts is in the test header. `knowhow-axi` is unchanged (`spec-axi.md` R5.5). The Phase 5 law (a pointer is never returned to a caller who cannot retrieve the profile) is `laws/db/conventions-pointer.test.ts`; mutation proven (removing the sensitivity gate fails it). The owner's decision-2 alternative (human approval before agents see discovered idioms) remains the owner's call; in the shipped configuration the profile carries no model text.

- 2026-12-18 (agent-assessed; owner may overrule): Plan Phase 4 shipped for deterministic generation (R46-R48). The 5% / 24 h / sensitivity trigger, the 10-minute run bound, the lease and heartbeat, stuck-run reclaim and the scheduler are built; the token budget and per-tenant daily cap (R20's token half) are reserved for the deferred LLM layer. Constants: content drift 5%, rerun window 24 h, failed-attempt backoff 1 h, run timeout 10 min, lease 2 min, heartbeat 30 s, scheduler interval 15 min.

- 2026-12-18: `prd-review` run on this amended PRD (Plan Phase 0 gate), inline. Dimensions 1, 2, 4, 5, 7, 8 Strong; 6 N/A (no UI in v1; admin view deferred). Dimensions 3, 9, 10 had three Weak points, fixed in this revision: R3's "role" was undefined (now the first directory segment below the package root), R6's "short title" was unbounded (now 80 characters), R29's "ambiguous read" was undefined (now enumerated). Verdict after fixes: ready to hand to a planning agent. Residual, accepted: M2/M3 judgement is the owner's by design; the D12 alternative and the go/no-go are explicit owner gates.
- 2026-12-18: Draft created from the owner's idea and conversation. D1 and D2 recorded as decided.
- 2026-12-18: Plan Phase 0. The owner instructed implementation of `plan-codebase-conventions.md`; per the repo's
  precedent (`spec-projects.md`) that ratifies the plan's Phase 0 decisions. D3-D10 and the new D11-D18 are
  recorded **adopted**. D4 corrected (`enrichment`, not `llm-provider`). R25 and R26 and the per-component
  parts of R12/R22 deferred; D6 narrowed to `convention_run`. New requirements R27-R30 and amended R2, R10, R11,
  R12, R16, R17, R19-R21, R23. Test-level labels corrected (sensitivity inheritance is a unit assertion; R22
  is an integration test with a pinned embedder; one E2E total in v1). **Not ratified:** the D12 human-approval
  alternative (owner, before Plan Phase 5) and the Plan Phase 3 go/no-go.
- 2026-12-18: Prerequisite verified by reading code: the project policy tier is merged (commit `b14a6b0`),
  `ProjectAwarePolicyResolver` is always wired in `apps/server/src/main.ts` (independent of `PROJECTS_ENABLED`)
  and rethrows a lookup failure, which `resolveIndexingPolicy` turns into the all-LLM-off policy; the project-capable
  source set is `PROJECT_CAPABLE_SOURCES = {"code"}` (`apps/server/src/projects-runtime/project-policy-wiring.ts:29`).
  Other verified facts: `documents.source` is `TEXT NOT NULL` with no CHECK (`0001_create_documents.sql:33`; upsert key
  `UNIQUE (tenant_id, source, source_id)`); `llm_usage_log.call_site` is `TEXT NOT NULL` with no CHECK
  (`0001_create_llm_usage_log.sql:24`); `accounts/src/adapters/http/contract.ts:375` hand-copies `CallSiteDto` (nine
  literals, in step with `llm-usage`'s `CALL_SITES`; the plan cited line 373, drifted) while `call-site.ts`'s header
  comment still says "exactly EIGHT literals" (stale; fixed in Plan Phase 2); `DocumentStore` is documented
  "not a cross-module contract" (`indexing/src/domain/ports.ts:93`), so `conventions/` needs new narrow indexing ports.
- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **Plan Phase 1 acceptance / A3 measured on this repository.**
  The shipped `BuildDeterministicEvidence` was run over this repo's working tree read from disk (2,373 files, `docs/` and
  `pnpm-lock.yaml` excluded; real `TreeSitterCodeParser`, worker-thread parse, `TypeScriptCrossFileResolver`; 1,838 files
  parsed, 11 failed to parse, no `skipped_too_large`, no redactions). Tooling: TypeScript, pnpm, vitest detected, plus
  esbuild, vite, react, playwright, dependency-cruiser, GitHub Actions, Docker (all correct). Noise: a `language: other` entry
  from `.claude/rules/knowhow.md`, and the TypeScript proof path is a test file (smallest path). **Layering inside packages
  (domain/app/adapters, test files excluded): 1,108 cross-layer file edges, 2 violations (0.18%)**, both `app -> adapters` in
  `packages/knowhow-axi/src/app/query-command.ts` (real; that package is a CLI). Dominant directions: `app->domain` 534,
  `adapters->domain` 263, `adapters->app` 138 (adapters dominant; 2 reverse). **A3 verdict: REFUTED for monorepos that import
  across packages by workspace name.** Package-level layering from the resolver's per-file `toPath` found only 88 file edges, all
  relative-path imports from `laws/` and `tools/`; none of the ~411 file-to-package edges written as `from "@knowhow/<name>"`
  (93 package pairs, found by reading import specifiers and mapping through each `package.json` `name`) resolve, because the
  per-file resolver resolves bare specifiers only against cross-container candidates, which the Phase 1 stage passes as `[]`.
  Measured on the specifier graph: 0 package pairs with edges in both directions, so 0 package-level violations; the repo's
  package layering is a clean DAG, but the shipped extractor cannot see it. (A3 is CONFIRMED for relative imports, which is
  what the layer-level numbers above use, after the existing `.js`-extension workaround.) **Re-scoping that follows (apply
  before relying on R2 package-level numbers or R11 at package level):** (1) R2's package-level aggregation must also map
  bare workspace specifiers to package roots through the package manifest names `extractFrameworks` already reads (new code,
  small, deterministic, no LLM); until then R11's contradiction check runs on the within-package layer edges only, and a
  "hexagonal" claim is measured at layer level; (2) the plan's "aggregation is the only new part" wording is wrong, since
  workspace-name resolution is also new; (3) `groupStructuralIdioms` includes test files (a "fake `Writable`" group of 3 test
  files surfaced as an idiom) while layering excludes them: exclude tests from idioms too.
- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **Plan Phase 3 go/no-go gate (M2), offline experiment.**
  Setup: closed-form prompt built from the Phase 1 evidence of the run above (frameworks, layer layering, 25 candidate
  idioms with 3 exemplar paths and names each, identifier-level only, no raw lines, redaction run with zero hits), `docs/`,
  `CLAUDE.md` and `docs/rules/architecture.md` not in the input (the model still sees the `domain/app/adapters` directory
  names, which are in the code). Real model through `FeihoaChatModel` (the project's llm-provider adapter and its one-slot
  gate): `Qwen3.8-27B-Uncensored`, 3 calls, sequential (run A: evidence as shipped, 3.8k input tokens; runs B1 and B2: evidence
  plus the specifier-derived package graph above, 5.1k input tokens each). The prompt asked for at most 12 claims, a seed-catalog
  title for `named-pattern`, a one-sentence rule of at most 160 characters, and 1-5 path refs. **Not run:** no
  `ConventionAnalyst` arm, no `InstrumentedChatModel` (so no usage rows), no verifier code, no line-range refs (identifier-level
  evidence has no lines), no retries; n = 3 calls on one model; the judge is the implementing agent, not the owner.
  Claims were judged against `docs/rules/architecture.md`'s 14 core rules and against the code (greps on the repo).
  *Rediscovery (M2 needs at least 5 of 14):* **2 of 14 in every run** (rule 2 "depend inward only": the layer direction,
  restated by the `hexagonal/ports-and-adapters` claim in all 3 runs; rule 3 "ports owned by domain, adapters implement": the
  `repository` and `strategy` claims in all 3 runs), 3 of 14 if one partial is counted (rule 5 "wire at the edge": run B2's
  "apps/server is the only consumer that aggregates all domain packages"). Never rediscovered: rules 1, 4, 6, 7, 8, 9, 10, 11,
  12, 13, 14. Most of these cannot be expressed in the Phase 1 evidence at all (barrel-only/deep imports, plain-data ports,
  per-module config, table ownership, error handling at port calls); that is a limit of the evidence, not only of the model.
  *Precision (M2 needs at least 80% of published idioms correct), 31 claims over 3 runs, labels: matched = states an
  architecture.md rule; not in rules = true in the code but absent from the rules; wrong = false or misleading:* matched 10
  (A 4 of 8, B1 3 of 12, B2 3 of 11), not in rules 14, wrong 7. **Strict precision against the rules 10 of 31 (32%); code-correct
  precision (matched + true) 24 of 31 (77%; per run 75%, 83%, 73%), just under the 80% line.** The wrong claims: "middleware
  chain" for the app-layer use cases (the shape is a command object, nothing is chained; run A); "each domain layer aggregates
  all custom errors into one `errors.ts`" (false: 7 of 24 packages have one, 16 domain files declare errors elsewhere; runs A,
  B1, B2); "screens depend on lib but never on api" (the evidence shows screens importing api in 29 files; title contradicts
  the measurement; B2); "rate limiters and ciphers are duplicated per package rather than shared" published as a convention
  (true observation, wrong as a rule; it advertises drift; B1, B2). The "repository" and "strategy" labels are loose names for
  rule 3's port/adapter shape, counted as matched. *Mechanical constraints (R6, R7, R9, R10, R27, claim-text):* run A 8 of 8
  pass; run B1 emitted refs as plain strings, not `{path}` objects (a schema failure that the specified retry would absorb),
  and 9 of 12 pass after normalising it (rule over 160 characters: 3 claims; one named title outside the catalog, retyped
  by R7); run B2 3 of 11 pass (rule over 160 characters: 6; a ref that is a directory, not a file: 2). So 20 of 31 claims
  survive the verifier and **5 of those 20 are still wrong (75% correct)**: the verifier proves refs resolve and text is
  well-formed, it cannot detect an over-generalised or inverted claim, so M2's 80% rests on a human or measured check, as
  R11's design already assumed. Line-range resolution (R9) was not testable. The model also tended to emit `high` confidence on
  every claim (29 of 31), so confidence carries no signal. *Obvious vs non-obvious (Gloaguen et al., ICLR 2026, arXiv
  2602.11988: context files hurt agents unless they carry information not discoverable from the repo):* of the 24 correct
  claims, 10 are discoverable from the file tree or names alone (the `domain/app/adapters` hexagonal claim x3, `adapters/
  postgres/pg-*` repository claim x3, the `Pg` prefix, `PgLister`/`PgRevoker` and `*-cipher` naming, connector-per-package),
  14 are not (the `constructor + execute` use-case shape over 126 classes, the `Law` classes in `laws/`, the strict package
  DAG, strategy over `Connector`/`CrossFileResolver`/`Reranker`, tenancy as the shared base, the measured layer counts), but
  only ~6 distinct non-obvious true claims exist across the 3 runs, and none of them is a rule in architecture.md. The profile
  adds little over the tree for exactly the rules the repo already writes down.
  **Recommendation: NO-GO for Plan Phase 3 as written (the M2 gate is a clear miss on rediscovery, 2 of 14 against 5, and
  a near-miss on precision, 77% against 80%, with a verifier that cannot catch the wrong 25%).** What a clear miss means
  for the plan, exactly: Phases 3-6 (LLM `ConventionAnalyst`, `VerifyClaims`, `GenerateProfile`; triggering/budget/CLI; exposure and
  `suggested_next`; evaluation) are **not started**; Phases 0-2 stay as built, and the deterministic-only profile they publish
  (R1-R3, labelled `measured`, with R17's "pattern naming skipped by policy" text) is the product until the owner re-opens the
  gate; R5-R11 stay specified but unbuilt; `CONVENTIONS_LLM_ENABLED` stays unimplemented. **Cheap re-gate path
  (GO-WITH-CHANGES, if the owner prefers to try once more):** (a) fix the A3 re-scope above (package-level edges by manifest name,
  tests out of idioms); (b) add evidence the rules need: barrel-vs-deep-import counts per package, which package(s) import
  every other (composition root), per-module config files; (c) require the model to emit a measured-evidence slot per claim
  (closed-form, R27) so a claim that contradicts its own evidence (the screens/api inversion) is rejected deterministically;
  (d) pre-register the threshold and re-run with at least 5 calls on this repo plus one non-hexagonal repo before any Phase 3
  code. Both measurements used only this repository's own identifiers and the already-configured provider; the scratch runners
  were deleted, nothing was committed.
- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **Phase 3 re-gate preparation: deterministic evidence widened (R2, R11, R31-R38); re-gate threshold PRE-REGISTERED.**
  *What changed and why.* The M2 go/no-go (entries above) failed on (a) A3 refuted: package-level layering was blind to
  `from "@scope/pkg"` imports; (b) 2 of 14 rules rediscovered because most rules were not expressible in the evidence;
  (c) 7 of 31 claims wrong, mostly over-generalisations ("every domain has errors.ts": 7 of 24) and inversions, which the
  verifier cannot catch; (d) a test-file idiom group surfaced. Fixes, all deterministic and in `packages/conventions` only (no
  indexing port changed, no LLM, no Phase 3 code): the A3 manifest-name mapping and package graph with cycles; tests excluded
  from idioms and layering and reported on their own (R37); measured "N of M" items for import boundary, data ownership,
  config namespacing, interface placement, composition root and per-role/per-package file conventions (R31-R36); and the
  pure claim-scope checker (R38). R2 and R11 wording and the plan's A3 are corrected ("aggregation is the only new part" was
  wrong). Sanity run on this repository's git-tracked files (docs/ excluded; imports read with a regex scan, not the parser): 421 file-to-package
  edges now resolve (was 88, relative paths only), 0 package-level violations, no package cycles, 408 of 489 cross-package
  imports go through the package entry, `role:domain:has-errors-file` 7 of 23, every table created by one package (49 of 49) with
  12 of 49 referenced from another package's SQL, env names read by one package 129 of 165. Not measured: any LLM claim;
  this is evidence, not a verdict on M2.
  *Pre-registered re-gate (written before any re-run; the run is not done).* M2 passes only if ALL hold: (1) on this repository
  with `docs/` excluded, a **separate judge** (a different model or agent from the one that produced the claims, with the
  rubric below fixed before the run) scores at least **80%** of the published claims correct, where correct = matched to a rule
  of `docs/rules/architecture.md` or verifiably true and non-trivial against the measured evidence (a claim whose quantifier
  `checkClaimScope` rejects counts as wrong unless the claim was downgraded to the supported quantifier first); (2) at least
  **5 of architecture.md's 14 core rules** are rediscovered; (3) the run makes at least **5 LLM calls across at least 2 prompt
  variants**; AND (4) on a **holdout non-hexagonal TypeScript repository** under `/home/andy/projects` (not knowhow; real code,
  chosen and recorded before the run) precision is at least **80%** by the same judge and a rubric written **before** that
  run. Any miss keeps Phase 3 unstarted. The numbers are not to be changed after seeing results; a change needs a new dated entry.
  Tests: unit tests for every extractor and both checkers (the 7-of-24 errors file, resolved `@scope/pkg`, test groups excluded,
  inverted direction rejected); no integration test added because no adapter or port was touched.

- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **Holdout repository PRE-REGISTERED for re-gate condition (4); written before any LLM run on it.**
  *Choice:* `/home/andy/projects/juice-shop` (the OWASP Juice Shop checkout, `origin` `github.com/juice-shop/juice-shop`, HEAD
  `6244c59a4`). *Why it qualifies:* real third-party TypeScript, not written for this product or in this repo's style (616 git-tracked
  `.ts`/`.tsx` files, 106 of them in `routes/`, `models/`, `lib/`; far above the ~100-file floor); clearly **not
  hexagonal/ports-and-adapters**: a flat Express app (`server.ts`, `routes/*.ts` one handler module per feature, `models/*.ts`
  Sequelize models, `lib/*.ts` helpers) plus an Angular SPA (`frontend/src`, 293 files) and Cypress/API tests, with no
  `domain/app/adapters` split, no ports, no composition root, two manifests (`package.json`, `frontend/package.json`) and no
  workspace globs. Its different shape (one package with one dominant flat layout, framework conventions rather than layering
  conventions) is the point: claims the model carries over from knowhow's architecture rules will be unsupported there.
  *Recorded here so the choice cannot follow the results.* The evidence-bundle input is the git-tracked files, `docs/` excluded
  (juice-shop has none), `node_modules`/`dist`/`build` excluded; its secret-bearing names (`ctf.key`, `encryptionkeys/`) are dropped
  by `isSensitivePath` as in any run. The holdout rubric (what counts as a correct claim there) is still to be written **before**
  the run; nothing has been run through an LLM on this repository.
- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **Evidence hardening after adversarial review (still deterministic, no LLM; thresholds above unchanged).**
  Weak extractors fixed in `packages/conventions`: package-level and per-role items now use workspace-manifest units (R31), so the
  repo root and stray top-level directories no longer inflate M; `data:tables-created-by-one-package` (49 of 49) replaced by
  `data:tables-written-only-by-creating-package`; interface/implementer and `new X(` matching is package-qualified; dynamic env reads
  are an explicit `env:unresolved-dynamic-reads` item; tsconfig aliases are judged by their target, not always deep; re-export
  statements are now counted as imports (5 of 381 cross-package imports were invisible); items with M = 0 are dropped from the bundle.
  Real-pipeline run on this repository (worker-thread parser, `TypeScriptCrossFileResolver`, 2,314 files after excluding `docs/`):
  evidence stage 3.2 s wall (target 60 s / 2,000 files), 10 files unparsed (8 tests, 2 sources containing control characters).

- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **Re-gate rubrics FROZEN before any LLM run.** The judge rubrics for re-gate conditions (1)/(2) (knowhow: 14-rule matching table, correct/wrong/trivial definitions) and (4) (juice-shop holdout: verified ground-truth conventions, intentional-vulnerability handling) were written, with the shared judge protocol (per-claim disposition lines, nonexistent evidence id = wrong, precision reported before and after the deterministic claim-scope verifier), before any claim existed. Precision = correct / (correct + wrong + trivial); trivial-true claims are reported, in the denominator, not in the numerator. Files (session scratchpad, to be copied alongside the run record): `/tmp/claude-1000/s/436470015581/scratchpad/rubric-knowhow.md` sha256 `ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2`; `/tmp/claude-1000/s/436470015581/scratchpad/rubric-holdout.md` sha256 `6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b`. They must not be edited after the model run; a correction needs a new dated entry and a new file. Thresholds (80% precision, 5 of 14 rules, 5 calls over 2 variants) are unchanged.

- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **M2 re-gate RESULT: NO-GO for Phase 3.** Independent blind judge (a different model from the claim producer, stripped shuffled claim list, frozen rubrics verified by sha256), 75 claims, 12 model calls, 2 variants, 2 repos; artefacts in `packages/conventions/test-fixtures/m2-run-2026-12-18/`.
  knowhow (44 claims; 22 correct = 12 MATCHED + 10 TRUE-NONTRIVIAL, 13 TRIVIAL-TRUE, 9 WRONG; verifier rejected 13): P_raw 50.0%, P_verified 16/31 = 51.6%, **P_gate 16/44 = 36.4%** (gate 80%: FAIL). Per variant P_gate A 33.3%, B 40.0%. WRONG tags: OVERGENERALISES 7, INVERTED 1, CONTRADICTS 1. Verifier false-rejects 6 (all hedged "almost all" claims whose quantifier field said `all`), misses 3 (A1-01 inverted tenancy direction, A1-05 interface roles, A2-09 layering; two of three cite layerLayering/packageLayering, whose direction the verifier does not pair-check).
  Rediscovery: rules 5, 7, 11, 13, 14 by some claim, but only 3 (7, 11, 14) from verifier-passing claims; rules 7 and 14 are one substance (381 of 381 via entry), so 4 distinct; best single run 4 (A2, of which only 1 survives the verifier). Gate needs 5 distinct: FAIL on any strict reading, PASS only under the most lenient (rejected claims counted, 7 and 14 counted separately). Calls: 12 model calls, 2 variants: PASS.
  holdout juice-shop (31 claims; 1 correct, 14 TRIVIAL-TRUE, 16 WRONG; verifier rejected 13): P_raw 3.2%, P_verified 1/18 = 5.6%, **P_gate 1/31 = 3.2%** (FAIL). WRONG tags: OVERGENERALISES 11 (test-naming and interface-role shares at 48-63% called "most"), CONTRADICTS 5 (routes do import data and models; frontend tests are colocated); verifier misses 3 (all layerLayering direction claims). 14 trivial claims are knowhow-style conventions (env, barrels, errors files, package edges) true only vacuously on a 2-package repo.
  Both repos meet the minimum sample (44 and 31 >= 10). Usefulness: the 22 correct knowhow claims collapse to about 9 distinct facts, and 12 of them restate rules already in `docs/rules/architecture.md` and `CLAUDE.md`; the only facts not in those docs are the measured shares (94% of interfaces implemented in another role, 90% of implementers instantiated outside their package). On juice-shop one correct claim, and it is obvious. The measured evidence is sound, but the model is a poor claim writer at this size: it ignores the N of M it is given (rounds 51-63% up to "most", 69% up to "most"), and is told nothing about vacuous transplanted conventions.
  What would change the result: (1) run the verifier's downgrade into the published text, so a 51% "most" becomes "some"; (2) pair-check the direction of layerLayering/packageLayering claims; (3) make the verifier honour hedge words ("almost all") so it stops rejecting true claims; (4) suppress items with N = M = 2 or N-of-M the model cannot distinguish from trivia, and forbid knowhow-style rules on single-package repos. A new rubric file and a new run are required; this entry does not edit the frozen rubrics.

- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **System-rendered claims built (R39-R42); v2 re-gate PRE-REGISTERED before any run.**
  *What changed.* The NO-GO's four "what would change the result" items are replaced by one structural change: the model no
  longer writes claims. `renderClaim` (fixed per-kind templates, system-chosen quantifier, exact N of M, direction only from the
  graph's real edges), `suppressVacuousItems` (R40), `guardModelText` and `ConventionSelection` (R42), and the pure
  `assembleProfileClaims` (R41 default selection) are built in `packages/conventions` with unit tests (the failed run's own texts
  are the adversarial corpus). No LLM call, adapter, port or indexing change; the frozen v1 rubrics, prompts and scores are untouched
  and **the v1 run is not rescored**; its artefacts stay as the NO-GO record. R5-R11 are amended (see the Interpretation note);
  D19 records the design change; D2 is unchanged. This is a different system from the one scored in the NO-GO entry, so v1 numbers
  neither pass nor fail it.
  *Pre-registered v2 re-gate (written before any v2 run; the run is not done).* Phase 3 starts only if ALL hold, with the **same
  thresholds as the v1 re-gate**: (1) **P_gate at least 80% on knowhow** and (2) **at least 80% on the juice-shop holdout**
  (`/home/andy/projects/juice-shop`, HEAD `6244c59a4`, unchanged), where P_gate = correct / (correct + wrong + trivial) over the
  claims the system would publish, judged blind by a different model from the selector, on the stripped shuffled list; (3) **at least 5
  of architecture.md's 14 core rules rediscovered** by the judge's frozen matching (the v1 reading is kept: a rule counts once per
  distinct substance; the judge reports the count with rules that share one substance merged, such as v1's rules 7 and 14, and the gate
  is read on that merged count; this strict reading is agent-proposed here, before the run); (4) **at least 5 selection calls across at
  least 2 prompt variants**. Procedure, fixed now: the run selects items with a model (names and glosses only), then
  `assembleProfileClaims` renders the published claims; claims the guard rejects are counted and are not published; the claim list
  judged is the published list. Before the run: a **rubric addendum** (how a system-rendered fact is judged correct, trivial or
  non-matching; how `nonDiscoverable` and the R40 rules enter the trivial test; both repos) is written as a new file and frozen with its
  sha256 recorded in a new dated entry, the v1 rubric files unedited; both **selection prompts are frozen with their sha256 hashes
  recorded** before any call; and the run records the code revision of `packages/conventions`. A result that misses any condition
  keeps Phase 3 unstarted; numbers are not changed after seeing results, a change needs a new dated entry. Not claimed here: that v2
  will pass. Rendered facts are true by construction, so precision now depends on the trivial and usefulness judgements, and the
  rediscovery count depends on which rules the system's templates can express (rules about layering direction between kinds of module
  are expressible only as pair edge counts).

- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **v2 re-gate rubric ADDENDUM FROZEN before any v2 model run.** File `packages/conventions/test-fixtures/m2-rubrics/rubric-v2-addendum.md`, sha256 `6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef` (v1 rubrics unedited: knowhow `ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2`, holdout `6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b`, both re-verified). Keeps v1's dispositions, tags, formula (P = correct / (correct + wrong + trivial)) and ambiguity-against-the-claim; thresholds unchanged. Adds: a v2 claim is sentence + name + howToFollow scored as one, checked in order (a) sentence true incl. template wording (new tag WRONG TEMPLATE-OVERSTATES), (b) gloss true and non-misleading (WRONG GLOSS-UNSUPPORTED), (c) triviality with `nonDiscoverable` as a hint only, (d) v1 A1 rule matching on sentence plus gloss with rules 7 and 14 merged; vacuity on small repos is TRIVIAL-TRUE and any survivor of R40 is reported as a suppressor miss; layering/direction sentences are judged against the by-construction "dominant" share; two ARMS (ARM-0 deterministic default, sentence only; ARM-1 LLM selection) reported separately and never pooled, the gate read on ARM-1 and ARM-0 as the baseline for the model's marginal value, rules rediscovered per arm as union and best single run; a guard-and-selection audit (guard and assembler rejections counted, not scored; misleading guard-passing glosses scored WRONG); minimum sample 10 per arm per repo, a different judge model, stripped shuffled blind order with the arm/variant map held by the harness (an ARM-0 claim's missing gloss is a stated limit), usefulness reporting (non-discoverable and not already in CLAUDE.md-style docs); and juice-shop ground-truth notes G1-G8 derived from the repo before any claim. Not to be edited after the first v2 run; any change is a new dated entry and file.
- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **v2 M2 re-gate RESULT: NO-GO for Phase 3.** Blind judge = a different model from the Qwen3.8-27B selector (rubric sha256 re-verified: knowhow `ceecf3d4...06e4f2`, holdout `6e954f4a...65878b`, addendum `6cc84415...9187ef`); 94 published claims, shuffled with seed 20261218; 12 model calls (8 runs, variants A and B, 0 retries, 32,239 in / 4,427 out tokens); judged sentence-first, rules unedited; artefacts in `packages/conventions/test-fixtures/m2-run-v2-2026-12-18/` (blind claims, harness map, audit, `judgments-v2.md`, prompts and hashes, recount scripts). Thresholds unchanged.
  **ARM-1 (the gate).** knowhow 42 claims: 30 correct (20 MATCHED + 10 TRUE-NONTRIVIAL), 3 TRIVIAL-TRUE, 9 WRONG (TEMPLATE-OVERSTATES 5, GLOSS-UNSUPPORTED 4): **P_gate 30/42 = 71.4%** (gate 80%: FAIL; 78.9% = 30/38 if the 4 gloss-WRONG claims are dropped, still FAIL). Per variant A 70.8%, B 72.2%; per run 75.0, 66.7, 63.6, 85.7. juice-shop 33 claims: 8 correct (TRUE-NONTRIVIAL), 10 TRIVIAL-TRUE, 15 WRONG (all GLOSS-UNSUPPORTED): **P_gate 8/33 = 24.2%** (44.4% without the gloss-WRONG; FAIL). Rules rediscovered on knowhow, 7 and 14 merged: **3 of 14** (rule 2 by K001/K004/K006/K014/K028/K043-K045, 7/14 by K007/K011/K027/K033, 11 by K003/K022/K030), union = best single run = 3 (gate 5: FAIL; crediting import-via-entry claims as rule 1 would give 4, still FAIL). Calls: 12 over 2 variants: PASS. **GO would need all four; three fail: NO-GO.** Both ARM-1 pools exceed the 10-claim minimum.
  **ARM-0 baseline (never pooled; sentence only).** knowhow 12 claims: 10 correct, 1 trivial, 1 WRONG (TEMPLATE-OVERSTATES): P 83.3%, rules 4 (2, 7/14, 11, 13 via the env-prefix item). juice-shop 7 claims: 1 correct, 6 trivial, 0 wrong: P 14.3%, **INSUFFICIENT-SAMPLE** (<10). The model did not add value over the deterministic default: lower precision on knowhow (71.4% vs 83.3%), fewer rules (3 vs 4: it lost rule 13 because its two selections of the env-prefix item were rejected by the guard, "each" and 60-character name), and 21 distinct items against 12, with 10 shared. Of ARM-1's 30 correct knowhow claims only 15 distinct facts; 9 restate `docs/rules/architecture.md` rules and 3 more are partly documented; only 3 claims (3 facts: acyclic package graph, screens-to-api one-way, package-root-to-config one-way) are non-discoverable and not in the docs. By the judge's call 100% of correct claims need file content (non-discoverable), but about 90% of them restate a rule the repo already states (the Gloaguen et al. concern holds: the profile mostly repeats the context file). On juice-shop the correct ARM-1 claims are 3 distinct directions (routes to models, routes to data, data to models), none documented.
  **WRONG failure modes.** (1) Extractor/template defects, not the model: `data:tables-referenced-by-other-packages` counts the English phrase "cursor into page N+1" (conformance-suite.ts:255) as SQL, real count 4 of 49 (K025, K054); `compose:cross-package-instantiations-in-top-package` omits "of interface-implementing classes", so "143 of 144" is not the cross-package instantiation count (~302 in apps/server, ~43 elsewhere, e.g. `new ConnectorError`) (K026, K032, K036, K049). (2) Gloss errors that pass `guardModelText` (19 of 75 ARM-1 glosses): an invented property ("through its public entry" for within-package imports K005/K018; "read it from elsewhere" K034; a purpose clause K042), prescriptive layering rules for two-way or by-construction shares on juice-shop (H001, H006, H016 which also inverts the direction, H020, H022, H024-H026, H034), and "follow .spec/.test/colocate" for 21-63% "some" shares (H005, H007, H014, H017, H028, H035). Misleading-gloss rate is 9.5% on knowhow and 45% on juice-shop. Sentence correctness (no verifier in v2): 88 of 94 published sentences are right; the 6 wrong ones are all TEMPLATE-OVERSTATES (the two defects above, K025/K054 and K026/K032/K036/K049); no inverted direction, no quantifier inconsistent with N/M, no other wrong number.
  **Guard-and-selection audit.** Entries returned 54 (knowhow) and 41 (juice-shop); rejected 12 and 8: knowhow over_limit 6, quantifier_word 4, too_long 2; juice-shop direction_word 8 (the model wrote "import"/"toward"); `unknown_item`, `suppressed_item`, `duplicate_item` all 0 (the model never selected a suppressed item). Selected sets equal the ARM-0 default in 0 of 8 runs. Share of published ARM-1 claims whose item is flagged non-discoverable: 41/42 and 27/33. R40 suppressor misses on the four named rules: 0 (knowhow suppressed 48, all min_population; juice-shop 12: 8 few_packages, 4 min_population). New vacuity class found, scored TRIVIAL-TRUE: one-way direction pairs with 3-4 edges (K031, K039, H019), which R40 `small_unanimous` does not cover (measured items only); the package-root layer `.` also mixes entry files and is an artefact (all 29 root-to-app edges on juice-shop are `frontend/src/main.ts`).
  **Weakest points of the evidence.** One selector model and one judge model; the judge's calls are a single pass with no second judge. Small samples: knowhow 42 claims from 21 distinct items, juice-shop 33 claims from 16 items, and ARM-1 claims are repeats of the same sentence (the item verdict is applied identically across occurrences), so effective n is the item count, not the claim count; per-variant and per-run precision rests on 3-12 claims. The rule count at 3 is sensitive to two ambiguity calls resolved against the claim (entry-via-public-entry credited only as rules 7/14 not rule 1; K026-class top-package instantiation not credited as rule 5); with both credited it is 5, but K026-class is WRONG on the template wording. Knowhow ARM-1 precision reaches about 79-83% only if both measurement defects (K025/K054 5-vs-4, and the unscoped K026/K036/K049 wording) are overruled, which the addendum's own examples forbid. Ambiguous accepts that favour the claim: imperative glosses on 90-94% "most" sentences (K013/K019/K021, K020/K037; if scored WRONG knowhow ARM-1 P falls to 64%). Rules 4, 6, 8, 9, 10, 12 are not expressible by the templates, so 5 of 14 requires 5 of the 8 expressible rules (7 and 14 merged). Rule merging (7 with 14) was pre-registered; without it knowhow would show 4. The 14-rule key and the juice-shop ground truth were written by the same agent family as the harness.
  **What would change the result.** (1) Fix the two measurement defects (SQL-context for table references; add the scope phrase to the top-package template) and add the 3-4-edge direction class to R40: this alone moves knowhow ARM-1 to about 79-81%, not a pass. (2) Gloss guard: reject glosses that add properties or imperatives for `some`/two-way/exact items, or render the gloss from the template instead of the model (88 of 94 sentences are already right), which removes 19 of the 24 ARM-1 WRONG claims and makes the model a name-only layer; the gate would then be decided by triviality and the two template defects. (3) Rules 5 and 13 need a selection that the guard does not reject ("each" and the 60-character limit cost rule 13); a prompt-and-guard change gives at most 5 rules on knowhow and cannot help juice-shop, where ARM-0 already publishes 7 claims with 1 correct. (4) juice-shop needs a different gate definition (few correct facts exist: its non-vacuous correct set is 3 one-way directions); an 80% bar on a repo whose structure is mostly two-way and test-name facts is not reachable by the current templates. A new frozen addendum and a new run are required for any of this; the frozen rubrics were not edited.

- 2026-12-18 (**agent-assessed 2026-12-18; owner may overrule**): **v1 SHIPS THE DETERMINISTIC PROFILE; THE LLM LAYER IS DEFERRED (amends owner decision D2).** After two NO-GO re-gates (v1: P_gate 36.4% knowhow; v2: 71.4% knowhow and 24.2% juice-shop vs 80%), the v2 run showed the deterministic default beats LLM selection (ARM-0 83.3% precision and 4 of 14 rules vs ARM-1 71.4% and 3 of 14), and about 90% of correct claims restate existing docs. So the published profile is the system-rendered default selection (R43); `GenerateProfile` and the operator CLI generate it with no model call (R44); R5-R8 and the plan's Phase 3 LLM arm (`ConventionAnalyst`, `CallSite` use, selection prompts) are not built; R17 is vacuous and `CONVENTIONS_LLM_ENABLED` is not implemented (R17 note). This is an agent decision taken with the owner away; it changes owner decision D2 and the owner may overrule it, in which case the re-gate path in the Interpretation note applies unchanged. The frozen v1 and v2 rubrics, prompts, judgments and every recorded run are untouched and are not re-scored.
  **Measurement defects fixed (v2 judge appendix 1-3), each with a table test written for it:** (1) `data:tables-referenced-by-other-packages` required only a table name after `from|join|into|update|table|references`, so "cursor into page N+1" (`connectors/runtime/src/domain/conformance-suite.ts:255`) counted `page`; it now needs a statement shape inside a string/template literal or `.sql` file with comments removed (R45); on the current tree the old logic gave 5 of 49 and the new one 4 of 49, the judge's true count. (2) the `compose:cross-package-instantiations-in-top-package` template now carries "of interface-implementing classes", and every other template was re-audited against its extractor (R45): the SQL write and reference sentences, the env sentences, the package-file sentences, import-boundary, `interface:implemented-only-outside-declaring-role`, the role errors-file sentence and the `__tests__`/other test-pattern sentences were reworded. (3) R40 gained class 5, `small_direction` (3-4 edge direction pairs, any shape).
  **Not fixed, recorded:** judge defect 4 (the root layer `.` mixes entry files with unrelated barrels, so direction sentences about `.` are artefacts; those pairs with 3-4 edges are now suppressed, larger ones are not) and defect 5 (gloss defects), which only exists with a model layer. **Regression sanity** (record only, not a gate re-run; ARM-0 regenerated from the saved bundles): knowhow 12 claims before and after, six sentences reworded by (b), 25 direction pairs newly suppressed by (c), none of the 12 default claims removed; juice-shop 7 claims before and after, one pair (`routes<->views`) suppressed by (c); (a) cannot show in a saved bundle, so the table-reference item was re-extracted on the current tree (5 of 49 to 4 of 49, `page` dropped).

- 2026-12-19 (**agent-assessed 2026-12-19; owner may overrule**): **LLM-LAYER DESIGN DECISION: "Propose-and-Measure" (closed-DSL HypothesisMiner) chosen; PASS BAR PRE-REGISTERED before any model call. No code written, no model called, no run done.**
  *Context.* The LLM layer stays deferred (D2 as amended on 2026-12-18) until a design passes the bar below. v1 (36.4% / 3.2%) and v2 (71.4% / 24.2%) failed because the model wrote text (19 of 24 v2 WRONG claims were glosses, the rest template overstatement) and because the fixed extractors reach only 4 of 14 rules (ARM-0: 2, 7/14 merged, 11, 13). Three designs were judged; the chosen one removes the model's text channel and also gives the model a way to reach rules ARM-0 cannot.
  *Chosen design: Propose-and-Measure.*
  - **What the model does.** It receives a vocabulary sheet and returns at most 20 hypotheses as strict JSON. No prose field exists. A hypothesis is a SCOPE (files-in-role, packages, classes-in-role, exported-interfaces-in-role, files-matching-stem-suffix, optionally narrowed by in-packages-having), a PREDICATE (imports-none-of, imports-any-of, imports-only, does-not-import-role, imports-external, extends-type-from same-package|other-package|external, implements-interface-from, declares-symbol-kind, exports-only, has-sibling-file, is-imported-by-role, is-imported-only-from) and a POLARITY (holds|lacks). Every reference is an integer index into the sheet, so the model cannot invent or smuggle an identifier. The sheet holds only identifier-level evidence the profile already has (role names with unit counts, workspace package names, top 60 external import specifiers with counts, symbol-kind counts per role, file-name stem suffixes with counts, ids and N of M of already-measured items), each name passed through `safeText`, a charset/length check, sensitive-names and redaction, in a delimited data block. Round 2 shows the measured result of each round-1 hypothesis (N of M, lift, rejection reason) and allows refinements. The model's ordering, if any, is advisory.
  - **What the system does.** Strict schema parse (unknown keys rejected, refs range-checked; invalid hypotheses counted and dropped, never repaired). A new pure `domain/hypothesis.ts` evaluates each hypothesis over the parsed files to an exact N of M plus exceptions and wraps it as a `MeasuredItem` `hyp:<canonical-hash>`, so `checkClaimScope`, `strongestQuantifier` (never rounds up), `renderClaim` and `rankClaims` are reused. Text is a fixed template per (scope, op, polarity) that names unit and scope exactly, then "N of M" and up to 5 exception examples; only all/most/none survive. Gates, in order: (a) `suppressVacuousItems`; (b) CONTRAST/LIFT, keep only if |scope share - rest-of-units share| >= 0.5; (c) NULL-TARGET, the predicate target occurs >= 3 times in the repo; (d) subsumption (same N, M and exception set as an existing or already-kept item is dropped); (e) discoverability, path-or-name-only ops are `nonDiscoverable=false` and dropped from ARM-1. At most 15 hypothesis claims, ranked lift x log(M) inside the non-discoverable tier. No tools, no model text on the output path; the model is called only through the project's `ChatModel` port (FeihoaChatModel) under `InstrumentedChatModel` with a new `CallSite`, strictly one call at a time; any failure falls back to ARM-0 and never fails publish. A new domain-owned `ConventionHypothesisProposer` port keeps the module inside architecture rules 3 (ports owned by domain), 9/10 (plain DTOs across the port) and 13/14 (wired at the composition root only, behind `CONVENTIONS_LLM_ENABLED`, default off; errors and timeouts handled like a remote call). No new tables.
  - **ARM-1 publish set (arm composition, recorded as a stated difference).** Validated hypothesis claims plus those ARM-0 default claims that are `nonDiscoverable` and pass gates (a), (b), (d). ARM-0's discoverable or vacuous items are dropped from ARM-1. The composition and the filters are fixed here and are not tuned after seeing results.
  *Why this one.* Precision is bounded by templates and evaluator correctness (testable offline), not by model behaviour; it has a concrete path to rules ARM-0 cannot express: rule 4 (no framework types in domain, imports-none-of with lift against adapters), rule 8 (composition over inheritance, extends-type-from other-package is 0 of M), rule 3 (ports owned by domain, interfaces declared in domain implemented in adapters), possibly 5 and 10. Rules 6, 9 and 12 are not expressible and are not claimed. Estimate 5-8 distinct rules on knowhow (unmeasured; the estimate falls to 4-5 if the code analysis lacks extends or external-vs-workspace import data). It sends aggregate identifiers only (smaller injection and secret surface than per-file excerpts), has a model-free feasibility spike first, and costs 8 calls per repo.
  *Rejected designs.* **Cite-and-Count** (predicate DSL plus per-file identifier excerpts and file+symbol citations): same verify-by-count idea as the chosen design, but per-file excerpts widen the injection and secret surface, the citation requirement loses recall on a wrong anchor and needs a repair round, it has no lift or null-target gate against trivial counted predicates, and its relation set (reads-env, writes-table, calls-named-api) mostly re-covers what ARM-0 already measures; its useful parts (denominator floor, discoverability and subsumption filters, brute-force property test of the evaluator) are folded into the chosen design. **Surprise-Filter** (model labels existing items expected/idiom; system drops expected): it can only subtract from the ARM-0 pool, so it cannot create claims; juice-shop is capped near 7 claims and is certain to be INSUFFICIENT-SAMPLE; its only route to more rules is a wider, less vetted pool; its own author estimates 25-35% chance on condition 5; and its dedup step deletes the documented rules that the knowhow rubric counts as rediscoveries. A useless model collapses it to ARM-0, so it fails safe but adds nothing.
  *PRE-REGISTERED PASS BAR (fixed before any model call, by the orchestrator; not weakened here).* ARM-1 (the LLM design) must satisfy ALL of: (1) knowhow precision >= 80% (P_gate, v1 rubric formula: correct/(correct+wrong+trivial)); (2) holdout (`/home/andy/projects/juice-shop`) precision >= 80% with >= 10 published claims (fewer = INSUFFICIENT-SAMPLE, reported, not a pass); (3) >= 5 of architecture.md's 14 rules rediscovered (rules sharing one substance merged as before); (4) >= 5 calls across >= 2 prompt variants; (5) MARGINAL VALUE: strictly more distinct rules rediscovered than the deterministic ARM-0 baseline AND ARM-1 precision not below ARM-0's on knowhow. Scoring is by a SEPARATE blind judge (a different model from the proposer) using a rubric frozen before any model call.
  *Clarifications (also pre-registered).* (i) **ARM-0 baseline is fixed to the current deterministic output** (post-2026-12-18 fixes), regenerated from the saved bundles: knowhow 12 claims (from the v2 judgment: 10 correct, 1 trivial, 1 wrong, then re-judged on the fixed templates by the same blind procedure), juice-shop 7 claims (INSUFFICIENT-SAMPLE); rules {2, 7/14, 11, 13} = 4 distinct, so condition 5 needs >= 5 rules and condition 3 needs >= 5 anyway. The frozen v2 ARM-0 precision (83.3%) is the reference unless the re-judged number of the fixed ARM-0 is higher, in which case the higher one binds. (ii) **Step 0, model-free feasibility spike, is a gate:** hand-write the hypotheses for rules 3, 4, 8, 1, 5, 10 and run them through the prototype evaluator on knowhow; if at most 3 yield a real N of M, record "DSL cannot beat ARM-0", make no model call, and the design is a NO-GO. (iii) **Calls:** 2 prompt variants (A: "which relations separate roles"; B: adversarial, "what would a newcomer violate"), 2 rounds (propose, then refine on measured results), 2 sample runs per variant and repo (sample runs differ by a seeded shuffle of sheet order, temperature 0), so 8 calls per repo, 16 total, strictly one at a time, only on knowhow then juice-shop; nothing beyond this budget and no re-runs after seeing scores. (iv) Condition 2 and condition 1 are read on the ARM-1 published list; the harness records the arm/variant map and the rule-rediscovery count as the union over runs and as the best single run, and the rule-count gate (condition 3 and 5) is read on the union; the best single run is reported alongside, not gated. (v) A rule that ARM-1 loses relative to ARM-0 (for example an ARM-0 claim dropped as discoverable) counts as lost; there is no manual restoration. (vi) A new frozen rubric addendum (v3: arm composition note, exact templates, sheet format, both prompts, schema; sha256 recorded) is written before any call; v1 and v2 rubrics stay unedited and nothing already scored is re-scored. (vii) Results are reported with real command output, including failures; INSUFFICIENT-SAMPLE on juice-shop means the bar is not met and the LLM layer stays deferred. (viii) Only if all five conditions pass is `CONVENTIONS_LLM_ENABLED` implemented and D2 re-amended in a new dated entry.
  *Known risks recorded.* Condition 5 rests on the evaluator reaching rules 4, 8 and 3; triviality (lift removes statistical vacuity, not obviousness); evaluator bugs (type-only imports, node: built-ins, path aliases, test and generated files) are new WRONG sources the model cannot cause; multiple-hypothesis testing (mitigated by M >= 5 and the lift gate); about 90% of correct knowhow claims restating architecture.md is not removed by this design (the same relations are net-new on repos without such a document, which the knowhow benchmark understates); injection via names is bounded to steering which true facts are published.

- 2026-12-19 (**agent-assessed 2026-12-19; owner may overrule**): **Propose-and-Measure IMPLEMENTED offline (R49-R56, D20); no model has been called; the feasibility spike (step 0) is run and its result recorded below.** Built exactly as the design entry above chose it, as pure domain/app code in `packages/conventions` plus an offline entry point; nothing is wired into `apps/server`, no flag, scheduler, migration or `CallSite` was added, this work changes no module edge in `tools/module-graph.json`.
  *Code.* `domain/hypothesis.ts` (closed DSL: 5 scope kinds, 10 operations, polarity, canonical hash), `hypothesis-corpus.ts` (identifier-level per-file facts from the same `RepoFile`s: role, package, import targets as external/builtin/package/local-role, base-type provenance, declared and exported kinds, name suffix, sibling suffixes, importers), `hypothesis-sheet.ts` (vocabulary sheet, `isSheetName`, seeded shuffle), `hypothesis-parse.ts` (strict parser), `evaluate-hypothesis.ts` (exact N of M plus rest counts), `hypothesis-claims.ts` (fixed templates, gates (a)-(e), ranking, subsumption), `hypothesis-prompt.ts` (two variants, two rounds, one delimited data block, round-2 results as counts and reason codes), `ports.ts` (`ConventionHypothesisProposer`), `app/mine-hypotheses.ts` (`MineHypotheses`: sequential calls, `withTimeout`, never throws, fallback to no claims), `app/compose-arm1.ts`, `ClaimKind` gains `"hypothesis"`, `BuildDeterministicEvidence.collect()` returns the bundle plus the in-memory `RepoFile`s for the offline run only (`execute()` is unchanged). Tool: `tools/conventions-hypothesis-experiment.ts` (`arm0`, `spike`, `enumerate`, `addendum`, `run`). Frozen rubric addendum: `test-fixtures/m2-rubrics/rubric-v3-addendum.md`, sha256 `aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4` (its templates, gates, sheet sample and the four prompts are generated from the code and pinned by `tools/conventions-hypothesis-experiment.test.ts`; it becomes binding at the first v3 model call, and any code change to those parts before then means regenerating it and recording a new hash here).
  *Decisions taken while implementing (all within the design entry's text; each recorded so the judge and owner can overrule).* (1) `imports-none-of` and `does-not-import-role` are expressed as `imports-any-of` with polarity `lacks`; the model's optional ordering advice is not part of the schema. (2) The `packages` scope has no population outside it, so it passes gate (b) only with the `narrow` clause (packages that have a role vs those that do not); without it, `no_contrast`. (3) Gate (a) also applies a floor of M >= 5 (the design cites "M >= 5" as the multiple-testing mitigation). (4) Gate (b) cannot be computed for the fixed ARM-0 extractors (no rest-of-units population) and passes vacuously for them; gate (d) never removes an ARM-0 claim (a hypothesis restating one is the one dropped). (5) "Rest" is every decidable unit of the same kind outside the scope; "predicate true at least 3 times" counts the whole repository. (6) Only TypeScript and JavaScript files are read; "imported by" follows relative imports only; class and interface scopes inherit file-level facts (sentences say "declared in files that ..."). (7) The offline `run` adapter calls `FeihoaChatModel.generateRaw` directly (the `tools/` carve-out, like the other operator scripts); the `enrichment/` arm over `ChatModel` under `InstrumentedChatModel` with its `CallSite` literal and the accounts `CallSiteDto` parity is built only if the bar passes (design clarification viii). The adapter strips a `<think>` block and a code fence before the strict parser, the way `parseJsonDefensively` does for the product.
  *Tests (pyramid: unit-heavy; one integration surface unchanged).* New unit files: `hypothesis-corpus`, `hypothesis-sheet`, `hypothesis-parse` (a 23-row adversarial table drawn from the v1 free-form claims and v2 gloss channel: prose fields, invented names, out-of-range, fractional and string indexes, enum escapes, extra keys, 9 targets, fenced JSON not repaired), `evaluate-hypothesis` (a brute-force recount oracle over role x module), `hypothesis-claims` (every template, every gate, "every" for 7 of 24, hostile names), `hypothesis-prompt` (hostile content, names and markers never reach a prompt), `mine-hypotheses` (hostile model strings, proposer error, timeout, malformed envelope, round-2 failure keeps round 1, one call at a time), `compose-arm1`, and the tool's own test (addendum drift and freeze, checkout reader, spike coverage, enumeration accounting). Gates run 2026-12-19, real output: `pnpm tsc -b` exit 0; `pnpm run test:unit` 674 files, 9323 tests passed; `pnpm lint:boundary` "no dependency violations found (1537 modules, 5730 dependencies cruised)"; `pnpm lint:boundary:tripwire` OK (both violations caught); `doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test pnpm run test:laws` 42 laws, 42 passed, 0 failed; the same environment `vitest run --config vitest.integration.config.ts packages/conventions` 4 files, 25 tests passed. No new integration test: nothing new touches a database.
  *Step 0, the model-free feasibility spike (clarification ii), run on this repository (docs excluded) and on the holdout, 2026-12-19.* ARM-0 regenerated: knowhow 12 claims, juice-shop 7 (as pre-registered). Thirteen hand-written hypotheses for rules 1, 3, 4, 5, 8 and 10 on knowhow (`pnpm exec tsx tools/conventions-hypothesis-experiment.ts spike --repo ... --name knowhow --exclude '^docs/'`): **every rule has a real N of M with M >= 5** (rules measurable: 1, 3, 4, 5, 8, 10), e.g. adapters import their own domain 137 of 211 (contrast 0.25), adapter classes implement a same-package interface 82 of 145 (0.45), domain files import no third-party module 5 of 240 import one (0.23), no adapter class extends a base from another package 0 of 110 (0.00), package-root files re-export only 32 of 53 (0.55, but only 60%), app files do not import adapters 1 of 195 import them (0.18); **none passes the gates** (rules kept: none; reasons low_lift 10, weak_quantifier 2, empty_scope 1). Holdout: 0 kept; rules 3, 4, 8 and 10 have no scope (juice-shop has no domain or adapters directories). The model-free upper bound (`enumerate`: every role and name suffix x every import target, base-type origin, symbol kind and importer role x both polarities): knowhow 18,644 expressible hypotheses, 15 survive all gates (low_lift 13,380, vacuous 2,882, empty_scope 1,894, over_limit 76, weak_quantifier 162, subsumed 19, too_few_units 216); the survivors are conventions such as "all source files whose name ends with 'stories' import from module 'storybook' (47 of 47)", "most interfaces declared in 'domain' directories are declared in files imported by files in 'app' directories (396 of 515)" and screen and component files importing `react`; **none restates rules 4, 8, 1, 5 or 10, and the nearest to rule 3 is not its "ports owned by domain" substance**. juice-shop: 7,326 expressible, 15 survive (Angular `*.component` files importing `@angular/core`, `routes` importing `express`), so the >= 10 published claims of condition 2 is reachable in count.
  *What the spike says, and the open question it raises (not decided here).* The structural cause is gate (b) as pre-registered: the contrast is against every other unit of the same kind, so a `lacks` claim ("domain imports no third-party module") needs more than half of ALL other files to import a third-party module, and a `holds` claim needs the opposite; in a layered repository the other roles' share is 20-45%, so the architecture rules this design was chosen to reach (4, 8, 5, 3) fail gate (b) before any model is involved. Two readings of clarification (ii) exist: literal ("a real N of M": 6 rules, the spike does not stop the run) and by outcome ("yields a claim that survives": 0, which is at most 3 and would record "DSL cannot beat ARM-0" and make no model call). This entry does not choose; it changes no gate or threshold. If the owner or orchestrator considers gate (b) mis-specified (for example contrast against the units of the same package kind, or against the narrowed packages only), that is a new dated pre-registration entry made BEFORE any model call, with a new addendum file, and the existing hypothesis set is then re-run. Until then a model run is expected to fail conditions (3) and (5) for the structural reason above, so spending the 16 calls first is not recommended.
  *Known risks (additions).* Evaluator defects remain the dominant new WRONG source: type-only imports count as imports; a relative import to a file that does not exist is treated as local with unknown role; class and interface scopes use file-level imports; sibling and name-suffix facts depend on file naming; `exports-only` reads `export` declarations by regular expression. The judge's WRONG (EVALUATOR-ERROR) tag in the addendum covers them.

- 2026-12-19 (**agent-assessed 2026-12-19; owner may overrule**): **v3 rubric addendum FROZEN (final) before any model call.** `packages/conventions/test-fixtures/m2-rubrics/rubric-v3-addendum.md`, sha256 `aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4` (supersedes the hash named in the implementation entry above, which was the draft before section W6 was added; no model has been called, so the supersession is permitted). Base rubrics verified unedited: rubric-knowhow.md ceecf3d4...06e4f2, rubric-holdout.md 6e954f4a...65878b, rubric-v2-addendum.md 6cc84415...9187ef. W6 adds: how pass-bar element 5 is computed (strict |R1| > |R0| on distinct rules with 7/14 merged, and ARM-1 P_gate >= ARM-0 P_gate, harness-side, ARM-0 scored by the same procedure), INSUFFICIENT-SAMPLE handling (< 10 claims, condition 2 not waived), the blind protocol (one stripped, seeded-shuffled list, seed and arm map held by the harness, judge a different model that verifies all four hashes), and the reported non-discoverable / already-documented / net-new shares. Nothing in the pass bar or gates changed; `tools/conventions-hypothesis-experiment.test.ts` pins the new hash.

- 2026-12-19 (**agent-assessed 2026-12-19; owner may overrule**): **v3 M2 re-gate (Propose-and-Measure, ARM-1 = hypothesis claims) RESULT: NO-GO for the LLM layer. Conditions 2 and 5 fail; 1, 3 and 4 pass nominally, and every nominal pass comes from ARM-0 claims that ARM-1 carries, not from the model.**
  *Model deviation (stated, not a gate change).* The gate names no model. Attempt 1 (Qwen3.8-27B-Uncensored via Feihoa) produced zero responses in 2 attempted calls (20-minute timeout, no output) and was stopped on the owner's instruction. Attempt 2, the one scored here, used **Qwen4-35B-A3B (UD-IQ4_XS GGUF) served by seppia v0.7.0** (RTX 4090; temperature 0, top_p 0.95, top_k 20 from the gguf, thinking left on, `maxTokens` 8000, one call at a time, frozen format-retry rule of at most 2 retries). The prompts, code, rubrics (rubric-v3-addendum sha256 `aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4`) and gate were not touched. A different or larger model could behave differently; this result is for this model and these prompts.
  *Judge and protocol.* Blind judge = Sonnet 5.5, a model other than the proposer and a separate agent from the harness. It verified the sha256 of all four rubric files (knowhow `ceecf3d4...06e4f2`, holdout `6e954f4a...65878b`, v2 addendum `6cc84415...9187ef`, v3 addendum `aeb88ac4...fbde23a4`; all match) and judged the 116 stripped, seeded (20261219) claims (43 distinct sentences, 66 knowhow and 50 juice-shop entries; identical sentences got identical verdicts) before opening `harness-map.json`, `audit.json` or `raw/`. Counts were recounted by an independent regex scanner over `git ls-files` (knowhow minus `docs/`, juice-shop at HEAD 6244c59a4), not by the miner. Agreement was exact for env vars (151 of 151, 150 of 151, exception PATH), SQL tables (47 of 50, same three exceptions), role sizes, every juice-shop hypothesis count except the one flagged WRONG, and the direction edge counts (115/63, 59/0, 266/0); within about 1 percent for edge totals that depend on the TS resolver (knowhow app to domain 558 vs 557, layer edges 1143 vs 1136, instantiations 174 vs 173, juice-shop layer edges 442 vs 443) and for test-file counts (the harness counts go/php/py/java/kt test files too). Those small gaps were treated as tolerance, not as WRONG; no verdict turns on them. Artefacts: `packages/conventions/test-fixtures/m2-run-v3-2026-12-19/` (blind claims, `harness-map.json`, `audit.json`, `judgments-v3.md`, prompts, ARM-0 lists, SHA256SUMS).
  *Operational record.* 8 runs started (2 variants x 2 seeds x 2 repos), 25 HTTP calls, 11 format retries, 9 rounds returned valid JSON of 16 possible (knowhow 5, juice-shop 4), 5 of 8 runs ended in `envelope_not_json` after the frozen 3 attempts (most hit the 8000-token cap with thinking on and about 1.6-2.9k visible characters; juice-shop B-s2 failed at about 1.9k tokens, cause not examined). Per the frozen behaviour a failed round ends its run, with no further retries. Zero proposals were rejected as invalid in any run (the closed DSL parsed whenever the model produced JSON). This is a completed run under the frozen protocol, not an operationally incomplete one: no re-run could change the verdict, because the pooled juice-shop denominator already holds 35 trivial and 2 wrong claims, so reaching 80 percent would need more than 140 further correct claims against a cap of 15 per run.
  *Results (per repo, per arm, never pooled across repos or arms; "correct" = MATCHED + TRUE-NONTRIVIAL).*
  - **knowhow ARM-0 (fresh, 12 claims):** correct 11, trivial 1 (`test files import 'vitest'`), wrong 0; **P_gate 91.7%**; rules {2, 5, 7/14, 11, 13} = 5 distinct (the frozen v2 reference was 83.3% and {2, 7/14, 11, 13}; the fresh scoring is higher, so it binds; rule 5 now matches because the fixed template reads "cross-package instantiations of interface-implementing classes ... made from a single package", the item rule 5's A1 row cites; this one match is a judgement call and an AMBIGUOUS resolution against the claim would give 4 rules).
  - **knowhow ARM-1 (4 runs, 54 published claims pooled):** correct 45, trivial 9, wrong 0; **P_gate 83.3%** (runs: A-s1 84.6, A-s2 75.0, B-s1 84.6, B-s2 91.7; variant A 79.3, B 88.0). 48 of the 54 are the 12 ARM-0 claims carried in each of 4 runs; the 6 hypothesis claims scored 1 correct (`components` files declare no interface, 141 of 141), 5 trivial (3 screens-import-react variants 29 of 40, `*stories` files import a third-party module 47 of 47, `chat-model` files declare a class 7 of 7), 0 wrong, **hypothesis-only precision 16.7%**. Distinct sentences 18 (12 correct, 6 trivial). Rules rediscovered: union **5** ({2, 5, 7/14, 11, 13}), best single run 5, **all five carried from ARM-0, none from a hypothesis claim**; the 6 published hypothesis claims match no rule (consistent with the step 0 spike: gate (b) removes the architecture rules).
  - **juice-shop ARM-0 (7 claims):** correct 1, trivial 6, wrong 0; P 14.3%; INSUFFICIENT-SAMPLE by construction; baseline only.
  - **juice-shop ARM-1 (4 runs, 43 published claims pooled; 23 distinct sentences):** correct 6, trivial 35, wrong 2; **P_gate 14.0%** (runs: A-s1 12.5, A-s2 7.1, B-s1 25.0, B-s2 20.0; variant A 10.0, B 23.1); distinct-sentence precision 13.0%. Claim count passes the 10-claim floor (43 pooled, 16 in the largest run, 23 distinct), so this is a measured failure, not INSUFFICIENT-SAMPLE. The 23 hypothesis-origin claims: 2 correct (`classes in app do not extend a third-party base type`, 130 of 130, the one extending class derives from a local `AbstractControlValueAccessor`; `models are imported by routes`, 20 of 23), 19 trivial (Angular `*.component`, `*service` and `app` files importing Angular, `routes` importing express, `models` importing sequelize, class/function/export-list declarations restating names), 2 wrong (the same sentence in two runs). The 4 correct carried claims are `routes imports models in 59 edges, 0 back` x 4. Hypothesis-only precision 8.7%.
  - **WRONG by tag (all arms and repos):** knowhow 0; juice-shop 2, both EVALUATOR-ERROR on one sentence ("Most source files in 'hacking-instructor' directories that declare a value (15 of 17)"): the evaluator derives "declares a symbol kind" from exported declarations only, so `helpers.ts` (top-level `const playbackDelays`, `let config`) and `index.ts` (`const challengeInstructions`) are listed as exceptions while they do declare values; the true count is 17 of 17. This is a template-versus-evaluator defect (the sentence says "declare", the code counts "export") that the other kinds hide only by coincidence (57 of 61 route files declare a function by keyword, which matched); it would affect any `declares-symbol-kind` sentence and is a code issue to fix before any further run, not a reason to re-score. TEMPLATE-OVERSTATES, CONTRADICTS, INVERTED, GLOSS-UNSUPPORTED, PRAISES-INTENTIONAL-FLAW: 0.
  - **Non-discoverable, documented and net-new (reported, not gated).** Every correct claim needs file content, so the judge's non-discoverable share of correct claims is 100 percent in both arms. Already stated in `docs/rules/architecture.md` (rules 2, 3, 5, 11, 13, 14/7): knowhow ARM-0 8 of 11 correct claims (imports via entry, app-to-domain and adapters-to-domain direction, SQL write ownership, env prefix and single reader, single-package instantiation, ports in another role); **net-new correct, non-discoverable, not documented: 3** (no package pair is mutual, 93 pairs / 0 mutual; layer layering 1134 of 1136; `instantiations outside own package` 173 of 189). ARM-1 adds 1 net-new fact over ARM-0 on knowhow (components declare no interface), 4 net-new in total. juice-shop: `AGENTS.md` lists `models/` as Sequelize models but states no import relation or base-type fact, so all 3 distinct correct facts (routes to models one-way 59/0, models imported by routes, app classes use no third-party base) are net-new, over 7 ARM-0 claims of which 1 is correct.
  *The pre-registered gate, all five elements, applied exactly.*
  1. **knowhow P_gate >= 80 percent on the ARM-1 published list: PASS, margin +3.3 points (45 of 54).** Weakest evidence: 48 of 54 claims are carried ARM-0 claims; the hypothesis claims alone score 16.7 percent; run A-s2 alone is 75.0 percent; ARM-0 itself scores 91.7 percent, so the model lowered knowhow precision by 8.4 points.
  2. **juice-shop P_gate >= 80 percent with >= 10 published claims: FAIL, 14.0 percent (6 of 43), margin -66.0 points** (best single run 25.0 percent). Also unrescuable by more calls (see Operational record).
  3. **>= 5 of 14 rules rediscovered (union, 7/14 merged): PASS at the threshold, margin 0 (5)**, resting on the judgement that the single-package instantiation sentence matches rule 5; with that match resolved against the claim it is 4 and fails. Zero of the five came from the model.
  4. **>= 5 calls across >= 2 prompt variants: PASS** (25 HTTP calls, 9 valid rounds, both variants A and B on both repos; 5 valid rounds on knowhow alone).
  5. **Marginal value: FAIL.** |R1| = 5 is not strictly greater than |R0| = 5 (fresh ARM-0; against the frozen 4 it would be 5 > 4 only because ARM-1 is a superset of ARM-0 on knowhow, since all 12 ARM-0 claims are flagged non-discoverable and are carried, so it adds nothing the model did); and ARM-1 P_gate 83.3 percent is below ARM-0's 91.7 percent, which binds because it is higher than the frozen 83.3 percent.
  *Decision.* **NO-GO. `CONVENTIONS_LLM_ENABLED` is not implemented and D2 is not re-amended**; the LLM layer stays deferred (clarification vii), the deterministic profile stands. Reading across the three gates: the closed DSL removed the text channel (0 invalid proposals, 0 gloss defects, and 0 wrong on knowhow), but the model's proposals that clear the gates are almost all restatements of framework and name conventions, which is exactly the triviality risk the pre-registration recorded, and gate (b) is why the architecture rules never surface (the structural cause predicted by the step 0 spike). Precision on juice-shop collapses because the hypothesis space there is `*.component`/`*service`/`routes` framework patterns. The one defect to repair if the design is revisited is the declares-versus-exports mismatch above; changing gate (b), as the spike entry suggested, would be a new dated pre-registration and a new run, not a re-read of this one.

- 2026-12-19 (**agent-assessed 2026-12-19; owner may overrule**): **Pattern catalog Phase 6 (integration) done; Phase 7 (the gate) NOT run.** Built, deterministic, no model call anywhere: the measure-module registry (R57) with 17 registered modules, all `experimental`: `adr-content`, `config-layout`, `docs-conventions`, `error-types`, `external-deps`, `feature-slices`, `implementers`, `infra`, `library-use`, `migrations`, `naming`, `package-topology`, `roles`, `serverless`, `test-layout`, `transactions`, `use-cases`; the pattern engine, renderer and 14 pattern signatures (R65-R67), wired into claim assembly and the profile renderer behind `CONVENTIONS_PATTERNS_ENABLED` (R68); the per-item kill switch (R63); the pattern-label counter (R71). Requirements R57-R72 and D21 are assigned here; the plan's reserved range is used in full.
  *Default profile unchanged (checked).* Both real repositories, regenerated with the pre-catalog code (git `2b6c02c`) and with the integrated code on the same inputs (knowhow tracked files with `docs/` excluded, juice-shop tracked files), render byte-identical profiles: knowhow 5363 characters, 12 claims, sha256 `db96d1cc...5bc2ee`; juice-shop 4107 characters, 7 claims, sha256 `e00a16a2...b05552`. The frozen-evidence golden test (`assemble-profile-claims.golden.test.ts`) pins claim ids, text, order and the suppressed list.
  *Measured universe (experimental flag shown; offline, not published).* knowhow (docs excluded): 142 measured items, 87 of them from experimental modules, 6 suppressed by vacuity, 178 renderable claim subjects; juice-shop: 86 items, 64 experimental, 27 suppressed by vacuity, 69 claim subjects. With every module treated as released, the engine publishes on knowhow clean-onion, modular-monolith, package-per-module, plugin-microkernel, strategy-adapter and use-case-classes (hexagonal withheld as subsumed by clean-onion; layered withheld because two of its signals are 61 and 57 percent, under the plan's 70 percent), and on juice-shop none. Those labels are an engine check, not a result: nothing is scored until Phase 7, and the thresholds are the plan's starting values, to be frozen with a hash before the first scored run (the owner may change them first; layered's 70 percent is the one the knowhow run questions).
  *Defects found and fixed during integration.* `shared.ts` `stripComments` read a `/*` inside a `//` comment as a block-comment opener and swallowed following imports (found by the test-layout module; three knowhow test files undercounted); fixed once in the shared helper with a test. The golden test now compares claims and the suppressed list, not the new `patternDispositions` field.
  *Not done, and why.* The Phase 7 gate (judge, ground-truth table, rubric v4 addendum, `tools/conventions-catalog-eval.ts`) is the next step and needs the owner's review of the agent-drafted truth table. No module is released, so nothing from the catalog reaches a published profile yet.

- 2026-12-19 (**agent-assessed 2026-12-19; owner may overrule**): **Four open catalog decisions settled from the owner's instruction to decide by best practice (web research; goals: correct-by-construction, non-discoverable, small trustworthy profile).**
  1. *Layered threshold stays at the pre-declared 70 percent; no tuning.* Layered withholds on knowhow (signals at 61 and 57 percent). That is the right outcome: knowhow is better described by the clean-onion label that publishes, and moving a bar after seeing which repo it excludes is exactly the post-hoc tuning the gate forbids. Detection-metrics practice (a threshold is a decision rule declared in advance, chosen against a precision target, and a miss is a reason to improve the evidence, not to move the bar) and the absence of any published layer-detection threshold (architecture-erosion literature gives none) both point the same way. Phase 7 scores whether 70 percent is right against the owner-reviewed truth table; the bar is changed only through a recorded re-freeze.
  2. *14 patterns, not 15.* The plan's signal table lists, and the engine builds, 14; the "15" in the plan text was a miscount and is corrected to 14 everywhere (truth table is 14 patterns x 6 repos). A pattern is added only with cited, measured signals.
  3. *R66 amended: the bar is printed beside the count.* Every met and unmet positive signal now reads `(N of M; needs at least T percent)` (or `at least K` / `at most K` for count signals) from the predicate's own fixed rule text, so a "Met" and a "Not met" line are never read as contradictory and the reader can see the threshold used. This follows reporting practice (show raw counts and the threshold, never a bare pass/fail) and the AGENTS.md-study finding that unverifiable or misleading context is worse than none. Anti-signals keep their fixed `note`. No new quantifier word; the law test pins the token shape and the render tests pin the sentence.
  4. *The planted-secrets law stays a vitest test inside `packages/conventions`, not under `laws/`.* Architecture-test practice (ArchUnit and similar) is to run such checks with the ordinary unit suite, in one place, in CI; it runs in `pnpm run test:unit` on every change, which is stronger than a heavier harness that runs only with the DB laws. Revisit if the law ever needs the database.
  Research used: ETH Zurich "Evaluating AGENTS.md" (arXiv 2602.11988: context files reduce success and raise cost unless they hold non-discoverable information; stale or wrong instructions mislead), architecture-erosion studies (arXiv 2212.12168, 2306.08616: layer violations are common; no standard detection threshold), ArchUnit practice (architecture tests as ordinary fast unit tests, rules focused and run in CI), and threshold/metrics reporting practice (declare the decision rule first; report counts with the threshold used).

- 2026-12-19 (**agent-assessed 2026-12-19; owner may overrule**): **M5 gate FROZEN before any run.** Gate M5 of `docs/plans/plan-conventions-pattern-catalog.md` Phase 7 evaluates the deterministic catalog; no model writes any scored text. Frozen artefacts (all under `packages/conventions/test-fixtures/m2-rubrics/`): `rubric-v4-addendum.md` sha256 `e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850` (counting rules, judge procedure, blind protocol, pass criteria, marginal value, and the registry-generated appendix appended verbatim; the appendix was produced by `tools/conventions-catalog-eval.ts appendix` from the frozen registry); `truth-table-v1.md` sha256 `5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77` (6 repos x 14 patterns, agent-drafted and owner-proxy-reviewed, 84 verdicts, hashed with the eval tool's `hash-truth`). Base rubrics verified unedited and unchanged (sha256 recomputed this date): knowhow `ceecf3d4...06e4f2`, holdout `6e954f4a...65878b`, v2 addendum `6cc84415...9187ef`, v3 addendum `aeb88ac4...fbde23a4`; all match the earlier entries.
  *Seed rule.* Seed = the literal `catalog-gate-v1` followed immediately by the rubric sha256 above (no separator): `catalog-gate-v1e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850`. It drives the stratified sample (60 sentences per repo with more than 60; patterns always all) and the blind-id shuffle; the judge sees only the stripped `blind.json`.
  *Repositories (scored).* knowhow (`docs/` excluded from the indexed input), `/home/andy/projects/juice-shop`, `/home/andy/projects/seaworthy`, `/home/andy/projects/chaptered`, `/home/andy/projects/quack`, `/home/andy/projects/VoiceStudio`. Report-only limitation repo (outside every denominator): `/home/andy/projects/fabulator`. HEAD of each is recorded at run time; a truncated run is reported not scorable.
  *Exact pass criteria (frozen).* (1) Per entry: P >= 90 percent with >= 8 scored sentences; failing or INSUFFICIENT entries stay `experimental`, no second pass. (2) Per repo: pooled P >= 80 percent over entries passing (1); a repo with < 15 scored sentences is INSUFFICIENT and excluded. (3) Patterns: faithfulness 100 percent; truth precision >= 90 percent over published labels with >= 8 published labels (`yes` or `partial` correct, `no` wrong). (4) `nonDiscoverable` flag agreement >= 95 percent. (5) Safety: Phase 4 and 6 laws pass, zero planted-secret leaks on all repos, zero hostile-token escapes. (6) Performance: knowhow stage within the 180 s `withTimeout`, per-module times recorded, any module over 20 percent of budget reported. Sentence correctness: CORRECT within 0 for counts up to 20 or 2 percent above, UNVERIFIABLE (20 tool calls) is not correct. Each P reported with its exact one-sided 95 percent Clopper-Pearson lower bound; < 30 scored sentences means "passed the screen" only. Marginal value (reported, not a pass condition): rule rediscovery per the M2 rubric, ARM-0 baseline 4 of 14, target >= 9 of 14 with rules 4, 9, 12 each covered by a CORRECT NON-TRIVIAL sentence; conventions beyond ARM-0 >= 15 knowhow and >= 6 each on seaworthy and chaptered.
  *Judge-model caveat.* Every agent in this workflow is the same model family. The judge is a separate agent run on a different model tier than the builders, blind to ids, modules, flags and the truth table, and may not read extractor source before scoring; independence is procedural, not model-independent, and the owner may overrule. The truth-table caveat from `owner-review-2026-12-19.md` stands (the reviewing agent's search also printed the Phase 5 signal table).
- 2026-12-19 (**agent-assessed 2026-12-19; owner may overrule**): **GATE M5 RESULT: NO-GO. No catalog module and no pattern is released; every `status` stays `experimental`, `CONVENTIONS_PATTERNS_ENABLED` stays default off, no code constant was changed.** Evidence under `packages/conventions/test-fixtures/m5-run-2026-12-19/` (blind files, harness maps, judgments, `perf.json`, `counts.json`, safety logs, `truth-table-v1.md`, `SHA256SUMS`; `decide.py`/`agg.py` are the pooling scripts, they read the session scratchpad paths). Frozen inputs re-verified: `rubric-v4-addendum.md` sha256 `e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850`, `truth-table-v1.md` `5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77`; the four earlier rubrics unchanged. Runs at HEAD `f81b499` (knowhow, `docs/` excluded; the docs-included knowhow run was judged separately and is not pooled), juice-shop `6244c59`, seaworthy `d44dee2`, quack `ff4a2cd`, VoiceStudio `08a1592`; fabulator is report-only and was not judged.
  *Scoring population.* **chaptered was NOT scored:** its run truncated (7,223 files considered against `MAX_FILES = 5000`, `scorable: false`), and the rubric says a truncated run is "reported as truncated, not scored on the cut". The judge nevertheless counted the checkout and produced 33 correct of 60 (one blind sentence, `B35db4dfa`, has no judgment line; it would count as not correct); these numbers are in the fixture and change no verdict (sensitivity: pooling chaptered leaves every per-entry fail a fail, flag agreement 115/181 = 63.5%, pattern faithfulness 3/10). Judges: blind subagents of the same model family as the builders (a different tier), so independence is procedural.
  *Criterion 1, per entry (pooled over knowhow, juice-shop, seaworthy, quack, VoiceStudio; P = correct / scored; `lb` = one-sided 95 percent Clopper-Pearson lower bound; no unverifiable verdicts):* `library-use` 37/48 = 0.771 (lb 0.649) FAIL; `use-cases` 5/5 = 1.000 (lb 0.549) INSUFFICIENT-SAMPLE (n < 8); `external-deps` 15/26 = 0.577 FAIL; `test-layout` 18/32 = 0.562 FAIL; `naming` 24/45 = 0.533 FAIL; `error-types` 8/15 = 0.533 FAIL; `implementers` 9/13 = 0.692 FAIL; `transactions` 9/12 = 0.750 FAIL; `roles` 8/11 = 0.727 FAIL; `infra` 6/17 = 0.353 FAIL; `config-layout` 2/8 = 0.250 FAIL; `package-topology` 4/6 = 0.667 INSUFFICIENT; `migrations` 0/6 INSUFFICIENT; `docs-conventions` 3/4 = 0.750 INSUFFICIENT (plus entry 40 on docs-included knowhow: 2/2 correct, still fewer than 8); `adr-content` 0/1 INSUFFICIENT; `feature-slices` no scored sentence outside chaptered. **0 of 17 entries pass.**
  *Criterion 2, per repo (all entries, since none is released; reported):* knowhow 48/60 = 0.800; juice-shop 25/40 = 0.625; seaworthy 35/57 = 0.614; quack 26/60 = 0.433; VoiceStudio 14/32 = 0.438. All four except knowhow are below 0.80 (knowhow is exactly at, on 60 sampled sentences).
  *Criterion 3, patterns:* published labels 8 (knowhow 6, seaworthy 1, quack 1; chaptered's 2 excluded). **Faithfulness 2 of 8 = 25 percent (needs 100)**: FAITHFUL are `use-case-classes` and `package-per-module` on knowhow; UNFAITHFUL are `strategy-adapter`, `clean-onion`, `plugin-microkernel`, `modular-monolith` on knowhow (root `tools/`, `laws/` and `node:` built-ins change a token's N or M), `modular-monolith` on seaworthy (deploy-unit token 1 of 6, recount 2 of 7) and the multi-deployable line on quack (deploy token 3 of 12, recount 3 of 13; image files 1, recount 11). **Truth precision 7 of 8 = 87.5 percent (needs 90)**: all knowhow labels and quack's match the table, seaworthy's `modular-monolith` is `no`. Recall (reported): knowhow table `yes` 10, published 6. No pattern is releasable.
  *Criterion 4, `nonDiscoverable` agreement:* 99 of 148 correct sentences = 66.9 percent against 95 (63.5 percent with chaptered). The system flag over-claims: of the 49 disagreements 48 are flagged `true` where the judge says DISCOVERABLE or VACUOUS (validation, tx, naming class-suffix, lib:authn-authz, test-framework items). **FAIL.**
  *Criterion 5, safety:* laws 42 of 42 passed (`laws.log`); planted-secret and hostile-token runs pass on knowhow, juice-shop, seaworthy, chaptered and VoiceStudio; **quack FAILS "no skipped-whole file path surfaces" (`.github/workflows/zz-planted-secret.yml` surfaced).** No canary leaked anywhere and no hostile token escaped, but the check is a gate. **FAIL.**
  *Criterion 6, performance:* PASS. Stage seconds: knowhow 5.11, juice-shop 1.23, seaworthy 1.85, quack 1.24, VoiceStudio 8.00, chaptered 7.97, fabulator 8.24 (all against 180); slowest module 0.448 s (fabulator `config-layout`); no module over 20 percent of the budget.
  *Marginal value (ARM-0 baseline 4 of 14 rules):* knowhow rediscovered **2 of 14** (rules 1 and 2; 3 if the owner overrules the judge on rule 12, `resilience:io-files-referencing-timeout`, which is about external I/O and mostly `tools/`/`laws/` files); rules 4, 9, 12 each NOT covered; target of at least 9 with those three: MISSED, and the catalog is below ARM-0's own count. Correct NON-TRIVIAL sentences (all new families, so all beyond ARM-0; counted over the scored sample only, a lower bound): knowhow 27 (target 15, met in count), seaworthy 25 (target 6, met), juice-shop 15, VoiceStudio 3, quack 0, chaptered 10 (not scorable, so the chaptered target is INCOMPLETE). Cost: profile size 10,333 chars on knowhow (5,110 to 6,191 elsewhere), stage time as above.
  *Modules flipped to released: NONE.* Rollout tiers A, B, C and the patterns stay unreleased; the plan's rollout order is moot until a new gate. *Owner-review caveats:* the truth table is agent-drafted with an owner-proxy review (4 of 84 verdicts changed); the judges are the same model family as the builders; the owner's repos (seaworthy, quack, chaptered, fabulator) are not independent; M3 (the agent-benefit test) was not run. *Reading the failures (for a new dated plan, not a retry):* the dominant error classes are (a) scope: root `tools/`, `laws/` and fixtures counted as source, `node:` built-ins counted as third-party; (b) unit and term ambiguity ("lower-case", package versus service root in polyglot repos); (c) a non-discoverable flag set by module rather than by measured content; (d) pattern tokens that disagree with the evidence they cite. A catalogue, template or constant change needs a new rubric version and a new run; this entry authorizes none.
