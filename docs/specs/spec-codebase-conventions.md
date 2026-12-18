# Codebase Conventions Profile — PRD

Status: **Draft** (awaiting owner review) · Owner: Andy Beak · Last updated: 2026-12-18

Specs a new capability that reads an indexed code container and produces an evidence-backed
**conventions profile**: which frameworks and tooling it uses, how its layers depend on each other,
which named design patterns it uses, and which repeated idioms are particular to it. The profile is
indexed as ordinary searchable documents so agents (and people) retrieve it with `knowhow_search`.
Builds on `spec-code-ast-analysis.md` (deterministic parse, import edges), `spec-indexing.md`
"Container indexing policy" (whether content may reach an LLM), `spec-fact-context.md` (trust tier,
`components`), and `spec-multi-altitude-retrieval.md` (derived documents as ranked candidates).
Implements within `docs/rules/architecture.md` and `docs/rules/rule-testing.md`. Nothing here is built.

Tags used below: **[decided]** = stated by the owner (2026-12-18 conversation) or by an existing
spec; **[assumption]** = proposed here, pending owner validation. A plan decides nothing, so every
**[assumption]** is a gate for the unit that depends on it.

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

**Success measures** (all **[assumption]** until the owner sets thresholds):
- **M1 Evidence integrity:** 100% of evidence references in a published profile resolve to a real
  file and line range in the indexed commit (checked deterministically, not by the LLM).
- **M2 Precision on a known repo:** run on this repository (knowhow), at least 80% of published
  idioms are judged correct by the owner against `docs/rules/architecture.md` and the code, and the
  profile rediscovers at least 5 of that document's 14 rules without being shown it.
- **M3 Agent value:** on a fixed set of 10 "write code in this repo" tasks, an agent given the profile
  needs at least 30% fewer convention-related review corrections than the same agent without it
  (**[assumption]**; the owner counts corrections; the task set is fixed in Unit 6 before Unit 5 ships).
- **M4 Cost:** one full profile run for a 2,000-file repository stays inside a per-run token budget
  the tenant configures (default **[assumption]** 400k input tokens), with the run aborting cleanly
  when it is reached.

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
   exposes `execute()`").
4. **Verification:** every claim must cite evidence; a deterministic verifier drops any claim whose
   citations do not resolve or that has fewer than the minimum exemplars.
5. **Publication** as searchable documents (`source = 'conventions'`) per container, and per component
   for containers with clearly separate components.
6. **Triggering and budget** (when it runs, what it may spend), honouring the indexing policy.
7. **A small admin view**: status, generated time, evidence for each claim, regenerate, and dismiss a
   claim.

### Out of scope
- **Enforcing or checking conventions** on a diff or pull request. That is a different consumer (a
  review tool). The profile is the data it would use; the checker is a separate PRD.
- Style or formatting rules (linters own those) and security findings.
- Languages with no `code-analysis/` tier: they get frameworks and structure, but no import-based
  layering.
- Cross-repository comparison and organisation-wide standards.
- A new MCP tool. v1 reuses `knowhow_search` / `knowhow_fetch` / `knowhow_related` (see "Exposure").
- Editing a claim's text (dismiss only).

### Priority
Must: 1, 4, 5, 6 (deterministic evidence, verification, publication, policy-safe triggering).
Must (owner decision): 2, 3 (LLM naming and discovery). Should: 7 (admin view). Could: per-component
profiles. First to cut if time is short: the admin view, because agents are the primary end user and
the profile is useful without it.

## Requirements

Each requirement is one behaviour. IDs are referenced by "Testing / Key Scenarios".

**Evidence**
- R1. For a container, the system extracts a list of frameworks, languages and build/test tooling from
  manifests and config files, each with the file that proves it.
- R2. For a container whose languages have import edges, the system computes, per top-level package or
  directory, which others it imports. For each pair with edges in both directions, the direction with
  more edges is the dominant one and every edge in the other direction is a **violation**; it reports
  violation counts and example files.
- R3. The system groups symbols by structural shape: the same implemented interface or base type, or
  the same exported method-name set, within the same top-level directory role. It reports groups with
  at least 3 members as candidate idioms, each with exemplar refs.
- R4. All R1-R3 output is produced with **zero LLM calls**.

**Interpretation (LLM)**
- R5. The LLM receives evidence from R1-R3 plus at most N exemplar excerpts per candidate (default 3,
  each capped in length), never the whole repository.
- R6. The LLM returns, per claim: a short title, a one-sentence rule, a `kind` of `named-pattern` or
  `discovered-idiom`, a confidence of `high`, `medium` or `low`, and 1-5 evidence refs.
- R7. For `named-pattern` claims the title must be from the seed catalog; a name outside the catalog is
  re-typed as `discovered-idiom`.
- R8. The prompt asks the LLM to add `discovered-idiom` claims that the catalog does not cover, and to
  say "none found" rather than invent one.

**Verification**
- R9. A claim whose evidence refs do not all resolve to a file and line range in the indexed commit is
  dropped, and counted.
- R10. A claim with fewer than 2 distinct exemplar files is dropped and counted.
- R11. A layering `named-pattern` claim (for example "hexagonal") is downgraded to `low`, with the
  contradiction stated, when R2 violations exceed 10% of cross-package edges (**[assumption]**); it is
  never silently published as `high`.

**Publication**
- R12. A profile is published as one or more documents with `source = 'conventions'`, stable
  `source_id`s (`conventions:<container>` and `conventions:<container>:<component>`), under the same
  tenant, sensitivity and scopes as the container it describes.
- R13. Every published claim is labelled `measured` (R1-R3 only), `named-pattern` or
  `discovered-idiom`, and carries its confidence and evidence refs, so a reader can tell measurement
  from inference.
- R14. A profile document starts with a summary of at most 12 lines, with evidence below it.
- R15. Regenerating a profile replaces the prior published version atomically; a failed or aborted run
  leaves the previous profile in place.
- R16. Deleting a container, or the project that owns it, deletes its profile documents.

**Policy and privacy**
- R17. Before any LLM call (R5), the system resolves the container's effective indexing policy. If LLM
  use is off, or the lookup fails, it publishes the deterministic-only profile (R1-R3) and states
  "pattern naming skipped by policy" in it. It never falls back to calling the LLM.
- R18. Exemplar excerpts sent to the LLM exclude any file the container's own include/exclude rules
  exclude, and files matching secret-bearing patterns (`.env*`, key and credential files).

**Triggering and cost**
- R19. A run starts only when the container's indexed commit differs from the last profiled commit by at
  least a threshold (default **[assumption]** 5% of files changed, or a changed manifest), and at most
  once per 24 hours per container, unless regenerated manually.
- R20. A run has a per-run input-token budget; when reached, the run stops, keeps the previous profile,
  and records `budget_exceeded`.
- R21. An admin can start a regeneration for a container; it ignores R19's thresholds but not R17, R20.

**Exposure**
- R22. A search for "conventions of <container>" returns that container's profile document within the
  top 3 results (verified by the evaluation set in Unit 6).
- R23. A `knowhow_search` result for a code chunk in a profiled container includes, in `suggested_next`,
  a `fetch` pointer to that container's profile.
- R24. The `knowhow_search` tool description tells agents to fetch the profile before writing code in a
  repository.

**Admin view (Should)**
- R25. An admin sees, per container: profile status (`none`, `running`, `ready`, `failed`,
  `skipped_by_policy`), generated time, commit, and each claim with its evidence.
- R26. An admin can dismiss a claim. A dismissed claim is not published again unless its evidence
  changes materially.

## Non-Functional Requirements

### Performance, Security, Reliability, Scale
- **Performance [assumption]:** the deterministic stage (R1-R4) completes in under 60 seconds for a
  2,000-file repository; the LLM stage is bounded by R20, not time. Generation is background work and
  never delays a sync tick.
- **Security:** exemplar excerpts are untrusted content going into a prompt. The prompt treats them as
  data; the output is schema-validated, and no output field is executed or rendered as markup by the
  admin view (React text escaping, as elsewhere in `packages/admin`). Prompt injection inside a repo
  can at worst produce a dropped or low-confidence claim, because R9 and R11 are deterministic.
- **Reliability:** failure of any stage leaves the previous profile in place (R15). LLM errors, timeouts
  and malformed output are retried at most twice, then recorded as `failed`.
- **Scale:** one run per container at a time; a global concurrency limit (default 1 **[assumption]**)
  protects the shared LLM queue, which today serves enrichment too.

### Privacy / Compliance
- Code excerpts leave the server only to the configured LLM provider, only when R17 allows, and are
  recorded in the existing LLM usage ledger with a new `call_site` (`conventions_naming`,
  `conventions_discovery`) so the cost and volume are visible per tenant (`spec-llm-observability.md`).
- A profile inherits the container's sensitivity (R12): it cannot be more widely readable than the code
  it summarises.
- The admin view and the deterministic-only fallback state plainly whether content was sent to an LLM.

### Observability
- Counters: `conventions_runs_total{outcome}` (outcomes: `ready`, `skipped_by_policy`, `failed`,
  `budget_exceeded`, `unchanged`), `conventions_claims_total{kind,disposition}` (disposition: `published`,
  `dropped_unresolved`, `dropped_thin`, `downgraded`), `conventions_llm_tokens_total{call_site}`.
- A run logs container id, commit, counts per disposition and duration, never excerpt content.
- Gauge `conventions_profile_age_seconds{container}` so a stale profile is visible.

### Rollout & Release Safety
- Additive: new documents, new tables, new optional env vars. Flag `CONVENTIONS_ENABLED`, default off
  (`=== "true"`, the `ENRICHMENT_ENABLED` convention). Separate flag `CONVENTIONS_LLM_ENABLED`, default
  off, so deterministic profiles can ship first.
- With the flags off nothing is generated; existing `source = 'conventions'` documents stay searchable
  until deleted by R16. Rollback is the flag plus an operator purge of the source.
- First enablement on the dogfood tenant against this repository (M2), before any other tenant.

## UX & Design

The primary user is an agent, so the primary "interface" is document shape (R13, R14) and the search
and `suggested_next` behaviour (R22-R24). The admin view (R25, R26) is a small secondary surface.

### Flows & edge cases
- **Agent flow:** search for code, see the `suggested_next` pointer, fetch the profile, read ten lines,
  write code.
- **Admin flow:** open a container's detail, see the profile and its evidence, dismiss a wrong claim,
  or regenerate.
- **Edge cases:** no profile yet (`none`: explain it generates after the first completed sync), policy
  off (`skipped_by_policy`: show the deterministic part and the reason), running (progress is not
  shown; status and start time are), failed (reason class, retry button), container with no supported
  language (frameworks and structure only, import layering marked "not available for these languages").

### States and accessibility
- Loading skeleton, empty, error with retry, success; status shown as text with a badge, never colour
  alone; keyboard-operable dismiss with a confirmation, focus returned to the claim list afterwards;
  `aria-live` for run-state changes; errors shown in a summary linking to the failing item; regenerate
  disabled while a run is in progress; the status view renders within 1 s of load on the dogfood host
  (**[assumption]**), with a skeleton shown after 300 ms.
- Responsive to phone width using the existing shell.

### Consistency with the design system
- Reuse `@knowhow/ui`: `ds-table`, `ds-badge`, `ds-alert`, `ds-skeleton`, `ds-empty-state`, `ds-modal`,
  `ds-toast`, following `ConnectorsScreen.tsx` conventions. No new component. KnowHow DS v3 GUIDE rules
  apply (semantic tokens only).

## Stakeholders & Sign-off / Acceptance Criteria

- **Owner:** Andy Beak. **Sign-off needed:** owner (scope, M-thresholds, catalog); security review of
  the prompt and egress path (R17, R18).
- **Acceptance (feature level):** M1 holds on every published profile; M2 is met on this repository
  with the owner's judgement recorded; R17 is proven by a test that makes the policy lookup fail and
  asserts zero LLM calls; flags default off.

## Decisions

| # | Decision | Status |
|---|---|---|
| D1 | The feature serves agents first, via `knowhow_search`/`knowhow_fetch`, not a new tool | **[decided]** (owner discussion 2026-12-18; no new surface in v1) |
| D2 | v1 includes LLM pattern naming **and** open-ended discovery | **[decided]** (owner, 2026-12-18) |
| D3 | Evidence is deterministic; the LLM interprets it and may not cite anything the verifier cannot resolve | **[assumption]** |
| D4 | New module `conventions/` (architecture rule 6), depending on `indexing/` read and ingest ports and `llm-provider`'s `ChatModel` through its port; no connector dependency | **[assumption]** needs an ADR |
| D5 | Output stored as `documents` rows via `indexing/`'s ingest port (`source = 'conventions'`), not a new table `conventions/` would query for search | **[assumption]** reuses embedding, search, RLS and deletion |
| D6 | `conventions/` owns two small tables only: run state (`convention_run`) and dismissals (`convention_dismissal`); it never reads `documents` directly | **[assumption]** (rule 11) |
| D7 | Seed catalog is a versioned list in the module, extensible by config later | **[assumption]** |
| D8 | Stable fetch by name (`conventions:<container>`) is not in v1; agents find the profile by search and `suggested_next` | **[assumption]**; revisit if R22 fails |
| D9 | No claim-text editing; dismissal only | **[assumption]** |
| D10 | Trigger thresholds in R19 and the 400k token budget (M4) are starting values | **[assumption]** |

## Phases / Units

- **Unit 1: Deterministic evidence (R1-R4).** Covers R1-R4. Depends on `code-analysis/` import edges. Risk: low;
  import-based layering exists only for Tier 1 languages. Acceptance: the evidence for this repo lists
  TypeScript, pnpm, vitest and the `domain`/`app`/`adapters` layering with measured violations (zero
  expected).
- **Unit 2: Publication path (R12-R16, R25 backend).** Covers R12-R16 and the status read model for R25. Depends on Unit 1 and D4-D6. Risk: medium;
  new module and ADR. Acceptance: a deterministic-only profile is published, replaced atomically and
  deleted with its container.
- **Unit 3: LLM naming and discovery with verification (R5-R11, R17, R18).** Covers R5-R11, R17, R18. Depends on Units 1-2 and the
  Phase 4 policy tier of `plan-project-onboarding.md`. Risk: **high**; quality depends on prompting, and
  the open-ended discovery part is the least constrained. Acceptance: M1 on this repository, M2
  measured, R17 test.
- **Unit 4: Triggering, budget, observability (R19-R21, NFRs).** Covers R19-R21 and the NFR counters. Depends on Unit 3. Risk: medium (shared
  LLM queue). Acceptance: no run on an unchanged commit; abort at budget keeps the previous profile.
- **Unit 5: Exposure and admin view (R22-R26).** Covers R22-R26. Depends on Unit 2 (and 4 for regenerate). Risk: low
  for R22-R24, which need a small amendment to `spec-search.md`/`spec-mcp-server.md`; low for the UI.
  Acceptance: R22 passes the Unit 6 retrieval check.
- **Unit 6: Evaluation.** Depends on Unit 3. Defines the fixed 10-task set for M3 and the golden check
  for M2 and R22. Risk: medium (needs the owner's time). Acceptance: results recorded in this spec's
  decision log.

## Testing / Key Scenarios

Levels follow `docs/rules/rule-testing.md`: unit is the majority, one integration per adapter, few E2E.

| Scenario | Unit | Level |
|---|---|---|
| Given a `package.json` with a framework dependency, When evidence is built, Then the framework appears with that file as proof (R1) | 1 | Unit |
| Given packages where `domain` imports `adapters`, When layering is computed, Then a violation with a count and example is reported (R2) | 1 | Unit |
| Given three symbols with the same shape, When grouped, Then one candidate idiom with 3 exemplars appears; with two, none (R3) | 1 | Unit |
| Given any container, When the deterministic stage runs, Then the `ChatModel` fake records zero calls (R4) | 1 | Unit |
| Given an LLM claim citing a file that does not exist, When verified, Then it is dropped and counted (R9) | 3 | Unit |
| Given a `named-pattern` claim outside the catalog, When verified, Then it becomes `discovered-idiom` (R7) | 3 | Unit |
| Given "hexagonal" but measured domain-to-adapter imports, When verified, Then it is `low` with the contradiction stated (R11) | 3 | Unit |
| Given prompt-injection text in an exemplar file, When the run completes, Then no output field carries instructions and the claim set is unchanged or dropped (Security) | 3 | Unit |
| Given the effective policy is "no LLM", When a run starts, Then zero LLM calls occur and the profile says naming was skipped (R17) | 3 | Unit |
| Given the policy lookup throws, When a run starts, Then zero LLM calls occur (R17) | 3 | Unit |
| Given an LLM response that is not valid against the claim schema, When parsed, Then it is retried at most twice and the run is recorded `failed` with the previous profile intact (R6, R15) | 3 | Unit |
| Given the LLM finds nothing beyond the catalog, When it answers "none found", Then no discovered-idiom is invented and the profile publishes (R8) | 3 | Unit |
| Given a container with sensitivity `confidential`, When its profile is published, Then the profile documents carry the same sensitivity and scopes (R12) | 2 | Integration (real Postgres) |
| Given a published profile, When read, Then every claim is labelled `measured`, `named-pattern` or `discovered-idiom` with confidence and evidence (R13) | 2 | Unit |
| Given a container with a stored status of each kind, When the status is read, Then it returns `none`, `running`, `ready`, `failed` or `skipped_by_policy` as stored (R25) | 5 | Unit |
| Given an unchanged commit and a manual regenerate request, When it runs, Then it starts despite R19's thresholds but still stops at R17 and R20 (R21) | 4 | Unit |
| Given the `knowhow_search` tool description, When rendered, Then it tells agents to fetch the conventions profile before writing code (R24) | 5 | Unit |
| Given a file named `.env`, When exemplars are chosen, Then it is never included (R18) | 3 | Unit |
| Given a run exceeds its token budget, When it aborts, Then the previous profile is still published (R15, R20) | 4 | Unit |
| Given an unchanged commit, When the trigger fires, Then no run starts (R19) | 4 | Unit |
| Given a published profile, When regenerated and the run fails mid-way, Then the old profile is intact (R15) | 2 | Integration (real Postgres) |
| Given a deleted container, When deletion completes, Then its profile documents are gone (R16) | 2 | Integration |
| Given a profiled container, When an agent searches for its code, Then `suggested_next` includes the profile fetch (R23) | 5 | Integration |
| Given this repository indexed on a test instance, When a profile is generated with a recorded LLM, Then it is published and found by "conventions of knowhow" (R22) | 6 | E2E |
| Given an admin session, When a claim is dismissed, Then it is not published again on regeneration (R26) | 5 | E2E (API level) |

## Open items for validation

1. Owner to confirm D4-D10, the seed catalog (D7), and the M2-M4 thresholds.
2. Whether the profile should also be generated per component in v1 or only per container.
3. Whether a stable name fetch (D8) is needed once R22 is measured.
4. Which LLM tier is acceptable for discovery (the dogfood host uses a single local 27B model via
   feihoa, shared with enrichment; throughput there limits Unit 4's budget).

## Decision log

- 2026-12-18: Draft created from the owner's idea and conversation. D1 and D2 recorded as decided.
