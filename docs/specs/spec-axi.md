# AXI Agent-Ergonomics Adoption for the MCP Surface — Technical PRD

**Status:** Decided, implemented (2026-08-17) · **Owner:** Andy Beak · **Last updated:** 2026-08-17

All four phases of `docs/plans/plan-axi-mcp-adaptation.md` have landed: `mcp-server/`'s
`response_format` (JSON/TOON), compact-by-default `fact_context` + `full_context` escape hatch,
`has_more`, content-truncation metadata, `suggested_next` hints, and enriched tool descriptions
are built, typechecked, unit-tested, and pass their integration coverage. This mirrors
`spec-connector-health.md`/`spec-oidc-machine-credentials.md`'s "Decided, implemented" status
pattern once their own delivery plans completed. Its "Required amendments to other specs" (below)
are **applied** — see `spec-mcp-server.md`, `spec-fact-context.md`, and `spec-search.md`'s own
2026-08-17 amendment notes.

This PRD defines *requirements only*. Migration/implementation sequencing is deliberately out of
scope here and belongs to a future delivery plan (`docs/plans/plan-*.md`, produced by `/plan-create`
once this PRD is accepted) — "Phases / Units" below names logical build units and their
dependencies/risk for that future plan to sequence, not implementation steps.

**Prior art:** [AXI (`kunchenguid/axi`)](https://github.com/kunchenguid/axi) — an MIT-licensed,
external, open-source framework defining 10 agent-ergonomic CLI design principles (token-efficient
output, minimal schemas, content truncation, pre-computed aggregates, definitive empty states,
structured errors, ambient session context, content-first defaults, contextual disclosure,
consistent help). Not a knowhow module or spec; this PRD selectively adapts the principles that
translate to an MCP transport and are genuinely missing from knowhow's existing, decided contract.

## Problem

knowhow's stated product bet (`docs/documentation_index.md`) is a knowledge base "expose[d] to LLM
agents over MCP" — `mcp-server/`'s three tools (`spec-mcp-server.md`) are not one surface among
several, they are the entire agent-facing product. Every token and round-trip an agent spends
against that surface is spent against the product's core value proposition, not a peripheral
concern.

Reviewing that surface against AXI's principles (full mapping done in prior conversation, not
reproduced here) found that some principles are already satisfied by convergent design —
`spec-mcp-server.md`'s structured `error_code`/`isError` model already matches AXI's structured-error
principle, `results: []` is already a definitive empty state, and `knowhow_related` absorbing the
earlier draft's `knowhow_graph_traverse` already reflects "one tool per caller intent." Six real
gaps remain, all traceable to the same underlying failure mode: **the calling agent is given more
data than it needs by default, and not enough metadata to know when it's getting less than it
needs** —

1. Every result's `fact_context` carries all ~11 fields regardless of whether the agent needs them
   for its immediate decision (AXI principle 2: minimal default schemas).
2. `content` is returned at full length with no signal that it's a preview versus the whole thing,
   forcing an agent to guess whether calling `knowhow_fetch` would return more (principle 3).
3. Nothing tells an agent whether more results exist beyond the current page without spending a
   `next_cursor` round trip to find out (principle 4).
4. Nothing nudges an agent toward `knowhow_fetch`/`knowhow_related` as natural next steps from a
   search hit — it has to already know the ref scheme and tool surface to use them well (principle
   9).
5. Nothing in the tool descriptions an MCP client surfaces to an agent shows concrete example calls
   — an agent's first encounter with the ref-prefix scheme is often a failed call (principle 10).
6. The only wire encoding is JSON; MCP tool results are opaque text content blocks, so a more
   token-dense encoding is available and unused (principle 1).

**End user:** the calling agent, and transitively whoever/whatever it serves. Every requirement
below traces to: does this let the agent complete its task in fewer tokens, fewer round trips, or
with less risk of a wasted call — not to internal convenience for knowhow's own maintainers.

## Goals

- **G1 — Reduce response-payload token cost.** Serialized responses from `knowhow_search` carry no
  more data than a calling agent needs by default, with an explicit, cheap way to ask for more.
  - *Success metric (validated 2026-08-17, Phase 3 of `docs/plans/plan-axi-mcp-adaptation.md`,
    `tools/golden-set-mcp-payload-eval.ts` — the golden-set benchmark harness this repo already
    uses to gate a default flip, e.g. `plan-cross-encoder-reranking.md`'s golden-set precision@10/
    MRR run):* **≥30% reduction** in average serialized-response token count for `knowhow_search`
    calls using `response_format: "toon"` and default (compact) fact-context, measured against
    today's JSON + full-context baseline over a fixed, representative, hand-constructed query set
    (mixed truncated/untruncated/related-entities/more-results-beyond-limit shapes) using
    `@knowhow/embedding`'s real `XenovaTokenCounter` — **met, at ~49.8% aggregate token
    reduction** (3,672 baseline tokens → 1,844 candidate tokens across the benchmark set). The
    original ≥30% target was carried over from AXI's own published reference-implementation
    numbers (~40% savings from TOON over JSON, 15–25% overall cost savings) as a starting bar, not
    a knowhow-specific measurement, since no historical knowhow MCP traffic/token baseline existed
    to calibrate against at drafting time; this run replaces that assumption with a real
    measurement clearing the target by a wide margin. It remains a hand-constructed-fixture
    benchmark rather than live production traffic — the Observability NFR's `response_format`/
    `full_context` usage counters are the follow-up signal for validating this against real
    traffic once the feature is live, per Rollout & Release Safety below.
- **G2 — Eliminate ambiguity that forces a defensive round trip.** An agent should never need a
  dedicated call just to learn "was that truncated" or "is there more."
  - *Success metric (decided — testable without production traffic, unlike G1):* every
    `knowhow_search`/`knowhow_related` result carries `content_truncated`, `content_full_length`,
    and `has_more` unconditionally (never omitted, never only-present-when-true), verified by unit
    tests.
- **G3 — Zero regression for existing callers.** No caller observes any behavior change unless it
  opts in.
  - *Success metric (decided, directly derived from `spec-mcp-server.md`'s existing "Versioning &
    compatibility" rule):* every field this PRD adds is additive; the one non-additive change (a
    compact-by-default `fact_context`, Requirement 2) ships behind a kill switch defaulted off
    until validated, per Rollout & Release Safety below.

## Non-goals

- **Ambient session integration (AXI principle 7).** A CLI/session-registration concept with no MCP
  equivalent — there is no "install into a coding agent's session" mechanism to target. Out of
  scope structurally, not merely deprioritized.
- **Content-first / no-args default view (AXI principle 8).** MCP tools are always explicitly
  invoked with arguments; there is no "run with no args" moment. The closest analog —
  `knowhow://stats`/`knowhow://documents` resources — is already spec'd and phase-gated by
  `spec-mcp-server.md`; this PRD does not reopen that phasing.
- **Idempotent-mutation / no-interactive-prompt requirements (half of AXI principle 6).**
  `mcp-server/` has no mutation tools by design (`spec-mcp-server.md` Non-goals: "No ingestion
  tool"), and MCP tool calls cannot prompt interactively. Both already hold trivially.
- **Re-litigating the existing structured-error model, definitive-empty-state guarantee, or
  one-tool-per-caller-intent design** (the rest of principle 6, principle 5, and part of principle
  2). Already satisfied — see Problem above. No new requirement.
- **An exact `total_estimate` match count on `knowhow_search`** (part of AXI principle 4, narrowed
  during drafting). `IndexQuery.searchCandidates` (`spec-search.md`) is a vector-similarity
  overfetch-then-limit query with no cheap `COUNT(*)` available; computing an exact total would
  mean a second, expensive query against the same candidate set — exactly what AXI principle 4's
  own rationale rules out ("compute only what backends provide cheaply, avoid expensive
  derivations"). This PRD substitutes a `has_more` boolean, free from the existing overfetch
  margin (Requirement 4).
- **Any change to `knowhow_fetch`/`knowhow_related`'s ranking, business logic, or `search/app`
  internals.** Every requirement below is additive at the `mcp-server/` adapter boundary
  (thin-adapter rule, `docs/rules/architecture.md`), never a ranking/business-logic change.
- **Migration/implementation sequencing.** A separate delivery plan handles this; see the note at
  the top of this document.
- **A separate `knowhow-axi` CLI (literal AXI adoption).** AXI's own model is an agent invoking a
  CLI binary via shell/bash — a different interaction mechanism than MCP, not a schema for it. This
  PRD only adapts AXI's transport-agnostic output-ergonomics principles onto the existing MCP
  contract; it does not propose a second, parallel agent-facing surface (a new module, its own
  HTTP port, a distributable client binary) alongside `mcp-server/`. That would be a materially
  larger, separate decision — tracked in the former roadmap (removed 2026-10-17), not scoped here.

## Scope, in priority order

| Priority | Item |
|---|---|
| Must | Compact default `fact_context` + `full_context` expansion escape hatch (Req. 2) |
| Must | Content-truncation metadata (Req. 3) |
| Must | `has_more` pagination signal (Req. 4) |
| Must | TOON response encoding (Req. 1) |
| Should | Contextual next-step suggestions (Req. 5) |
| Could | Richer tool-description examples (Req. 6) |

Cut under time pressure, in this order (least end-user-impact first, and never below the four
Musts, which are the point of this PRD): richer tool-description examples first, then contextual
next-step suggestions (a discoverability nicety, not a token/round-trip fix the Goals depend on).

## Requirements

Each item is additive to `spec-mcp-server.md`'s existing fixed contract unless stated otherwise.
Field names follow this repo's existing `snake_case` wire convention.

### 1. Token-efficient response encoding (AXI Principle 1)

- **R1.1** `knowhow_search`, `knowhow_fetch`, and `knowhow_related` each accept an additive,
  optional `response_format` input field: `"json"` (default) | `"toon"`. Omitting it is
  byte-for-byte identical to today's response.
- **R1.2** When `response_format: "toon"` is supplied, the tool's MCP text content block is
  serialized using TOON instead of JSON, encoding exactly the same logical fields
  `spec-mcp-server.md` already fixes — no field added, removed, or renamed by format choice alone.
- **R1.3** An unrecognized `response_format` value returns `INVALID_ARGUMENT`, never a silent
  fallback to JSON (AXI principle 6's "fail loud on unrecognized input," applied here).
- **R1.4** TOON encoding round-trips losslessly for every field type `spec-mcp-server.md` defines
  (arrays, nested objects, nullable fields, ISO date-time strings) — proven before this ships, not
  assumed.

### 2. Compact default fact-context + explicit expansion (AXI Principle 2)

- **R2.1** On `knowhow_search` and `knowhow_related` results, the default `fact_context` shape
  narrows to 4 fields — `trust_tier`, `sensitivity`, `epistemic_status`, `scopes` — the subset an
  agent needs to decide whether to trust/use a result inline, instead of today's ~11.
- **R2.2** `knowhow_fetch`'s detail views (`DocumentDetail`/`ChunkDetail`/`PropositionDetail`)
  continue to return the full `fact_context` unconditionally — the existing search/fetch
  preview/detail split is preserved, not invented new.
- **R2.3** `knowhow_search` and `knowhow_related` gain an additive, optional `full_context: boolean`
  input field (default `false`); when `true`, every result's `fact_context` is the full shape
  instead of the compact default — an explicit, agent-requested expansion (AXI principle 2's
  `--fields`-equivalent escape hatch), never a silent default change.
- **R2.4** This requirement amends `spec-fact-context.md`'s "context fields always returned with
  results" retrieval requirement: full context remains always *reachable* with a result (by default
  via `knowhow_fetch`, on request via `full_context` elsewhere) — a widening of the existing
  guarantee's mechanism, not a removal of it, but the letter of the current rule needs updating
  since compact-by-default is a real behavior change.

### 3. Content-truncation metadata (AXI Principle 3)

- **R3.1** `knowhow_search` and `knowhow_related` result content fields gain two additive fields,
  always present regardless of whether truncation occurred: `content_truncated: boolean` and
  `content_full_length: integer` (character count of the untruncated source).
- **R3.2** Preview length is bounded by a new configurable limit (proposed default: 500 characters —
  see Open items) below which content is never truncated.
- **R3.3** A truncated result's existing `ref` field, combined with `knowhow_fetch`, is the
  documented full-content retrieval path — no new "get full content" tool. Stated explicitly in the
  tool description text (Requirement 6).
- **R3.4** Truncation never splits inside a multi-byte UTF-8 character or a surrogate pair.

### 4. Pagination "more results" signal (AXI Principle 4, narrowed — see Non-goals)

- **R4.1** `knowhow_search`'s output gains an additive `has_more: boolean` field, derived from
  whether the overfetched candidate set (`spec-search.md`'s `IndexQuery.searchCandidates`) exceeds
  the requested `limit` — no new query against `indexing/`.
- **R4.2** `next_cursor` remains the sole pagination-continuation mechanism; `has_more` is an
  additive signal only, not a new pagination path.
- **R4.3** No exact total match count is introduced (see Non-goals) — `has_more` is boolean-only.

### 5. Contextual next-step suggestions (AXI Principle 9)

- **R5.1** Each `knowhow_search` result gains an additive, optional `suggested_next` array of
  structured (not free-text) hints — `{ action: "fetch" | "related", ref, reason }` — consistent
  with the existing structured-error philosophy rather than prose.
- **R5.2** A `suggested_next` entry with `action: "fetch"` is present whenever
  `content_truncated: true` on that result (ties to R3.3's escape hatch).
- **R5.3** A `suggested_next` entry with `action: "related"` is present whenever a result carries at
  least one `related_entities` entry.
- **R5.5** *(amended 2026-12-18, `plan-codebase-conventions.md` Phase 5)* When `CONVENTIONS_ENABLED` is on, a code result in a
  profiled container also carries a `fetch` hint whose `ref` is the profile document (`doc:<uuid>`), only for a caller who can
  retrieve that profile; see `spec-mcp-server.md`'s "Conventions profile pointer". **`knowhow-axi` is deliberately not
  changed in v1:** it computes its hints client-side from the response and keeps working unchanged (it relays the server's
  `suggested_next`; it does not add a profile hint of its own and its help text does not mention the instruction). Mirroring
  the instruction in its help text is a follow-up if CLI users need it.
- **R5.4** Suggestions are omitted entirely (not an empty array) on `knowhow_fetch`'s single-object
  detail views, which are already self-contained — AXI's "omit on self-contained outputs" guidance.

### 6. Richer tool-description examples (AXI Principle 10)

- **R6.1** Each of the three tools' JSON-schema `description` field includes at least 2 concrete
  example invocations and the ref-prefix disambiguation rule (`doc:`/`chunk:`/`prop:`/`entity:`)
  inline, in the text an MCP client surfaces to the calling agent — no separate help call required.
- **R6.2** `knowhow_search`'s description documents the `response_format`, `full_context`,
  `has_more`, `content_truncated`/`content_full_length`, and `suggested_next` fields this PRD
  introduces, so an agent encountering them for the first time doesn't need a failed call to learn
  their meaning.

## Non-Functional Requirements

**Performance:** TOON encoding must not add materially to response latency — target p95
serialization overhead <10ms per response at the existing default result cap (`limit` max 50).
*(Assumption pending validation: TOON encoding is a pure in-memory transform over an already-fetched
result set and should be sub-millisecond typically, but this hasn't been measured against a real
implementation.)*

**Security:** `full_context: true` never bypasses the existing sensitivity/tenant hard filters — it
only changes which already-computed context *fields* are echoed back for results the caller could
already see; it must never surface a field the caller couldn't otherwise retrieve. Every field this
PRD adds is read-path-only and additive — no new write path, no new credential surface, no
interaction with the `identity/` request-edge gate `spec-mcp-server.md` already fixes
before any of this logic runs.

**Reliability:** `response_format: "toon"` degrades to an explicit `INVALID_ARGUMENT`/structured
error (never a partial or corrupt payload) if encoding fails for any reason. The
`response_format`-omitted / JSON path must be provably byte-identical to pre-this-PRD output,
regression-tested against `spec-mcp-server.md`'s existing fixtures.

**Observability:** add OTel usage counters — following this repo's existing naming convention (cf.
`identity_oauth_resolution_failures_total`) — for `response_format` value distribution and
`full_context` usage rate. Needed to validate G1's token-reduction metric against real traffic once
these ship behind a flag, not just golden-set numbers.

**Privacy / compliance:** no new category of user/personal data is introduced; every field added is
derived from data already returned in full today (fact-context fields, content length, pagination
state). No new legal review is triggered beyond what `spec-mcp-server.md`'s existing sensitivity/
tenant handling already covers.

**Rollout & release safety:** following this repo's established per-feature kill-switch convention
(`SEARCH_RERANK_ENABLED`, `WIKI_ANSWER_SYNTHESIS_ENABLED`, `IDENTITY_OAUTH_ENABLED`):
- Requirements 1, 3, 4, 5, and 6 are purely additive — new optional input fields default to
  today's behavior, and new output fields are new keys existing callers simply don't read. No
  caller is exposed to a behavior change until it explicitly opts in (`response_format`,
  `full_context`), so these need no kill switch beyond ordinary code review.
- Requirement 2 (compact `fact_context` default) is the one genuine backward-compatibility risk in
  this PRD's scope — it changes default output shape for every existing caller once enabled. It
  ships behind a new flag, proposed `MCP_COMPACT_FACT_CONTEXT_ENABLED`, default **off** until
  validated against the golden-set benchmark and real traffic, matching how `SEARCH_RERANK_ENABLED`
  only flipped to default-on after a real validation run.

## UX & Design

**N/A** — there is no human-facing UI surface in this PRD's scope. Every requirement changes an
agent-facing MCP wire contract only; no `packages/ui`/`packages/admin` surface is touched.

## Stakeholders & Sign-off

- **Owner (PRD/product):** Andy Beak
- **Engineering sign-off:** owner of `mcp-server/` (every requirement's primary surface) and
  `search/app`/`indexing/` where Requirements 2 and 4 touch documented port/spec behavior —
  reviewed against `docs/rules/architecture.md` before implementation, same pattern
  `spec-connector-health.md` set.
- **Design sign-off:** not applicable — no design surface, and no dedicated design function exists
  on this project (same as every other spec in this repo).
- **QA sign-off:** no dedicated QA role exists on this project; `docs/rules/rule-testing.md`'s
  pyramid plus this PRD's Testing / Key Scenarios section is the checkable substitute, gated by CI.
- **Legal sign-off:** not applicable — see Privacy / compliance above.
- **Acceptance criterion, feature-level:** an agent calling `knowhow_search` with
  `response_format: "toon"` and default `full_context` sees a payload with compact fact-context and
  always-present `content_truncated`/`content_full_length`/`has_more`/`suggested_next` fields, whose
  TOON encoding round-trips to the same logical data as the equivalent JSON call, using ≥30% fewer
  tokens than today's JSON/full-context baseline on the golden-set benchmark — the end-to-end proof
  this PRD's scope was built toward.

## Phases / Units

Logical build units for a future delivery plan to sequence — dependency and risk only, not
implementation steps (see note at top of document).

1. **Truncation + has-more + next-step metadata** (Requirements 3, 4, 5) — no dependency on each
   other; grouped because all three are purely additive, read-only annotations over data
   `search/app` already returns. **Risk: low.**
   - **Unit acceptance criterion:** a real `knowhow_search` call against a mixed result set (some
     truncated, some not; some with related entities, some without; some pages with more results
     beyond `limit`, some without) returns `content_truncated`, `content_full_length`, `has_more`,
     and `suggested_next` correctly derived and always present (never omitted) on every result,
     with `response_format` omitted producing byte-identical output to pre-this-PRD behavior.
2. **Tool-description enrichment** (Requirement 6) — no dependency; purely textual, can ship
   independently at any point, including before or after the others. **Risk: low.**
   - **Unit acceptance criterion:** each of the three tools' JSON-schema `description` field
     contains ≥2 example invocations and the ref-prefix disambiguation rule, and (once Unit 1 has
     shipped) documents the new `has_more`/`content_truncated`/`suggested_next` fields — verified
     by a schema-content assertion, no behavior change to any tool call.
3. **Compact fact-context default + `full_context` escape hatch** (Requirement 2) — no structural
   dependency on the others, but is the one unit needing a `spec-fact-context.md` amendment and a
   kill switch. **Risk: medium** — changes default response shape for every existing caller once
   its flag flips on.
   - **Unit acceptance criterion:** with `MCP_COMPACT_FACT_CONTEXT_ENABLED` off, every existing
     `spec-mcp-server.md` fixture passes unmodified (zero behavior change); with it on, a
     `knowhow_search`/`knowhow_related` result's default `fact_context` contains exactly
     `{trust_tier, sensitivity, epistemic_status, scopes}`, `full_context: true` restores the full
     shape, and `knowhow_fetch` is unaffected by the flag in either state.
4. **TOON response encoding** (Requirement 1) — no hard technical dependency on the others, but
   validating G1's token-reduction number is cleanest once Units 1 and 3 have already settled the
   payload shape (compact context and truncation metadata are themselves part of the token savings,
   so isolating TOON's own contribution wants a stable baseline). **Risk: medium** — introduces a
   new serialization dependency and needs R1.4's round-trip guarantee proven before any default-on
   consideration; unlike JSON, TOON is a comparatively new, less-audited format in this ecosystem.
   - **Unit acceptance criterion:** `response_format: "toon"` on all three tools produces valid,
     parseable TOON that round-trips to a structurally-equal object as the JSON-mode response for
     an identical call (R1.4); an invalid `response_format` value returns `INVALID_ARGUMENT`; the
     golden-set benchmark run shows the token-reduction figure needed to justify proposing any
     future TOON-related default-on flag (gates G1, not a ship-blocker for the opt-in field itself).

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`'s pyramid — unit-heavy, few integration, no additional E2E beyond
the one benchmark validation flagged below. Each scenario is tagged with the Unit (Phases / Units)
it gates.

**Unit (majority):**
- *(Unit 1)* Given a result whose content exceeds the preview threshold, when `knowhow_search`
  returns it, then `content_truncated: true` and `content_full_length` equals the untruncated
  character count.
- *(Unit 1)* Given a result under the threshold, when returned, then `content_truncated: false` and
  `content_full_length` is still present, never omitted.
- *(Unit 1)* Given more overfetched candidates than the requested `limit`, when page 1 is returned,
  then `has_more: true`; given exactly `limit`-or-fewer candidates total, then `has_more: false`.
- *(Unit 1)* Given a result with `related_entities`, when returned, then `suggested_next` includes
  an `action: "related"` hint referencing that entity; given `content_truncated: true`, then
  `suggested_next` includes an `action: "fetch"` hint.
- *(Unit 2)* Given the three tools' JSON schemas, when inspected, then each `description` contains
  ≥2 example invocations and the ref-prefix rule text.
- *(Unit 3)* Given `MCP_COMPACT_FACT_CONTEXT_ENABLED: true` and no `full_context` argument, when a
  result is returned, then `fact_context` contains exactly `{trust_tier, sensitivity,
  epistemic_status, scopes}`; given `full_context: true`, then the full shape is returned instead.
- *(Unit 3)* Given the flag **off**, when a result is returned, then output is byte-identical to
  pre-this-PRD behavior (regression against `spec-mcp-server.md`'s existing fixtures).
- *(Unit 3)* Given `knowhow_fetch`, when called under any flag/argument state, then `fact_context`
  is always the full shape, unaffected.
- *(Unit 4)* Given `response_format: "toon"`, when results are returned, then the content block is
  valid, parseable TOON encoding the same field set as the JSON shape for an identical query, and
  round-tripping it back to a plain object is structurally equal to the JSON-mode response (R1.4).
- *(Unit 4)* Given `response_format: "xml"` (invalid), when called, then `INVALID_ARGUMENT` is
  returned, no partial response.
- *(Unit 4)* Given `response_format` omitted, when called, then the response is byte-identical to
  pre-this-PRD JSON output (regression).

**Integration (few):**
- *(Unit 1)* One transport-level test: a real Postgres-backed `knowhow_search` call returning a mix
  of truncated/non-truncated/related/non-related results, asserting all of Requirements 3–5's fields
  are present and correctly derived end-to-end — proving the `mcp-server`/`search/app` wiring, not
  re-testing the unit-level derivation logic already covered above.

**Benchmark validation (not a pyramid level — mirrors the precedent `plan-cross-encoder-
reranking.md` set for validating a numeric target before a default flips):**
- *(Unit 4, gates G1)* A real end-to-end run of the golden-set benchmark harness comparing total
  response tokens for `response_format: "toon"` + compact `fact_context` against today's JSON/
  full-context baseline, over the same fixed query set. Required before
  `MCP_COMPACT_FACT_CONTEXT_ENABLED` (or any future TOON-default flag) is proposed to default on.

## Required amendments to other specs

- **`docs/specs/spec-mcp-server.md`:** document `response_format`, `full_context`, `has_more`,
  `content_truncated`/`content_full_length`, and `suggested_next` as new additive fields on the
  Tools' input/output shapes in "Shared shapes" and each tool's own section; document TOON as an
  alternate wire encoding alongside JSON; update the "Tools" section's description-text
  requirements per Requirement 6.
- **`docs/specs/spec-fact-context.md`:** amend "Retrieval requirements"'s "context fields always
  returned with results" rule per R2.4 — full context remains always reachable, not always returned
  by default.
- **`docs/specs/spec-search.md`:** document `has_more` on the `Search` use-case contract and
  "Pagination" section, sourced from the existing overfetch margin in
  `IndexQuery.searchCandidates` — confirm during planning whether that margin is already retained
  internally by `search/app` today (see Open items).

## Open items for validation

- **G1's ≥30% token-reduction target** is carried over from AXI's own published numbers, not
  measured against knowhow's real traffic or corpus. The golden-set benchmark run (last scenario
  above) is what actually validates or revises it before any related kill switch defaults on.
- **R3.2's 500-character preview threshold** is an engineering starting estimate, not validated
  against real chunk/proposition content-length distributions in a live knowhow corpus. Likely
  worth making a configurable value (matching this repo's `SEARCH_RERANK_TOP_N`-style tunable
  convention) rather than a hardcoded constant — confirm during planning.
- **R2.1's exact compact-field set** (`trust_tier`, `sensitivity`, `epistemic_status`, `scopes`) is
  a judgment call made during this PRD's drafting, not confirmed against real agent usage patterns.
  Worth revisiting once the Observability NFR's counters exist — if agents frequently request
  `full_context` just to reach one specific field, that field likely belongs in the compact default
  instead.
- **Whether `search/app` already internally tracks "overfetched count exceeded `limit`"** (needed
  for R4.1's `has_more` to be truly free) was verified only against `IndexQuery`'s port *contract*
  in `spec-search.md`, not against the running implementation. If it isn't currently retained, this
  becomes a small, still-cheap addition — a boolean comparison already implied by the existing
  overfetch/limit logic — not a new query.
- **TOON's TypeScript library maturity and security posture** (parser correctness, DoS-safety on
  malformed input, maintenance status) has not been vetted. This PRD assumes suitability on the
  strength of AXI's own adoption of it; the delivery plan should do real due diligence before wiring
  an external dependency into `mcp-server/`'s response path.

## Amended 2026-12-25 (`plan-rag-gaps-2026-12.md`, Phase 0): renderer rows

The knowhow-axi renderer **drops unknown keys** (`knowhow-axi/src/app/search-command.ts`), so each new wire field needs a
renderer change in the same phase that adds it, plus a key-pin test. The search row gains `scope_match` (per hit, only
when sent), `injection_suspected` (per hit, only when true) and the output gains `in_scope_count` and `evidence` (only
when present). Absent fields stay absent (byte-identical for existing callers). TOON is generic and needs no change.
Old CLI versions silently drop every new field, so the caller guidance works through the CLI only after the knowhow-axi
release; the order of change is server, then the knowhow-axi release, then the skill text. A `--project` flag is out of
scope here. See `spec-mcp-server.md`, amendment 2026-12-25.

## Decision log

- **2026-08-17:** Initial draft. Interview established: success framed as a token/round-trip
  efficiency target (not purely qualitative principle coverage); in-scope AXI improvements are all
  six identified gap areas (TOON, compact fact-context, truncation metadata, a
  "more-results" signal, next-step suggestions, tool-description examples); TOON pinned explicitly
  as the compact-format mechanism rather than left open to the delivery plan. During drafting,
  principle 4's "pre-computed aggregate counts" was narrowed from an exact total match count to a
  boolean `has_more` signal, since `indexing/`'s `IndexQuery.searchCandidates` has no cheap
  `COUNT(*)` available and an exact count would itself violate AXI principle 4's own "cheap-only"
  rationale (see Non-goals).

## `knowhow_reflect` (`plan-memory-reflect.md` Phase 3, built 2026-12-29)

`knowhow_reflect` follows the same tool-description requirement (example invocation, ref-prefix guidance) and takes `response_format` (json|toon);
`has_more` and the cursor do not apply (no pagination).
