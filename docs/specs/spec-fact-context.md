# Fact Context — Decisions Spec

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `docs/roadmap.md` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

**Status: resolved and folded in.** The open questions from the exploration draft are decided
below, and the schema/extraction amendments have been applied to `spec-indexing.md` (the
"Required amendments" section at the end is retained as the checklist of what changed). This
document remains the normative reference for the fact-context model's *semantics* —
`spec-indexing.md` owns the implementation; change both together. Sections marked
**Deferred** are consciously postponed with a named follow-up owner, not unresolved.

**Amended 2026-08-09** (Decisions D1/D2, `docs/plans/plan-context-intelligence.md`): axis 2 is
revised — annual recurring windows (D1) are no longer deferred, closing this document's own
axis-2 deferral and decision-log #3. A new axis 11, `components` (D2), is added for
intra-project topical applicability. "Retrieval requirements" gains the query-context field and
internal widening rule D1/D3 require. See those sections, the "Required amendments to
`spec-indexing.md`" checklist, and the updated decision log for the detail; `spec-search.md`
and `spec-mcp-server.md` carry the corresponding ranking/wire amendments.

**Amended 2026-08-17** (`docs/plans/plan-axi-mcp-adaptation.md`, implementing `spec-axi.md` R2.4):
"Retrieval requirements"'s "context fields always returned with results" rule (decision-log #11)
is narrowed to "always *reachable* with a result" — `mcp-server/`'s `knowhow_search`/
`knowhow_related` may now render a compact 4-field `fact_context` by default
(`MCP_COMPACT_FACT_CONTEXT_ENABLED`, kill-switched off until validated), with the full shape one
`full_context: true` argument or one `knowhow_fetch` call away. This is a widening of the
guarantee's *mechanism* (full context is never unreachable, never gated behind anything but an
explicit request), not a removal of the underlying rule that every fact's context must be
retrievable alongside it — see "No-scope default" below and `spec-mcp-server.md`'s matching
`full_context`/`response_format` amendment for the wire-level detail this document does not own.

**Amended 2026-12-23** (`spec-agent-notes.md`, `docs/plans/plan-agent-notes.md` Phase 0): axis 1
gains a fourth scope tag kind, `note:<slug>`, written only by the new `agent-notes` source (below).
No schema change: `scopes` is already `TEXT[]`. Phase 0 still confirms the scope storage and every
scope validator accept the new kind; if one rejects unknown kinds, widening it is a Phase 1 deliverable.

**Guiding principle for every decision here:** context is a first-class retrieval signal, not
descriptive metadata. Every field in the model must be usable at query time as either a hard
filter (sensitivity, temporal validity) or a ranking signal (scope match, trust, epistemic
weight, staleness). Anything that can't be filtered or ranked on doesn't get a column — it
goes to JSONB or gets cut.

## Problem

`spec-indexing.md` treats an extracted fact — a proposition (Layer 2), an entity relationship
(Layer 4), even a chunk itself — as a flat, context-free unit of truth: extract it, embed it,
retrieve it. Nothing in that model captures that the same-shaped fact can be:

- true only for one project, not the whole org
- true only for a window of time, not forever
- a settled decision, or just someone's proposed opinion
- authoritative, or an offhand aside
- true, but superseded by a later decision
- fine to show anyone, or sensitive

Retrieval without this context doesn't fail loudly — it fails by *overclaiming*: serving a
December promotions decision as a standing policy in July, or a Slack aside with the same
confidence as an approved architecture doc. That's a worse failure mode than not finding the
fact at all, because it looks like a correct answer.

Context is mostly only inferable at the moment of ingestion — which Confluence space a page
lives in, what date a Slack decision was posted, whether the surrounding thread shows a
proposal being accepted or shot down. Recovering it after the fact, from chunk text alone, is
far lossier. That is why the Layer 2/4 extraction prompts must emit context fields from their
first shipped version, never as a retrofit — and why this spec resolves before those layers
ship.

## The axes — decisions

### 1. Organizational scope — DECIDED: multi-valued tag set, config-sourced defaults

A fact's scope is a **multi-valued set** of tags, not a single hierarchy position:
`scopes TEXT[]`, values `global`, `group:<key>`, `project:<key>`. Default `{global}`.

- **Multi-valued** because a fact can genuinely apply to two projects and not a third (e.g.
  shared pricing behavior in `go` and `justpark` that doesn't apply to a mobile app).
  Single-valued scope forces either duplicating the fact or minting a premature "group" for
  every co-occurrence. Postgres `TEXT[]` + GIN index makes `scopes && $asker_scopes` a cheap
  retrieval-time filter, which is the whole point.
- **Project groups are a maintained registry**, not inferred from shared sources. Inference
  conflates "stored together" (a monorepo) with "applies together" (a real shared behavior).
  The registry lives in connector configuration: each configured source container (Confluence
  space, Slack channel, repo) declares the default `scopes` its documents inherit.
- **Precedence rule:** a fact inherits its document's configured default scopes unless the
  extraction prompt detects an explicit in-text scope statement ("this only applies to the
  mobile app"), in which case the extracted scope **replaces** the inherited default entirely
  (no merging — merging would reintroduce the overclaiming this spec exists to prevent).
  Provenance is recorded in `scope_source` (`inherited` | `explicit`) so extraction quality
  is auditable.
- **`note:<slug>` scope kind, a module-computed per-event override (amended 2026-12-23,
  `spec-agent-notes.md` D3).** Container scopes are the default, but the `agent-notes` source may
  supply a per-event scope override, because one container holds every repo's notes. The value is a
  **single-entry** array `["note:<slug>"]` (`note:_` when the note has no repo), computed by the
  `agent-notes/` module from its validated `repo` field and checked by one anchored allow-list
  predicate at ingest and again at delivery (`spec-connectors.md`/`spec-webhook-connector.md`
  amendments; storage and validators checked 2026-12-23: `scopes TEXT[]` has no CHECK in `packages/indexing/src/adapters/postgres/migrations/0004_create_fact_context.sql:19` and `packages/indexing/src/domain/fact-context.ts:18` plus `proposition-context.ts:102-106` do not reject unknown kinds, so no widening is needed; wire `query_context.scopes` is `z.array(z.string())` at `packages/mcp-server/src/adapters/http/tool-registrations.ts:55`). It **never carries `global` or `project:`**, and no payload from any other source may set
  scopes. Why a new kind: `W_scope` knew only `project:`, `group:` and `global`, so a member-controlled
  `project:` or `global` tag could tie with or outrank genuine project documents on the channel that is
  also the prompt-injection route; a `note:` scope cannot. Ranking for the kind is in `spec-search.md`
  ("Ranking model", `noteSameRepo`/`noteOther`). Note chunks carry **only chunk-fallback context**
  (`{}` for components, no windows, no `region`/`environment`): notes run with every LLM path off, so no
  fact-level extraction happens for them.

### 2. Temporal validity + supersession — DECIDED: window pairs, plus annual recurrence (revised 2026-08-09, D1); supersession as a many-to-many edge

- **Bounded windows, plus optional annual recurrence — DECISION D1 (2026-08-09,
  `docs/plans/plan-context-intelligence.md`), revising this axis's original deferral:**
  nullable `effective_from` / `effective_until`, plus a nullable `recurrence` column (v1 enum:
  `'annual'` only — Assumption A1: monthly/weekly recurrence has no named use case yet, and the
  column is a CHECK-constrained `TEXT` so widening later is a one-line migration, not a
  redesign). When `recurrence` is null, the window behaves exactly as this axis originally
  decided: a bounded, non-repeating validity window. When `recurrence = 'annual'`,
  `effective_from`/`effective_until` stop meaning "the one period this fact is ever valid" and
  become the *anchor window* instead: both bounds become required (a recurring fact with only
  one bound has no month-day cycle to repeat), `effective_until` must be strictly after
  `effective_from`, and the span must be strictly under one year — all three enforced by table
  `CHECK`s (`spec-indexing.md`'s Data model), because a ≥1-year "annual" window is degenerate
  always-in-window and must be rejected at write time, not trusted to ranking/retrieval to
  catch. At query time the temporal hard filter (below, "Retrieval requirements") treats a
  recurring fact as in-window whenever `as_of` falls inside the anchor's month-day span in *any*
  year (year-boundary spans like Dec 20 → Jan 5 admitted, with wrap-around); an out-of-season
  recurring fact is excluded exactly like an expired one, and reachable the same way — via
  `include_expired`.
  **Original reasoning this decision revises (kept for record):** recurrence ("every December")
  was judged hard to extract reliably and hard to query against, with the retrieval failure it
  prevents judged rare relative to the two it doesn't (stale windows, superseded decisions). The
  deferral itself said to preserve the extraction hint "if this decision is revisited" — it now
  is; see D1's rationale in `docs/plans/plan-context-intelligence.md` §2 for why "Christmas in
  July" (an undated or wrongly-fresh seasonal fact surfacing out of season) turned out common
  enough to warrant a first-class column rather than a JSONB hint alone.
- **`extra.recurrence_hint` fallback — now a required extraction behavior, not (yet) shipped
  code:** when extraction detects recurring phrasing ("every December", "each holiday season")
  but cannot extract a usable anchor window (both bounds are required per the rule above), the
  Layer 2/4 parsing path MUST record a hint in `extra` (`{"recurrence_hint": "every December"}`)
  so the signal isn't lost while a human fills in the anchor manually or extraction quality
  improves. Corrected from this document's original text, which asserted this hint-recording as
  already happening — as of 2026-08-09 no code in `enrichment/` or `indexing/` writes it; the
  string existed only in a SQL comment and this document's prose (verified against the
  filesystem). This is new required behavior for the implementer of D1 (`spec-indexing.md`'s
  Enricher port section), not a preserved one. No query path depends on this hint either before
  or after — it is an extraction-quality signal only.
- **`asserted_at` is required** on every fact-context row: the timestamp the source stated the
  fact (document/message timestamp, not ingestion time). This is what query-time staleness
  decay (axis 10) ranks against — a fact with no explicit window is not "fresh forever."
- **Supersession is an explicit many-to-many edge**, in its own `fact_supersessions` table —
  a fact can supersede several prior facts (one new policy replacing three old ones) and be
  superseded by several. Inferring supersession from "same subject, later, contradicts" is
  exactly the peer-conflict capability (axis 5) — explicit edges don't wait for it.
- **Partial supersession is not a flag.** If a new fact supersedes an old one for only one
  project, that is represented by *scope*, not by a partial-supersession state: the old fact's
  context row remains current with its scopes; the new fact carries its narrower scopes; both
  are retrievable, each within its own scope. Reconciliation (follow-up spec) may later split
  scopes explicitly; the schema here stays whole-fact.
- **Population is phased:** at extraction time, only in-text explicit supersession is emitted
  ("this replaces the December 2025 policy" — resolved to a target fact by a lookup step).
  Automated same-subject detection ships with the reconciliation job (axis 5's follow-up
  spec). The table exists from day one so both writers share one shape.
- **Epistemic promotion reuses this edge** (see axis 3): a proposal that later gets decided is
  superseded by the decided fact — no separate "status changed" update path.
- **Ingest dedup is not supersession (amended 2026-10-16, `plan-workstream-7` D1/D4(b);
  `spec-indexing.md` "Ingest dedup").** The unchanged-delivery skip applies to *equivalent* content
  only (same content and same derived-row inputs) and never writes or reads `fact_supersessions` or
  `fact_conflicts`. A document whose write carries any in-text `supersedesRef` (a proposition or a
  relationship) is **never skipped and never stamped**: in-text supersession resolves at write time
  against rows that exist then, so a late target is only linked by a later re-delivery, which a skip
  would suppress. A same-key re-ingest with changed content is replace-on-reindex, never a skip.

### 3. Epistemic status — DECIDED: fixed five-value enum, assigned in the extraction call

- **Enum:** `stated | decided | proposed | opinion | question`, default `stated`.
  - `stated` — asserted as fact, no decision event ("the API timeout is 30s")
  - `decided` — an explicit decision was made ("we agreed to switch to GoRules")
  - `proposed` — under discussion, not settled ("we should switch to GoRules")
  - `opinion` — one person's view, not asserted as org truth
  - `question` — interrogative; indexed because questions are retrieval-useful ("has anyone
    asked this before"), but never ranked as an answer-bearing fact
  - Deliberately absent: `deprecated`/`superseded` — that is temporal state (axis 2), not
    epistemic state, and encoding it twice guarantees drift.
- **Assigned by the same LLM call that extracts the proposition/relationship** (a required
  output field in the Layer 2/4 prompts). A separate classification pass doubles LLM cost per
  chunk and — worse — loses the in-situ context (surrounding thread, whether a proposal was
  accepted) that makes the judgment possible at all. Quality is guarded the same way the
  provider contract tests work in `spec-indexing.md`: fixture chunks with known statuses,
  asserted per provider.
- **Proposed → decided transition:** the later decision is a new fact that supersedes the
  proposal via `fact_supersessions`. No in-place mutation of the proposal's status — history
  stays queryable ("when was this proposed, when was it decided").
- **Cross-reference (2026-09-07, `spec-code-ast-analysis.md`):** an AST-derived relationship
  (Layer 4's static code-analysis path, `spec-indexing.md`'s amended "Layer 4") has no LLM call
  to assign this field, so its context defaults to `epistemicStatus: 'stated'` with no other
  override — the existing default value above, not a new enum member.

### 4. Source authority / trust tier — DECIDED: per-source configuration, three tiers, never LLM-assigned

- **Three tiers**, stored as `SMALLINT` for cheap ranking arithmetic: `1` authoritative,
  `2` standard, `3` informal.
- **A property of the source, set in connector configuration** at source/space/channel
  granularity — the same config surface that declares default scopes (axis 1) and sensitivity
  (axis 6). Source *types* provide defaults (Confluence space → `2`, Slack channel → `3`);
  configuration overrides per container (an official architecture space → `1`; a
  well-maintained decisions channel → `2`). This resolves the "automatic is too coarse" worry
  without per-fact LLM judgment, which would make an untrusted model the arbiter of trust.
- Per-fact trust re-evaluation is **deferred** — revisit only if config-level tiers prove too
  coarse against real queries.

### 5. Peer conflict — DEFERRED to its own spec

Detecting that two facts about the same subject disagree with no time ordering requires
comparing new facts against existing same-subject facts — semantic similarity plus a
contradiction judgment. That is a background reconciliation job (same operational shape as
RAPTOR/community detection), not a metadata field, and it gets its own spec
(`spec-reconciliation.md`, not yet written). Four decisions are made *now* so that spec slots
in cleanly:

- The reconciliation job **writes into `fact_supersessions`** when it resolves a conflict as
  a supersession, and flags unresolvable conflicts for the search layer to *surface* — indexing
  never silently picks a winner between peers.
- Conflict is a **flag-and-surface** concern, not an auto-resolve concern: an unresolved
  contradiction returned to an agent with both facts and their context is a correct answer;
  one of them silently ranked away is the overclaiming failure again.
- **Candidate prioritization (forward guidance for `spec-reconciliation.md`):** the job must not
  scan the whole fact store on every run. A cheap, deterministic pre-filter — no LLM call —
  scores candidates before any expensive contradiction judgment runs: age since `asserted_at`
  with no explicit `effective_until` (axis 2), low `trust_tier` (axis 4), high fan-in (many
  propositions/links referencing the same subject), and any prior unresolved-conflict flag from
  a previous run. Only candidates above a threshold get the LLM judgment call. This mirrors the
  trailing-window/persistence-threshold pattern `spec-wiki.md`'s `ReconcileStructure` already
  uses to bound its own batch-layer scans, rather than a full-corpus sweep each run — the same
  shape of problem (bound expensive judgment work against a growing corpus), solved the same way.
- **Conflict disposition taxonomy (forward guidance):** when the job's contradiction judgment
  finds two peer facts disagree, it resolves to exactly one of three dispositions — never a
  fourth ad hoc outcome: (a) one claim is obsolete → write a `fact_supersessions` edge
  (`detected_by = 'reconciliation'`); (b) both are true under different conditions → split by
  *scope*, using the existing multi-valued `scopes` mechanism (axis 1) rather than any new field —
  this is exactly what axis 1's scope model already supports, so no schema change is needed when
  this disposition fires; (c) evidence is insufficient to resolve → flag-and-surface per the rule
  above, never invent a winner. `spec-reconciliation.md` owns the judgment call; this taxonomy is
  the fixed output shape it judges into.

### 6. Access / sensitivity — DECIDED: source-default, safe by construction, narrow-only override

- **Enum:** `public | internal | restricted | confidential`, default `internal`.
- **The default comes from source configuration** (a Confluence space marked confidential ⇒
  every fact from it is at least `confidential`), so the control is safe by construction and
  never depends on an LLM judgment to *protect* anything.
- **Extraction may narrow, never widen:** the Layer 2/4 prompt may escalate a fact to a more
  restrictive level than its source default (PII spotted in an `internal` page) but can never
  mark a fact more open than its source. Enforced in code (`max(source_default, extracted)`
  by restrictiveness), not by prompt trust.
- At query time this is a **hard filter, always** — never a ranking signal. (Retrieval
  requirements below.)

### 7. Environment scope — DECIDED: free-form tag

`environment TEXT`, free-form (`production`, `staging`, …), `NULL` = applies to all
environments. Environment names vary by project; an enum would be config churn for no
retrieval benefit. Extracted in the same Layer 2/4 call; no source-level default (a Confluence
page rarely has an "environment").

### 8. Geographic / jurisdictional scope — DECIDED: promoted to tier 2 as a free-form tag

The business is regionally regulated (VAT, ULEZ, congestion charge, borough parking rules) —
deferring geography entirely means region-bound facts get indexed context-free *now* and
require lossy re-extraction later, which is the exact retrofit failure this spec exists to
avoid. So: `region TEXT`, free-form (`uk`, `uk-london`, `us-ny`, …), `NULL` = region-agnostic,
extracted in the same Layer 2/4 call. A full jurisdiction *hierarchy* (borough ⊂ city ⊂
country, with inheritance) is **deferred** until multi-market retrieval demands it — a
nullable tag column now costs nothing and preserves the signal.

### 9. Conditionality — DECIDED: an extraction-quality rule, not a metadata field

A conditional fact ("if the reservation exceeds 24 hours, then…") must keep its condition and
consequence **in one proposition** — the Layer 2 prompt is normatively required to preserve
conditional structure, never to emit the consequence as an unconditional fact. This is a
prompt requirement plus unit-test fixtures (conditional-heavy chunks with asserted outputs)
per the testing plan in `spec-indexing.md`, not a column. A `conditions` field would be
unfilterable and unrankable — it fails the guiding principle.

### 10. Staleness decay — DECIDED: a query-time ranking signal, owned by the search spec

Indexing's whole obligation is `asserted_at` (axis 2). Age-based confidence decay — an old
fact with no explicit `effective_until` ranks below a fresh one, steeper decay for `informal`
trust tier — is scoring logic and belongs to the search spec. Handed off as a requirement in
"Retrieval requirements" below.

**Erratum note (2026-08-09):** the rule stated here — "a fact with no explicit window is not
'fresh forever'" — was always correct; the first shipped implementation of it in
`search/domain`'s `RankingPolicy` (`noDecayApplies`) inverted the gate, decaying windowed facts
and treating undated facts as fresh forever. This was a code defect against an unchanged spec,
not a spec revision — see `spec-search.md`'s "Ranking model" erratum note for the fix
(`docs/plans/plan-context-intelligence.md` WP2).

### 11. Components — DECIDED 2026-08-09: multi-valued, free-form, extraction-populated, ranking-only (Decision D2)

New axis, added by Decision D2 (`docs/plans/plan-context-intelligence.md`, 2026-08-09):
`components TEXT[] NOT NULL DEFAULT '{}'`, a multi-valued, free-form, per-fact tag set for
**intra-project topical applicability** — "a particular aspect of a project" (auth, billing,
pricing-engine, …), distinct from axis 1's `scopes` (which projects/groups a fact applies to at
all). Named `components` — the industry-standard term for this concept, chosen deliberately over
`aspects` (user decision, 2026-08-09).

- **Populated by extraction only**, in the same Layer 2/4 LLM call that already emits
  `environment`/`region` (axis 7/8) — unlike `scopes`/`trust_tier`/`sensitivity`, `components`
  has no config-sourced default, because "which subsystem does this text concern" isn't a
  property of a source container the way "which project does this space belong to" is.
  **Chunk-level fallback rows get `{}`** — the same treatment `environment`/`region` already get
  (axis 7/8's "chunk fallback rows never carry them"): windows, env, region, and now components
  are LLM-extraction-only fields.
- **Ranking signal only — never a hard filter, never excludes.** Overlap between a fact's
  `components` and the caller's (or, once query-context inference — Decision D3 — ships, the
  inferred) `components` boosts; when either side supplied components and they don't overlap,
  the fact demotes, never excludes; when either side is empty, the signal is neutral (1.0). This
  is the same demote-never-exclude property every other ranking signal in this document holds,
  extended honestly: demotion can still push an otherwise-correct result below a page's cutoff.
  That is stated plainly here, not papered over as "components never hides an answer" — a
  bounded, disclosed limitation of ranking-only signals, not a defect.
- **Free-form vocabulary, no registry.** A fact's `components` values are whatever terms the
  source text itself uses for its own subsystems — there is no maintained taxonomy the way axis
  1's project groups are a maintained registry. Vocabulary drift (`auth` vs. `authentication` vs.
  `auth-service` across different documents) is an expected consequence of that choice, not a
  bug to fix with a controlled vocabulary in v1; `spec-search.md`'s golden query set is the
  convergence/measurement mechanism (`docs/plans/plan-context-intelligence.md` WP6) — revisit
  only on evidence of vocabulary drift actually degrading retrieval.
- **Normalization (Assumption A3):** lowercased, trimmed, deduplicated, and restricted to a
  printable-character allowlist (`[a-z0-9._ /-]` after lowercasing) — `components` values are
  surfaced verbatim to downstream LLM agents in result annotations and feed structured log
  lines, so control characters/newlines are a log-injection and stored-prompt-injection channel,
  not merely a display-quality concern. Capped at 8 components per fact, 64 characters each. Two
  enforcement points, **deliberately different failure modes**: extraction parsing
  (`enrichment/`) treats LLM output as untrusted and **silently drops** non-conforming values —
  degrade, never error, the same posture every other extraction field takes; the wire boundary
  (`mcp-server/`, on caller-supplied `query_context.components`) treats caller input as
  something the caller should hear about and **rejects** non-conforming values via the tool's
  existing invalid-argument path, never silent reshaping.
- **No index.** Unlike `scopes` (axis 1, GIN-indexed and matched with `&&` at query time),
  `components` never appears in any SQL predicate — the overlap test runs in JS, inside
  `search/domain`'s `RankingPolicy`, over candidates already fetched and hard-filtered (the
  pre-LIMIT overfetch window `spec-search.md`'s "Ranking model" describes). An index here would
  be premature optimization with no read path to justify it.

## Where context attaches — DECIDED

Context rows attach to the units that are fact-shaped:

- **`proposition`** (Layer 2) — the primary carrier.
- **`link`** (Layer 4 entity relationships) — a relationship is a claim ("service A calls
  service B") and needs the same context. *Entities themselves do not get context rows* — an
  entity is a referent, not a claim; the claims about it live on its links and propositions.
- **`chunk`** — the fallback carrier, created for **every chunk at ingestion time** with the
  inherited fields only (scopes, trust tier, sensitivity, `asserted_at` — all sourced from
  connector config and document metadata, zero LLM cost). This is what makes context a live
  retrieval signal in the MVP, before Layer 2 ships, and for sources where propositionization
  is skipped.

**Cascade rule:** when a chunk is propositionized, each proposition's context row is
initialized from the chunk's row, then the extraction-emitted fields (scope override,
epistemic status, temporal window, environment, region, sensitivity-narrowing) are applied on
top. Retrieval scores each artifact against *its own* context row — no join-time cascade
resolution.

Documents do not get context rows: document-level defaults flow into chunk rows at ingest, so
a document-level row would be redundant with a worse granularity.

## Schema — final

Hybrid shape (option C from the exploration draft, confirmed): typed columns for everything
decided above, `extra` JSONB for deferred axes' hints. All filterable/rankable fields are real
columns with real indexes.

```sql
CREATE TABLE fact_context (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,           -- +RLS (`FORCE ROW LEVEL SECURITY` + a tenant_isolation
                                          -- policy, per spec-tenancy.md decision 1 — same DDL
                                          -- pattern shown against `documents` in spec-indexing.md);
                                          -- denormalized from the subject row rather than joined
  subject_type  TEXT NOT NULL CHECK (subject_type IN ('proposition', 'link', 'chunk')),
  subject_id    UUID NOT NULL,

  -- 1. organizational scope (multi-valued; 'global' | 'group:<key>' | 'project:<key>')
  scopes        TEXT[] NOT NULL DEFAULT '{global}',
  scope_source  TEXT NOT NULL DEFAULT 'inherited'
                CHECK (scope_source IN ('inherited', 'explicit')),

  -- 2. temporal validity (+ annual recurrence, Decision D1, 2026-08-09)
  asserted_at      TIMESTAMPTZ NOT NULL,   -- when the source stated it (not ingestion time)
  effective_from   TIMESTAMPTZ,            -- NULL = no known start bound; anchor start when recurrence set
  effective_until  TIMESTAMPTZ,            -- NULL = no known end bound; anchor end when recurrence set
  recurrence       TEXT CHECK (recurrence IN ('annual')),  -- v1: 'annual' only (A1); NULL = non-recurring

  -- 3. epistemic status
  epistemic_status TEXT NOT NULL DEFAULT 'stated'
                   CHECK (epistemic_status IN ('stated', 'decided', 'proposed', 'opinion', 'question')),

  -- 4. source authority (1 = authoritative, 2 = standard, 3 = informal; from source config)
  trust_tier    SMALLINT NOT NULL DEFAULT 2 CHECK (trust_tier IN (1, 2, 3)),

  -- 6. access/sensitivity (hard filter at query time, always)
  sensitivity   TEXT NOT NULL DEFAULT 'internal'
                CHECK (sensitivity IN ('public', 'internal', 'restricted', 'confidential')),

  -- 7./8. environment + region (free-form; NULL = applies to all)
  environment   TEXT,
  region        TEXT,

  -- 11. components (multi-valued, free-form, extraction-populated, ranking-only; Decision D2,
  -- 2026-08-09) — chunk-fallback rows get '{}'; no index (axis 11 — never a SQL predicate)
  components    TEXT[] NOT NULL DEFAULT '{}',

  -- deferred-axis hints only (e.g. recurrence_hint, when recurring phrasing is detected but no
  -- usable anchor is extracted — axis 2) — nothing here is filtered or ranked on
  extra         JSONB NOT NULL DEFAULT '{}',

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subject_type, subject_id),

  -- Decision D1 (axis 2): recurrence requires a full, sub-1-year anchor window — a degenerate
  -- "annual" window spanning a year or more would be always-in-window, which this CHECK forecloses
  -- at write time.
  CHECK (
    recurrence IS NULL
    OR (
      effective_from IS NOT NULL
      AND effective_until IS NOT NULL
      AND effective_until > effective_from
      AND effective_until < effective_from + INTERVAL '1 year'
    )
  )
);

CREATE INDEX idx_fact_context_scopes    ON fact_context USING GIN (scopes);
CREATE INDEX idx_fact_context_effective ON fact_context (effective_from, effective_until);
CREATE INDEX idx_fact_context_asserted  ON fact_context (asserted_at DESC);
CREATE INDEX idx_fact_context_tenant    ON fact_context (tenant_id);

-- Supersession: many-to-many, whole-fact. Written by extraction (in-text explicit only)
-- and, later, by the reconciliation job (spec-reconciliation.md).
CREATE TABLE fact_supersessions (
  tenant_id      UUID NOT NULL,          -- +RLS, same pattern as `documents` in
                                          -- spec-indexing.md; denormalized from
                                          -- `superseding_id`'s fact_context row
  superseding_id UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  superseded_id  UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  detected_by    TEXT NOT NULL CHECK (detected_by IN ('in_text', 'reconciliation')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (superseding_id, superseded_id)
);

CREATE INDEX idx_fact_supersessions_superseded ON fact_supersessions (superseded_id);
CREATE INDEX idx_fact_supersessions_tenant      ON fact_supersessions (tenant_id);
```

`UNIQUE (subject_type, subject_id)` — one context row per artifact; re-extraction upserts.
Rows cascade with their subject: when a chunk's propositions are rebuilt on re-ingestion
(per `spec-indexing.md`'s cascade rule), their context rows and supersession edges go with
them, and re-extraction recreates them.

## Extraction — how the fields get populated

| Field | Populated by | When |
|---|---|---|
| `scopes` (inherited), `trust_tier`, `sensitivity` (default), `asserted_at` | connector config + document metadata — no LLM | every chunk, at ingest (MVP) |
| `scopes` (explicit override), `epistemic_status`, `effective_from/until`, `environment`, `region`, `sensitivity` (narrowing only) | the same Layer 2/4 LLM call that emits the fact — new required output fields | when Layers 2/4 run |
| `fact_supersessions` (`in_text`) | Layer 2/4 call detects explicit supersession language; a resolution step maps the reference to an existing fact | when Layers 2/4 run |
| `fact_supersessions` (`reconciliation`) | background same-subject conflict/supersession job | `spec-reconciliation.md` (future) |

Prompt-contract consequences for `spec-indexing.md`'s Enricher port: `extractPropositions`
returns `{ content: string, context: ExtractedContext }[]` (not `string[]`), and
`extractEntities` emits an `ExtractedContext` per relationship. Same portability rules as the
rest of the Enricher: fields requested in prompt text, parsed defensively, identical across
providers, guarded by the provider contract tests with context-bearing fixtures.

## Retrieval requirements (normative handoff to the search spec)

Search calls (`search` / `knowledge_ask`) MUST accept a query-context object:

```
{ tenant_id: string, scopes?: string[], as_of?: timestamp (default now), access_level: sensitivity,
  environment?: string, region?: string, components?: string[], include_superseded?: bool (default false),
  include_expired?: bool (default false) }
```

`tenant_id` is required and server-injected — never caller-supplied — per `spec-tenancy.md`
decision 4, the same non-negotiable treatment `access_level` already gets below. `components?`
is new (Decision D2, axis 11) — caller-supplied or, once query-context inference ships
(Decision D3), inferred from the query text; ranking-only, per axis 11, never a filter.

**Hard filters (never rank-only):**
- `tenant_id` — always enforced, no flag disables it; a fact whose `tenant_id` doesn't match
  the caller's is treated identically to a nonexistent fact, never a filtered-out-but-visible
  one (`spec-tenancy.md`).
- `sensitivity` vs. `access_level` — always enforced, no flag disables it.
- Temporal: facts whose `[effective_from, effective_until]` window excludes `as_of` are
  excluded unless `include_expired` (which exists for history questions — "what was the
  December policy?"). A `recurrence = 'annual'` fact (axis 2, Decision D1) is excluded whenever
  `as_of` falls outside its anchor window's month-day span in every year, and reachable the same
  way, via `include_expired` — recurring facts have no separate flag; they compose with the
  existing one.
- Superseded facts (any `fact_supersessions` edge pointing at them) are excluded unless
  `include_superseded`.

**Internal temporal widening for inferred historical intent — Decision D3, Assumption A8
(new, 2026-08-09):** once query-context inference ships, the query-planning step may infer that
a query is historical in intent (e.g. "what were the December promotion rules") and needs
access to facts `as_of` alone would exclude — without that inference ever gaining `include_expired`'s
full bypass power. This introduces a second, narrower, **internal-only** widening,
`includePastExpired`, on `search/`'s internal `HardFilterContext` (never on the wire-level
`query_context` — it is not caller-settable). Four rules govern it, together, normatively (A8):

1. **Past-only.** An inferred `historical` marker never sets the caller-facing
   `include_expired` — which also bypasses the future-dated/`effectiveFrom > asOf` bound (a fact
   not yet in effect). Instead it sets `includePastExpired`, which admits facts whose window (or
   recurring anchor) has already ended relative to `as_of`, but **never** a fact that isn't yet
   effective. Embargoed/future material stays invisible to inference no matter what the query
   text says. An explicit caller `include_expired: true` keeps today's full-bypass semantics
   unchanged — this rule constrains only the *inferred* path.
2. **Caller-omitted-only.** Any explicit caller value for `include_expired` (`true` or `false`)
   disables temporal inference entirely for that request — inference only ever widens, and only
   when the caller expressed no preference either way.
3. **Cursor-less requests only.** Inference runs only on page-1 (cursor-less) requests — the
   query-planning stage that produces it does not re-run on continuation pages.
4. **Cursor-carried.** The resolved widening (whether it applied, and its value) is recorded in
   the pagination cursor at mint time; continuation pages reuse the cursor-carried value instead
   of re-inferring — deterministic pagination, no per-page inference cost. A cursor minted before
   this field existed carries no value for it; absent ⇒ no widening (today's exact behavior), so
   in-flight cursors stay valid across the deploy. Carrying this in a checksummed-but-unauthenticated
   cursor (`spec-search.md` "Pagination") grants nothing beyond what the wire already allows: a
   tampering caller could pass `include_expired: true` — a strictly *wider* filter — directly,
   so the cursor field's trust level is bounded by the wire field's, never above it.

**Ranking signals (boost/demote, never exclude):**
- Scope match: exact project match > group match > `global` > scoped-to-a-*different*
  project (strong demotion, not exclusion — cross-project answers are sometimes what's wanted,
  but must rank below in-scope ones).
- `trust_tier`: authoritative > standard > informal.
- `epistemic_status`: `stated`/`decided` full weight; `proposed`/`opinion` demoted;
  `question` never ranked as an answer-bearing fact (retrievable when the query is itself
  question-shaped).
- Staleness: decay on `asserted_at` age for facts with no explicit window; steeper decay for
  lower trust tiers. (A fact with `recurrence = 'annual'` always has both bounds set by axis 2's
  anchor-required rule, so it is never in the no-window decay case.)
- `environment`/`region`: match or NULL ranks above mismatch (demote, don't exclude —
  extraction of these tags won't be perfect).
- `components` (axis 11, Decision D2): overlap between the fact's `components` and the caller's
  (or inferred) `components` boosts; supplied-but-disjoint demotes; either side empty is
  neutral — demote-never-exclude, same as every signal above.

**No-scope default (resolves the exploration draft's final open question):** when the caller
passes no `scopes`, apply no scope filter; rank `global` and group-scoped facts above
narrowly project-scoped ones; and return each result's context fields (scopes, epistemic
status, effective window, trust tier) *with* the result so the consuming agent can see
applicability instead of inferring it. Context fields on results are required in all cases,
not just the no-scope case — surfacing context to the agent is half the value of storing it.
**Amended 2026-08-17 (`spec-axi.md` R2.4):** "required in all cases" now means *reachable* in
all cases, not necessarily *returned by default* in all cases — `mcp-server/`'s transport layer
may render a narrower field subset by default (behind a kill switch, off until validated) while
still guaranteeing the full set is one explicit request away on every result, never truly
withheld. This document still requires every context field to exist and be retrievable per
result; which subset a given transport renders unprompted is that transport's call, not this
model's — `spec-mcp-server.md` owns the wire-level default/escape-hatch mechanism.

## Sequencing — DECIDED

1. **MVP (with `spec-indexing.md` Layers 1 + 5):** chunk-level context rows from connector
   config + document metadata — zero LLM cost, and scope/trust/sensitivity/staleness become
   live retrieval signals immediately.
2. **Phase 2, reordered:** Layer 2 (propositions, *with* context fields in the prompt from
   its first version) ships **before** RAPTOR — context precision is worth more to retrieval
   quality than thematic summaries, per this spec's premise, and RAPTOR has no dependency on
   Layer 2. `spec-indexing.md`'s phase table needs this note.
3. **Phase 3:** Layer 4 relationships carry context from their first version (unchanged
   phase, amended output contract).
4. **Future:** `spec-reconciliation.md` — same-subject conflict detection + automated
   supersession, writing into `fact_supersessions`.

## Required amendments to `spec-indexing.md` — APPLIED

The fold-in this spec was converging toward — all applied to `spec-indexing.md`; kept here as
the record of what changed:

1. Add `fact_context` and `fact_supersessions` to the data model (schema above).
2. **`links` needs a surrogate `id UUID` primary key** — it currently has only the composite
   `(from_type, from_id, to_type, to_id, rel)` key, so `fact_context.subject_id` cannot
   reference a link row. (Composite key becomes a `UNIQUE` constraint.)
3. Enricher port: `extractPropositions` → `{ content, context }[]`; `extractEntities` emits
   per-relationship context; both prompts gain the required context output fields and the
   conditionality-preservation rule (axis 9).
4. Ingestion (`IndexDocument` use case) creates a chunk-level `fact_context` row per chunk
   from source config + document metadata; connector spec template gains required
   declarations: default `scopes`, `trust_tier`, `sensitivity`, and how `asserted_at` is
   derived per source.
5. Phase table: chunk-level context lands in MVP; Layer 2 moves ahead of RAPTOR in Phase 2.
6. Testing plan: context-bearing fixtures in the provider contract tests (epistemic status,
   temporal windows, conditionals); unit tests for the narrow-only sensitivity rule and the
   scope precedence rule.

**2026-08-09 (Decisions D1/D2, `docs/plans/plan-context-intelligence.md`) — APPLIED:**

7. Data model: `fact_context` gains `recurrence TEXT CHECK (recurrence IN ('annual'))` (nullable)
   and `components TEXT[] NOT NULL DEFAULT '{}'`, plus the table-level anchor/span `CHECK` (axis
   2, above). `components` gets no index (axis 11's no-index decision). Two new DDL-only
   migrations (`0014_add_fact_context_recurrence.sql`, `0015_add_fact_context_components.sql`),
   no backfill — `spec-indexing.md`'s Data model section carries the implementation copy.
8. Enricher port: `ExtractedContext` gains `recurrence?: 'annual'` and `components?: string[]`;
   the Layer 2/4 prompt contract widens to request both, with defensive parsing per axis 2/11
   (anchor-required + <1-year-span + closed-enum for recurrence; normalization + silent-drop for
   components) and the newly-required `extra.recurrence_hint` fallback (axis 2). Three new
   provider-contract fixtures join the Layer 2 suite: a seasonal/recurring chunk, a
   component-heavy chunk, and an invalid-recurrence-value chunk.
9. New config flag `INDEXING_RECURRING_WINDOWS` (indexing's own namespace, per architecture rule
   13), on the `enabledUnlessLiterallyFalse` default-on convention (Assumption A9) — the runtime
   kill switch for the recurring-window filter; off ⇒ `recurrence` is ignored and rows fall back
   to plain fixed-window semantics.

## Amended 2026-12-25 (`plan-rag-gaps-2026-12.md`, Phase 0): `scope_match` is a derived annotation

Decision-log entry (no schema change). Axis 1 (`scopes`) stays a ranking signal in `RankingPolicy`; the search
spec's strict `scope_mode` (opt-in, per request) is the one case where it also acts as a hard filter, and it never
becomes an authorization boundary. `scope_match` (`project | group | global | note | other`) is an **annotation
derived at read time** from a hit's `scopes` and the caller's scopes, never stored and never a ranking input.
The **group-overlap predicate:** a hit scoped only to `group:g` is `group` iff the caller holds `group:g`, otherwise
`other`. The `note` value mirrors the existing same-repo-note semantics (`note:` handling is first and never falls
through to project tiers). Untagged facts (NULL or empty scopes) are treated as qualifying under strict mode and as
not-`other` for counting. A hit with no fact context at all (summaries, communities) is `other` for counting whenever the caller sent scopes, because strict mode excludes it. Tags are operator-supplied per source and are never derived from document or payload
content (INV-S10). See `spec-search.md`, amendment 2026-12-25.

**Amended 2026-12-25 (Phase 2 audit, INV-S10):** the one place content could still reach `scopes` was the Layer 2/4 extraction
overlay (an in-text scope statement REPLACES the inherited default, axis 1). Extraction is now guarded for new writes
(`guardExtractedScopes`, `indexing/domain/proposition-context.ts`): it may never mint a scope identity. `global` and any `note:`, `project:` or
`group:` tag the chunk does not already carry exactly are dropped (round-2 review: a `project:` tag is no longer allowed to
"narrow" a global chunk; a source's scope set is operator-configured only); other tags pass as before, and an overlay left
empty inherits the chunk's scopes. Stored rows are not rewritten.

## Decision log

The exploration draft's eleven open questions, resolved:

| # | Question | Decision |
|---|---|---|
| 1 | Scope single- or multi-valued? | Multi-valued `TEXT[]` tag set (axis 1) |
| 2 | Project groups maintained or inferred? | Maintained registry in connector config (axis 1) |
| 3 | Recurring temporal windows? | **Revised 2026-08-09 (Decision D1):** supported for the `'annual'` case — nullable `recurrence` enum turns `effective_from`/`effective_until` into an anchor window matched by month-day cycle in any year (axis 2). Originally: not supported, hint preserved in `extra` |
| 4 | Multi/partial supersession? | Many-to-many via `fact_supersessions`; partial = scope difference, not a flag (axis 2) |
| 5 | Epistemic enum values? | `stated \| decided \| proposed \| opinion \| question` (axis 3) |
| 6 | Who assigns epistemic status? | Same extraction call, required output field (axis 3) |
| 7 | Trust tier automatic or configured? | Type-level defaults + per-container config override; never LLM-assigned (axis 4) |
| 8 | Peer conflict in scope? | No — `spec-reconciliation.md`, which writes into `fact_supersessions` (axis 5) |
| 9 | Sensitivity source-default or LLM-judged? | Source-default, safe by construction; LLM may narrow, never widen (axis 6) |
| 10 | Geographic scope into tier 1? | Promoted to a free-form `region` tag now; jurisdiction hierarchy deferred (axis 8) |
| 11 | Default query behavior with no project scope? | No scope filter; global ranks above narrow; context fields always returned with results. **Amended 2026-08-17 (`spec-axi.md` R2.4):** "always returned" narrowed to "always reachable" — `mcp-server/` may render a compact default subset, full context always one request away |
| 12 | Where does a note's repo live in scope? | **Added 2026-12-23 (`spec-agent-notes.md` D3):** a single-entry `note:<slug>` / `note:_` tag, module-computed and allow-listed per event; never `global` or `project:` (axis 1) |
| 12 | Intra-project topical applicability (aspect-of-a-project) axis? | **Added 2026-08-09 (Decision D2):** new `components[]` axis — multi-valued, free-form, extraction-populated (Layer 2/4, same call as environment/region), ranking-only, demote-never-exclude, no index, no registry (axis 11) |

## Non-goals (unchanged)

- The query-time filtering/ranking *algorithm* — the search spec owns scoring; this spec owns
  the requirements it must satisfy (above).
- Automated peer-conflict detection — `spec-reconciliation.md`.
- The core chunk/embedding schema — this model is additive (new tables referencing existing
  subjects), apart from the `links` surrogate-key amendment listed above.
