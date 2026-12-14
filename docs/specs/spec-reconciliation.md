# Reconciliation — Technical PRD

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `docs/roadmap.md` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

**Status: decided, implementation in progress (2026-08-06). Owner: Andy Beak.** Specs
`reconciliation/`, the module `spec-modules.md`'s "Prioritization" section named as the one
future module scheduled ahead of every other not-yet-built module (including later `wiki/`
phases), and that `spec-fact-context.md`'s axis 5 ("Peer conflict") deferred here by name. It
resolves axis 5's four pre-fixed decisions into a concrete module design. All eight amendments
listed in "Required amendments to other specs" below are **APPLIED** (`spec-modules.md`,
`spec-indexing.md`, `spec-search.md`, `spec-mcp-server.md`, `spec-accounts.md`,
`spec-llm-observability.md`; `spec-tenancy.md` and `spec-wiki.md` needed none, per that
section's own notes) — this spec is now normative for the design decisions below, and the build
itself is underway per "Delivery phases."

## Problem statement

`spec-fact-context.md` already models temporal validity, epistemic status, and supersession as
first-class dimensions of a fact — but only for *explicit* signals: an in-text "this replaces
the December policy" reference, or a caller-supplied `as_of`. It has no mechanism for the case
where two facts about the same subject simply disagree, with no explicit ordering between them
at all — one Confluence page says the API timeout is 30s, a Slack thread from a different team
says it's 10s, and nothing in either source says which one is current.

Today, `search/` and `wiki/` cannot tell that case apart from two facts that plainly agree.
Both retrieval paths return whatever ranks highest by relevance, scope, and trust tier — the
axes `spec-fact-context.md` already has. An agent asking `knowhow_search` "what's the API
timeout" gets one answer with no indication a second, contradicting answer exists; a
`wiki/`-synthesized page picks a plausible fact and states it as settled. That is exactly the
overclaiming failure `spec-fact-context.md`'s epistemic-status axis exists to prevent, just
manifesting between two facts instead of within one. The gap compounds with every layer built
on top of retrieval — an MCP answer handed to an agent that then acts on it, a synthesized wiki
page a human reads as authoritative — which is why `spec-modules.md` schedules this module
ahead of other future work rather than after it.

**Who this serves:** not a direct user of `reconciliation/` itself — it has no UI, no API a
human calls (see "UX & Design" below). The beneficiary is every consumer of `search/`/`wiki/`/
`mcp-server/`: an agent or human who asks a question about a subject with disputed facts gets
either (a) a single settled answer, correctly, because reconciliation resolved the conflict as
a supersession, or (b) both facts and their context, explicitly flagged as disagreeing, rather
than one silently picked and stated as fact. Both outcomes are strictly better than today's
"whichever ranks higher, presented as if uncontested."

## Goals

- Detect, as a background process, pairs of same-subject facts that disagree with no existing
  `fact_supersessions` edge between them.
- Resolve each detected conflict to exactly one of the three dispositions
  `spec-fact-context.md` axis 5 already fixes: **supersede** (one claim is obsolete),
  **split-by-scope** (both are true under different conditions), or **flag-unresolved**
  (evidence is insufficient to resolve; never invent a winner).
- Make unresolved flags visible to whoever needs them: surfaced through `search/`/`wiki/`/
  `mcp-server/` responses to the person or agent asking a related question, and listable/
  dismissable by a tenant admin who wants to triage the backlog directly.
- Bound the work: never scan the whole fact store on every run: a cheap, deterministic
  pre-filter narrows candidates before the one expensive step (an LLM contradiction judgment)
  runs.
- Stay a pure background job with its own scheduling loop, consistent with `spec-modules.md`'s
  "Background work" no-shared-scheduler decision, and with zero tables of its own — every read
  and write goes through `indexing/`'s ports, per architecture rule 11 (one data owner).

## Non-goals

- **Auto-resolving a conflict `reconciliation/` can't confidently judge.** Flag-and-surface is
  the required behavior for that case, normatively fixed by `spec-fact-context.md` axis 5 —
  "never invent a winner." This spec does not revisit that rule.
- **Per-fact trust re-evaluation.** `spec-fact-context.md` axis 4 defers this explicitly;
  `reconciliation/` reads `trust_tier` as an input signal, never writes it.
- **A UI of its own.** `packages/admin`'s visibility screen (below) is `accounts/`'s management
  plane wrapping `indexing/`'s port, the same shape `licensing/`'s `GetLicenseStatus` screen and
  `connectors/webhook/`'s health screen already use — `reconciliation/` itself is transport-less.
- **Real-time/query-time conflict detection.** Comparing every candidate result against every
  other candidate at query time is a different (and far more expensive) shape of the same
  problem; `spec-fact-context.md` axis 5 already fixed this as a background job, not a
  metadata field computed on the fly.
- **Structural/wiki-page conflict detection.** `wiki/`'s `ReconcileStructure` resolves
  *structural* drift (page taxonomy, splits/merges); this module resolves *factual* drift
  (contradicting claims). Different subject, different cadence, no shared code — see "Prior
  art" for why the operational *shape* is still borrowed from it.
- **Cross-tenant conflict detection.** Every comparison is scoped to one tenant's fact store,
  same isolation boundary as every other tenant-scoped background job.
- **Ingest dedup (amended 2026-10-16, `plan-workstream-7` D1).** The unchanged-re-delivery skip
  (`spec-indexing.md` "Ingest dedup") handles *equivalent* content only; this module never reads or
  writes its stamp, and it does not treat a skipped delivery as a conflict, a supersession or a
  no-op to detect. Disagreement between facts stays this module's job; equivalence is not.

## Design

### 1. Candidate generation — DECIDED: reuse existing embeddings, no new dependency

Finding "same-subject" peer facts requires semantic similarity (`spec-fact-context.md` axis 5's
own framing: "comparing new facts against existing same-subject facts — semantic similarity
plus a contradiction judgment"). Every proposition and chunk already has a stored embedding
from Layer 1 (`spec-indexing.md`) — no new embedding computation, and no new dependency on
`embedding/`, is needed. `indexing/`'s new read port (below) accepts a fact ID and internally
runs a vector-similarity lookup against its own store, the same way `IndexQuery.searchCandidates`
already does for `search/` — `reconciliation/` never touches `embedding/` or the vector store
directly, consistent with `search/`'s own pattern of staying behind `indexing/`'s port.

### 2. Cheap pre-filter before any LLM call — DECIDED (fixed by `spec-fact-context.md` axis 5)

Already normative, restated here as the concrete pipeline stage it becomes: after candidate
generation returns semantically-similar same-subject pairs, a deterministic scorer — no LLM
call — ranks them by age since `asserted_at` with no explicit `effective_until`, low
`trust_tier`, high fan-in (entity/link references to the same subject, from the GraphRAG graph
Layer 4 already built), and any prior unresolved-conflict flag from an earlier run. Only
candidates above a configurable threshold proceed to the LLM judgment. This is what keeps the
job's cost bounded as the corpus grows, mirroring the same "bound expensive judgment work
against a growing corpus" shape `wiki/`'s `ReconcileStructure` already uses for its own
trailing-window scan.

### 3. Contradiction judgment — PROPOSED: a fourth `enrichment/` arm, `ConflictJudge`

The judgment call itself ("do these two facts actually disagree, and if so which disposition
fits") is a generation call, and every generation call in this system goes through
`enrichment/`'s single implementation via `llm-provider/`'s `ChatModel` port — the structural
guarantee `spec-llm-observability.md` exists to make unavoidable. `enrichment/` already exposes
three narrow, per-consumer arms (`Enricher` for `indexing/`, `QueryRewriter` for `search/`,
`PageSynthesizer` for `wiki/` — architecture rule 14, one port per real consumer relationship).
This spec adds a fourth: **`ConflictJudge`**, consumed only by `reconciliation/`:

```typescript
// Owned by enrichment/domain; fourth per-consumer arm alongside Enricher/QueryRewriter/
// PageSynthesizer. Same implementation class, same ChatModel dependency, same
// InstrumentedChatModel wrapping — spec-llm-observability.md's structural guarantee extends
// to this arm for free, with one new CallSite value (see "Required amendments" below).
interface ConflictJudge {
  judgeConflict(req: {
    tenantId: string
    factA: FactWithContent   // { id, content, context: FactContext }
    factB: FactWithContent
  }): Promise<ConflictJudgment>
}

interface ConflictJudgment {
  disposition: 'supersede' | 'split_scope' | 'unresolved'
  // populated only for the matching disposition; reconciliation/app validates the shape
  // before acting — never trusts the LLM output as already-safe to write
  supersedingId?: string                              // disposition: 'supersede'
  scopeNarrowing?: { factId: string, newScopes: string[] }[]  // disposition: 'split_scope'
  reasoning: string                                    // always populated — audit trail
}
```

This is a **new decision** this draft is proposing, not one already fixed elsewhere — flagged
explicitly because it's the one design choice with a strong, repeated precedent (three sibling
arms built the identical way, for the identical reason) but no doc has stated it for
`reconciliation/`'s case yet.

### 4. Conflict disposition handling — DECIDED (fixed by `spec-fact-context.md` axis 5), wired here

`reconciliation/app`'s use case validates `ConflictJudge`'s output against the fixed taxonomy
and calls exactly one `indexing/`-owned write per disposition — never a fourth ad hoc outcome:

Every disposition, not only `unresolved`, is logged as a row in the new `fact_conflicts` table
(schema below) — this is what makes decision 7's admin reversal capability possible without a
second table, and gives every automated write a uniform audit trail regardless of which branch
fired:

- **`supersede`** → `indexing/app`'s existing `fact_supersessions` write path (already named in
  `spec-modules.md`'s dependency graph: "`reconciliation/` ──uses──▶ ... fact_supersessions
  write port"), `detected_by = 'reconciliation'`, plus a `fact_conflicts` row logging it
  (`disposition = 'supersede'`).
- **`split_scope`** → a **new** `indexing/app` write, `NarrowFactScope` (below) — narrows an
  existing fact's `scopes` array. **Narrow-only, enforced in code**, the identical rule
  `spec-fact-context.md` axis 6 already applies to sensitivity narrowing
  (`max(source_default, extracted)` by restrictiveness): `NarrowFactScope` rejects any request
  where `newScopes` is not a subset of the fact's current `scopes`. The new peer fact needs no
  write of its own — its scope already came from extraction (axis 1, "explicit override");
  only the *existing* fact potentially needs narrowing to stop conflicting outside the scope
  where the new fact applies. The fact's pre-narrowing `scopes` value is snapshotted into the
  logging `fact_conflicts` row (`disposition = 'split_scope'`) so decision 7's revert action has
  something to restore.
- **`unresolved`** → a **new** `indexing/app` write, `FlagConflict` (below), persisting the
  pair to the `fact_conflicts` table (`disposition = 'unresolved'`) so (a) it doesn't get
  re-judged every run (feeds back into the pre-filter's "prior unresolved-conflict flag" signal)
  and (b) it's visible to `search/`/`wiki/`/`mcp-server/` callers and to a tenant admin.

### 5. Where `fact_conflicts` lives — DECIDED: owned by `indexing/`, same as `fact_supersessions`

Architecture rule 11 (one data owner per table) and the existing precedent both point the same
way: `fact_supersessions` is owned by `indexing/` even though `reconciliation/` is its primary
writer for the `'reconciliation'`-detected case — `reconciliation/` writes through
`indexing/`'s port, never the table directly. `fact_conflicts` follows the identical shape:
owned and schema'd by `indexing/` (co-located with `fact_context`/`fact_supersessions`),
written only via `indexing/app`'s new `FlagConflict`/`DismissConflict`/`RevertResolution` use
cases. `reconciliation/` itself ends this spec owning **zero tables** — a pure
compute/orchestration module, exactly like the RAPTOR and community-detection batch jobs it's
operationally modeled on (see "Prior art").

### 6. Surfacing to `search/`/`wiki/`/`mcp-server/` — PROPOSED: an annotation, not a ranking signal

`spec-fact-context.md` axis 5 is explicit: "an unresolved contradiction returned to an agent
with both facts and their context is a correct answer; one of them silently ranked away is the
overclaiming failure again." That rules out expressing this as a new `RankingPolicy` multiplier
(`spec-search.md`'s ranking model) — any demotion is a step toward silently ranking one side
away, which is exactly the behavior being avoided. Instead: `IndexQuery`'s `CandidateHit` and
`getDetail` results (`spec-search.md`) gain an optional annotation —

```typescript
// Addition to CandidateHit / DocumentDetail / ChunkDetail / PropositionDetail
// (spec-search.md's IndexQuery contract) — null when no unresolved flag exists, the common
// case; populated from the new fact_conflicts table, joined by indexing/'s adapter.
conflictFlag: { conflictsWith: { type: 'proposition'|'chunk', id: string }, detectedAt: string } | null
```

`search/domain`'s `RankingPolicy` is untouched — both facts rank purely on their existing
merits (scope, trust, staleness, etc.), and the flag rides along as data for the caller to
render, not a score input. `mcp-server/`'s tool responses (`spec-mcp-server.md`) pass the field
through verbatim; `wiki/` (already a `search/app.Query` consumer) gets it for free through the
same port, though *how* a wiki page visually represents a conflicting fact is
`spec-wiki.md`'s call to make later, not fixed here — noted as a forward pointer, not a
blocking dependency (`wiki/`'s page rendering degrades safely with the field simply present but
unused until that spec picks it up).

### 7. Admin visibility — PROPOSED: a thin `accounts/`-wrapped list/dismiss/**revert** screen

An unresolved flag that nobody can ever act on just accumulates forever — and, more seriously,
an automated `supersede`/`split_scope` write that turns out to be *wrong* (Delivery phase 2's
own "medium risk" call-out: "the first time an automated process... writes into
`fact_supersessions`/mutates `fact_context.scopes`") needs a human undo path, not just
visibility. Mirroring the exact shape `spec-licensing.md`'s `GetLicenseStatus` and
`spec-webhook-connector.md`'s container health/admin wrappers already established —
`accounts/` exposes thin management-plane use cases wrapping another module's port, gated by
CASL, surfaced in `packages/admin`:

- `ListConflicts` (read) — wraps a new `indexing/app` read, `ListConflicts`, paged, tenant-scoped,
  returning rows of **every** disposition (`supersede`/`split_scope`/`unresolved`), not only
  unresolved ones — an admin needs to see and potentially revert automated resolutions too, not
  only pending flags. Gated `can('read', 'FactConflict')`, open to any active member — same
  openness as `GetLicenseStatus`, since this is visibility, not a management action.
- `DismissConflict` (write) — wraps the new `indexing/app` write, `DismissConflict` — applies
  only to `disposition = 'unresolved'` rows still `status = 'active'`; marks the row
  `status = 'dismissed'` with an admin-supplied note (a human judgment call that the flagged
  pair isn't really a conflict, or is one that doesn't matter). A dismissed row is excluded from
  the pre-filter's "prior unresolved-conflict flag" signal (it won't be re-flagged on unchanged
  evidence) but the underlying facts are untouched — dismissal never mutates `fact_context`,
  only the flag's own status.
- **`RevertResolution` (write, new)** — wraps a new `indexing/app` write, `RevertResolution` —
  applies only to `disposition = 'supersede'` or `'split_scope'` rows still `status = 'active'`:
  for `supersede`, deletes the `fact_supersessions` edge the resolution created; for
  `split_scope`, restores the affected fact's `scopes` to the `previous_scopes` value snapshotted
  at resolution time (schema below). Marks the row `status = 'reverted'` with an admin-supplied
  note. This is the rollback path Delivery phase 2's own risk flag calls for — without it, a
  wrong automated write to `fact_context`/`fact_supersessions` had no correction mechanism other
  than manually editing the database.
- Both mutations gated `can('dismiss', 'FactConflict')` / `can('revert', 'FactConflict')`,
  admin-only — specific-verb rules matching the existing `invite`/`changeRole`/`remove` pattern
  for `Member` rather than a blanket `manage`, since dismiss and revert are the only two
  mutations this surface needs.

### 8. Cadence — DECIDED (interview): weekly per tenant, configurable

Tighter than `wiki/`'s `ReconcileStructure` (quarterly — structural changes tolerate slower
review deliberately) because this job protects answer *correctness*, and a lingering
contradiction actively degrades every query touching that subject in the meantime. Looser than
daily to bound LLM judgment cost. Configured under `reconciliation/`'s own namespace
(`RECONCILIATION_SWEEP_INTERVAL`, architecture rule 13), same "each module owns its own loop"
shape `spec-modules.md`'s "Background work" section already fixes for the four modules running
periodic work.

### 9. Phasing — DECIDED (interview): all three dispositions ship together

Unlike the phasing this draft initially proposed (supersede + flag-unresolved first, split-scope
deferred), the interview confirmed all three ship in v1 — `NarrowFactScope` is delivered
alongside `FlagConflict`/`DismissConflict` from the start rather than as a follow-up. See
"Delivery phases" below for how the build is still sequenced internally (schema and read paths
before the write paths that depend on them), which is a build-order concern, not a scope cut.

## Schema

Owned by `indexing/` (see decision 5), added to `spec-indexing.md`'s schema alongside
`fact_context`/`fact_supersessions` once this spec is accepted:

```sql
-- Owned by indexing/. An audit log of every ConflictJudge resolution, not only unresolved
-- flags — this is what makes admin reversal (decision 7) possible from one table. Written only
-- via indexing/app's FlagConflict/RecordSupersession-logging/NarrowFactScope-logging/
-- DismissConflict/RevertResolution use cases (reconciliation/ and accounts/ are both callers,
-- never direct writers).
CREATE TABLE fact_conflicts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,          -- +RLS, same pattern as fact_supersessions
  fact_a_id       UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  fact_b_id       UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  disposition     TEXT NOT NULL
                  CHECK (disposition IN ('supersede', 'split_scope', 'unresolved')),
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'dismissed', 'reverted')),
  reasoning       TEXT NOT NULL,          -- ConflictJudge's audit-trail output, verbatim
  previous_scopes JSONB,                  -- disposition = 'split_scope' only: snapshot of the
                                           -- narrowed fact's scopes before narrowing, for revert
  narrowed_fact_id UUID REFERENCES fact_context (id) ON DELETE CASCADE,
                                           -- disposition = 'split_scope' only: WHICH of
                                           -- fact_a_id/fact_b_id previous_scopes belongs to
                                           -- (implementation-necessity addition, 2026-08-06 final
                                           -- verification pass — see migrations/0013's own
                                           -- header comment for the concrete revert-picks-the-
                                           -- wrong-fact bug this closes).
  admin_note      TEXT,                   -- admin-supplied, set on dismiss or revert
  detected_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,            -- set when status leaves 'active'
  -- 'unresolved' rows may move active -> dismissed; 'supersede'/'split_scope' rows may move
  -- active -> reverted; the cross combination (e.g. dismissing a supersede row) is invalid and
  -- rejected in code by DismissConflict/RevertResolution, not by a CHECK (keeps the constraint
  -- simple; the two use cases already gate on disposition per decision 7).
  CHECK (fact_a_id < fact_b_id),          -- canonical ordering; one row per unordered pair
  CHECK (narrowed_fact_id IS NULL OR narrowed_fact_id = fact_a_id OR narrowed_fact_id = fact_b_id)
);

CREATE INDEX idx_fact_conflicts_tenant  ON fact_conflicts (tenant_id);
CREATE INDEX idx_fact_conflicts_fact_a  ON fact_conflicts (fact_a_id);
CREATE INDEX idx_fact_conflicts_fact_b  ON fact_conflicts (fact_b_id);
CREATE INDEX idx_fact_conflicts_active_unresolved ON fact_conflicts (status)
  WHERE status = 'active' AND disposition = 'unresolved';
```

`CHECK (fact_a_id < fact_b_id)` keeps the pair symmetric and unique — unlike
`fact_supersessions`, which is directional (`superseding_id`/`superseded_id`), a conflict has no
inherent direction, so the pair is stored once with a canonical ordering rather than as two
rows or an arbitrary directional pair.

## Ports

Two new ports on `indexing/domain`, per architecture rule 14 (one narrow port per consumer
relationship — `reconciliation/`'s port and `accounts/`'s port are deliberately separate, not
one shared surface):

```typescript
// Owned by indexing/domain. Consumed only by reconciliation/app. Distinct from search/'s
// IndexQuery (spec-search.md explicitly reserves that port to search/'s consumer relationship
// and says reconciliation/ "gets its own separate port ... not methods added" there).
// Amended 2026-11-24 (plan-container-indexing-policy.md Phase 3): every read below excludes facts
// whose chunk/proposition document is stamped `documents.llm_enrichment = false` (per-container
// indexing policy). listFactIds/findConflictCandidates never return them; getFactWithContent
// returns null for them (the sweep already treats null as "skip"). `link` facts resolve to no
// document, hold no free text, and stay visible. Enforced in PgReconciliationSource's SQL, so
// reconciliation/ and ConflictJudge are unchanged and can never be shown flagged content.
interface ReconciliationSource {
  // Seed enumeration — implementation-necessity addition made during delivery (2026-08-06):
  // the sweep needs a way to walk this tenant's fact_context ids to seed
  // findConflictCandidates below; nothing else in this port provided one. Paginated,
  // most-recently-asserted first, same "Bound the work" goal as decision 2.
  listFactIds(req: {
    tenantId: string, limit: number, cursor?: string
  }): Promise<{ items: string[], nextCursor?: string }>

  // Candidate generation (decision 1) — vector-similarity lookup, indexing/'s adapter handles
  // the embedding comparison internally; reconciliation/ never sees a raw vector.
  findConflictCandidates(req: {
    tenantId: string
    factId: string
    limit: number
  }): Promise<{ factId: string, similarity: number, fanIn: number }[]>

  // Fetch full content + context for the LLM judgment call.
  getFactWithContent(req: { tenantId: string, factId: string }): Promise<FactWithContent | null>

  // Disposition: supersede. Reuses the existing write path spec-modules.md's dependency graph
  // already names ("fact_supersessions write port") — given a concrete signature here. Also
  // logs a fact_conflicts row (disposition='supersede', status='active') in the same
  // transaction, so decision 7's admin revert has a record to act on.
  recordSupersession(req: {
    tenantId: string, supersedingId: string, supersededId: string, reasoning: string
  }): Promise<void>

  // Disposition: split_scope (decision 4). Narrow-only — rejects newScopes not a subset of
  // the fact's current scopes; mirrors spec-fact-context.md axis 6's sensitivity narrow-only
  // enforcement. Snapshots the fact's pre-narrowing scopes into the logging fact_conflicts row
  // (previous_scopes) in the same transaction, for decision 7's revert.
  narrowFactScope(req: {
    tenantId: string, factId: string, newScopes: string[], reasoning: string
  }): Promise<void>

  // Disposition: unresolved (decision 4/5). Idempotent on (factAId, factBId) — a re-run that
  // rediscovers the same unresolved pair does not create a duplicate active row.
  flagConflict(req: {
    tenantId: string, factAId: string, factBId: string, reasoning: string
  }): Promise<void>
}

// Owned by indexing/domain. Consumed only by accounts/'s management-plane wrappers
// (decision 7) — separate from ReconciliationSource per rule 14, even though both read/write
// the same table, because the two consumer relationships (a background job vs. a human admin
// action) have different shapes and different failure semantics.
interface ConflictAdmin {
  // Returns every disposition by default (an admin needs to see automated resolutions to
  // decide whether to revert them, not only pending unresolved flags); status/disposition
  // filters are optional narrowing, not the default view.
  listConflicts(req: {
    tenantId: string
    disposition?: 'supersede' | 'split_scope' | 'unresolved'
    status?: 'active' | 'dismissed' | 'reverted'
    limit: number, cursor?: string
  }): Promise<{ items: ConflictSummary[], nextCursor?: string }>

  // disposition = 'unresolved', status = 'active' only (decision 7); rejects otherwise
  // (surfaced to the UI as the "already resolved" 409-shaped error — UX & Design above).
  dismissConflict(req: { tenantId: string, conflictId: string, note: string }): Promise<void>

  // disposition = 'supersede' | 'split_scope', status = 'active' only (decision 7); rejects
  // otherwise. Deletes the fact_supersessions edge, or restores previous_scopes, per
  // disposition — indexing/'s adapter branches on the stored disposition internally.
  revertResolution(req: { tenantId: string, conflictId: string, note: string }): Promise<void>
}

interface ConflictSummary {
  id: string
  factA: { ref: { type: string, id: string }, excerpt: string }
  factB: { ref: { type: string, id: string }, excerpt: string }
  disposition: 'supersede' | 'split_scope' | 'unresolved'
  reasoning: string
  detectedAt: string
  status: 'active' | 'dismissed' | 'reverted'
  resolvedAt: string | null
}
```

## Composition root wiring

Following the shape every other periodic-loop module already uses (`spec-modules.md`,
"Composition root"):

- `reconciliation/`'s own interval-loop, wired onto the same `adapters/scheduler/` driver
  `connectors/runtime/`'s `RunDueSyncs` and `connectors/webhook/`'s `DeliverPushEvents` already
  use, under its own `RECONCILIATION_*` config namespace (architecture rule 13) — sweep
  interval (decision 8), pre-filter threshold (decision 2), and an enable/disable kill switch
  matching `CONNECTORS_WEBHOOK_ENABLED`'s precedent.
- `reconciliation/`'s dependency on `enrichment/`'s new `ConflictJudge` arm (decision 3) — same
  single `enrichment/` implementation instance every other arm is wired to, never a separate
  instantiation.
- `reconciliation/`'s dependency on `indexing/`'s new `ReconciliationSource` port.
- `reconciliation/`'s dependency on `tenancy/`'s `TenantResolver`, for connection routing —
  identical to how `indexing/`'s own RAPTOR/community-detection batch jobs already resolve a
  tenant's `db_target` before acquiring a connection; no new pattern.
- `accounts/`'s new dependency on `indexing/`'s `ConflictAdmin` port, wired the same way its
  existing `WebhookContainerAdmin`/`LicenseStatusProvider` dependencies are.

## Delivery phases

Internal build sequencing (not a scope cut — decision 9 fixed all three dispositions as v1
scope):

1. **Schema + read paths.** `fact_conflicts` table, `ReconciliationSource.findConflictCandidates`/
   `getFactWithContent`, `ConflictAdmin.listConflicts`. No writes yet — nothing changes for a
   user of `search/`/`wiki/`/`mcp-server/` at the end of this phase. **Risk: low** — additive
   schema and read-only ports, same shape as every prior additive migration in this system.
2. **`ConflictJudge` + the three write paths.** The `enrichment/` arm, and
   `recordSupersession`/`narrowFactScope`/`flagConflict`. **Risk: medium** — the first time an
   automated process (as opposed to explicit in-text extraction or a human) writes into
   `fact_supersessions`/mutates `fact_context.scopes`; needs the fixture-based provider contract
   tests `spec-indexing.md`'s testing plan already requires for every `Enricher`-family arm,
   extended to cover judgment quality (known-conflicting fixture pairs, known-agreeing pairs
   that must NOT trigger a write).
3. **The scheduler loop itself**, wiring phases 1–2 into the periodic sweep (decision 8),
   plus the pre-filter (decision 2). **Risk: low** — orchestration over already-tested pieces;
   the interesting risk (judgment quality) was retired in phase 2.
4. **Surfacing** — `IndexQuery`'s `conflictFlag` annotation (decision 6), `mcp-server/`'s
   response field, `accounts/`'s `DismissConflict` + `packages/admin`'s screen (decision 7).
   **Risk: low** — read-through plumbing of data phases 1–3 already produce correctly.
5. **Admin revert.** `ConflictAdmin.revertResolution`, `accounts/`'s wrapper, and the
   `packages/admin` revert action on `supersede`/`split_scope` rows (decision 7). **Risk:
   medium** — the one path that mutates already-committed `fact_supersessions`/`fact_context`
   state a second time (undoing phase 2's write), so it gets the same fixture-based testing
   rigor as phase 2 itself (Testing implications), not folded into phase 4's "already-correct
   plumbing" risk tier.

Priority: phases 1–3 are **must** (the module has no value undetected); phase 4's `mcp-server/`/
`search/` surfacing is **must** (per the problem statement — detection without surfacing doesn't
close the gap); phase 5's revert capability is **must** (Non-functional requirements' rollout/
release-safety expectation — an automated write with no undo path is not release-safe, given
phase 2's own medium-risk call-out); the `packages/admin` dismiss/list *view itself* is
**should** (valuable but the system is still correct — just noisier over time — without a UI for
it, since a flagged pair simply stops being re-judged once the pre-filter's "prior flag" signal
deprioritizes it, even undismissed; the underlying `DismissConflict`/`RevertResolution` ports
being *callable* is what's must-have, not a shipped screen for them).

## Non-functional requirements

- **Cost/performance guardrail.** The pre-filter (decision 2) is the primary cost control;
  additionally, a configurable `RECONCILIATION_MAX_JUDGMENTS_PER_RUN` caps LLM judgment calls
  per tenant per sweep, so a tenant with a sudden spike in same-subject candidates (e.g. a bulk
  re-ingestion) can't produce an unbounded judgment-call burst in one run — excess candidates
  simply wait for the next sweep, ordered by the pre-filter's score. **Default value is an
  assumption pending validation** — no existing spec sizes an equivalent budget to anchor
  against; propose starting at 200 and tuning against real corpus/cost data once phase 3 ships,
  the same "revisit against real data, not before" stance `spec-indexing.md`'s Layer 4 phasing
  already takes for its own cost-sensitive design point.
- **Reliability.** Same-shape guarantee as `wiki/`'s `ReconcileStructure`: idempotent re-runs
  (a rediscovered unresolved pair does not duplicate a `fact_conflicts` row —
  `flagConflict`'s contract above), and a mid-sweep crash leaves already-written
  supersession/scope-narrowing/flag writes intact (each judged pair's write is a single
  transaction, not batched across the whole sweep).
- **Multi-tenancy.** Standard shape, no new pattern: `fact_conflicts` gets `tenant_id` +
  `FORCE ROW LEVEL SECURITY` per `spec-tenancy.md` decision 1; the sweep loop iterates tenants
  the same way `indexing/`'s existing RAPTOR/community-detection batch jobs already do (no
  `spec-tenancy.md` amendment needed — this reuses an existing mechanism, unlike
  `spec-licensing.md`'s reconciliation job, which needed a new `TenantLister` port because it
  operates *before* a tenant has any indexed data to iterate from).
- **Search-path latency.** `conflictFlag` (decision 6) is a stored column populated by a
  single indexed FK join (`idx_fact_conflicts_fact_a`/`_fact_b`) inside `indexing/`'s existing
  `IndexQuery` adapter query, not a separate request or a per-result computed check — the same
  "join an existing indexed table" shape `fact_supersessions`' own hard filter already uses in
  that same query. No new round-trip is added to the `search/`/`mcp-server/` request path.
- **Security and privacy.** `ConflictJudge`'s LLM call (decision 3) receives the full content of
  two already-indexed facts — this sends **no new category of content** to an LLM provider
  beyond what already happens: `enrichment/`'s existing `Enricher` arm already sends the same
  underlying chunk/proposition content (including `confidential`/`restricted`-sensitivity
  content — sensitivity is an *output* of extraction, not an input filter on what extraction
  sees) to the identical `ChatModel`/`InstrumentedChatModel` chokepoint for Layer 2/4 extraction.
  `ConflictJudge` reuses that same trust boundary (self-hosted LM Studio in dev, the
  organization's own Bedrock/Vertex tenancy in prod, per `spec-indexing.md`'s "LLM provider
  abstraction") rather than introducing a new one, so no additional privacy/compliance surface
  is created by this spec. The one new consideration: `fact_conflicts.reasoning` (the judgment's
  audit-trail text) is LLM-generated free text that could echo fact content back — it inherits
  the same `tenant_id` + RLS isolation as every other tenant-scoped table (Schema above), and is
  visible only to that tenant's own members/admins via `ConflictAdmin` (decision 7), so it
  carries no broader exposure than the facts it's about already have. Deletion: `fact_conflicts`
  rows `ON DELETE CASCADE` from `fact_context` (Schema above), so a fact's deletion — including
  any deletion-propagation/right-to-deletion flow `spec-indexing.md`/`spec-connectors.md` already
  define — automatically removes conflict rows referencing it, with no separate cleanup path to
  maintain.

## Observability

Per-sweep metrics, emitted the same way `spec-llm-observability.md` already tracks LLM cost per
call site (this job's LLM calls get a new `CallSite` value, so per-tenant cost is already
queryable there for free — see "Required amendments" below): sweep duration, candidates
generated, candidates above the pre-filter threshold, judgments run, a count per disposition
(`supersede`/`split_scope`/`unresolved`) plus dismissals/reverts, and — for the failure path,
not just the success path — a count of `ConflictJudge` calls that failed/timed out or returned
an output `reconciliation/domain`'s validation rejected (decision 3's "never trusts the LLM
output as already-safe to write"), so a provider-side degradation is visible the same run it
happens, not only inferable later from a missing disposition count.

A growing `unresolved`-and-undismissed backlog is the signal an operator would want alerted on.
Default: alert when a tenant's active-`unresolved` count exceeds **50** or the oldest
active-`unresolved` row's `detected_at` age exceeds **14 days**, whichever fires first —
**an assumption pending validation**, the same "propose a starting default, tune against real
data" stance already applied to `RECONCILIATION_MAX_JUDGMENTS_PER_RUN` above, rather than a
number this draft treats as settled. The mechanism itself (which alerting system, how the
threshold is wired) stays deployment-specific and out of scope, the same way
`spec-webhook-connector.md`'s and `spec-licensing.md`'s alerting mechanisms were — this fixes
only that a default threshold exists to wire *something* to, closing the prior gap where no
number was proposed at all.

## UX & Design

N/A for `reconciliation/` itself — no user-facing surface, transport-less by design (Non-goals).
One adjacent UX surface exists: `packages/admin`'s conflict list/dismiss screen (decision 7).
Fixed here at the same altitude `spec-licensing.md`'s "UX requirements" section already
established for its own admin screen — concrete, checkable requirements, not widget choices:

- **Design system reuse.** Built entirely from existing `KnowHow` components: `ds-table` for the
  conflict list, `ds-modal` + `ds-textarea` for the dismiss-with-note action, `ds-badge` for
  `unresolved`/`dismissed`/`reverted` status (see the reversal capability below), `ds-empty-state`
  for the zero-conflicts case, `ds-skeleton` for the loading state, `ds-alert` for error states.
  No new one-off component is introduced.
- **Primary flow.** Admin or member opens the screen → `ds-table` lists conflicts of every
  disposition (`ds-skeleton` rows while `ListConflicts` is in flight) → each row shows both
  facts' excerpts, `disposition`, `reasoning`, and `detectedAt` → an admin-only action opens a
  `ds-modal` with a required `ds-textarea` note: "Dismiss" for `unresolved` rows, "Revert" for
  `supersede`/`split_scope` rows (mutually exclusive per row, gated on `disposition` — decision
  7) → confirm calls `DismissConflict`/`RevertResolution` → row updates to `ds-badge`
  `dismissed`/`reverted` in place (no full reload) → `ds-toast` confirms success.
- **States.**
  - *Loading* — `ds-skeleton` rows while `ListConflicts` is in flight (same pattern as
    `spec-licensing.md`'s `GetLicenseStatus` display).
  - *Empty* — `ds-empty-state` ("No unresolved conflicts") when the list returns zero rows;
    distinct from the loading state, not a blank table.
  - *Error* — `ds-alert tone="danger"` if `ListConflicts`/`DismissConflict` fails (network error,
    500, expired session), with a retry action — consistent with `packages/admin`'s existing
    screens surfacing fetch failures rather than failing silently.
  - *Success* — the row updates in place to `dismissed` plus a `ds-toast`; no navigation away
    from the screen.
- **Permission-denied.** A non-admin member sees every `ds-table` row (read access, decision 7)
  but the "Dismiss" action is not rendered for them at all — not shown-then-blocked, since CASL's
  `can('dismiss', 'FactConflict')` is already resolved server-side before render and the UI has
  no reason to offer an action it knows will be rejected.
- **Race/already-acted-on.** Dismissing a conflict another admin already dismissed (or one a
  later reconciliation sweep has since re-resolved to `supersede`/`split_scope`, superseding the
  flag) returns a `409`-shaped error from `DismissConflict`; the UI surfaces it via the same error
  state above with a specific message ("already resolved") rather than the generic failure copy,
  and refreshes the row to its current status instead of leaving stale data on screen.
- **Accessibility.** WCAG 2.1 AA, inherited from `packages/ui`'s existing `ds-table`/`ds-modal`/
  `ds-alert`/`ds-empty-state` components rather than requiring new a11y work: keyboard-reachable
  dismiss action and modal controls, focus moves into the modal on open and returns to the
  triggering row on close/confirm, the modal is announced as a dialog to assistive tech, and
  status (`unresolved`/`dismissed`/`reverted`) is encoded by more than `ds-badge` color alone
  (label text, not color-only).
- **Responsive.** Renders at the breakpoints `packages/admin`'s existing screens already support
  — inheritance, not new responsive design work; the table degrades to a stacked-row layout below
  the same breakpoint other `packages/admin` tables already use.
- **Performance as UX.** `ListConflicts` is paged (Ports, above) — the screen never attempts to
  load an entire tenant's conflict backlog at once; pagination controls use the existing
  `ds-pagination` component, same cursor-based pattern `spec-wiki.md`'s and `spec-accounts.md`'s
  other list screens already use.

## Required amendments to other specs — APPLIED (2026-08-06)

Applied following this repo's own convention (`spec-connectors.md`, `spec-tenancy.md`,
`spec-webhook-connector.md` all applied their required amendments at decision time):

1. **`spec-modules.md`** — expand the `reconciliation/` module-list entry from its current
   future/stub description to the decided design (decisions 1–7); add the new dependency-graph
   edges (`reconciliation/ ──uses──▶ indexing/'s ReconciliationSource, enrichment/'s
   ConflictJudge arm, tenancy/'s TenantResolver`; `accounts/ ──uses──▶ indexing/'s
   ConflictAdmin`); no change needed to the "Background work" section (already lists
   `reconciliation/` among the four periodic-work modules).
2. **`spec-indexing.md`** — add the `fact_conflicts` table (Schema above) alongside
   `fact_context`/`fact_supersessions`; add `ReconciliationSource` and `ConflictAdmin` to the
   Ports section.
3. **`spec-search.md`** — add the `conflictFlag` field (decision 6) to `CandidateHit`/
   `DocumentDetail`/`ChunkDetail`/`PropositionDetail`; update the Non-goals line ("`search/`
   only honors `fact_supersessions` via the port's hard filters") to note it also *surfaces*
   (never filters on) the new conflict annotation.
4. **`spec-mcp-server.md`** — pass `conflictFlag` through `knowhow_search`/`knowhow_fetch`
   response shapes.
5. **`spec-accounts.md`** — add `ConflictAdmin` to the dependency list; add
   `can('read', 'FactConflict')` / `can('dismiss', 'FactConflict')` / `can('revert',
   'FactConflict')` to the CASL authorization model; add `ListConflicts`/`DismissConflict`/
   `RevertResolution` to the management-plane use cases and `adapters/http` routes, following
   the existing `WebhookContainerAdmin` wrapper pattern.
6. **`spec-llm-observability.md`** — add `'reconciliation_conflict_judgment'` to the `CallSite`
   union; update the "single implementation ... three arms" wording (appears at the top of the
   spec and in the `CallSite` comment) to four arms, naming `ConflictJudge`.
7. **`spec-tenancy.md`** — no amendment needed (Non-functional requirements above explains why).
8. **`spec-wiki.md`** — no amendment required for this spec to ship; a forward pointer only
   (decision 6) for how a synthesized page might eventually represent a `conflictFlag`.

## Testing implications (per `docs/rules/rule-testing.md`)

Pyramid shape, mirroring how `spec-indexing.md`'s Enricher-family arms and
`spec-webhook-connector.md`'s mutation paths are tested:

- **Unit (majority).** `reconciliation/domain`'s disposition-validation logic (rejects a
  `ConflictJudgment` whose shape doesn't match its declared `disposition`); the pre-filter
  scoring function (decision 2) against fixed inputs; `NarrowFactScope`'s narrow-only rejection
  logic; `fact_conflicts` idempotency (`flagConflict` called twice for the same pair writes one
  row); `DismissConflict`/`RevertResolution`'s disposition-gating logic (rejects dismissing a
  `supersede` row, rejects reverting an already-`reverted` row); the CASL rules for
  `FactConflict` read/dismiss/revert. `packages/admin`'s component-level behavior (loading/
  empty/error/success state rendering, permission-denied action hiding — UX & Design above)
  is unit-tested the same way this project's other `packages/admin` screens already are, per
  `packages/ui`'s own component conventions — not a new testing pattern.
- **Integration (few, one per adapter).** `ReconciliationSource`'s Postgres adapter against a
  real database — including Phase 1's own read-only slice on its own (`findConflictCandidates`/
  `getFactWithContent` return correct data, `listConflicts` returns an empty page, zero writes
  occur — acceptance criterion 1), before any write path exists to test against; candidate
  similarity query, supersession/scope-narrow/flag writes, RLS enforcement on `fact_conflicts`;
  `ConflictAdmin`'s Postgres adapter for `revertResolution`
  against a real database (asserting the `fact_supersessions` edge is actually deleted, or
  `scopes` actually restored from `previous_scopes`); `ConflictJudge`'s provider-contract tests
  — fixture fact pairs with known-correct dispositions (a clear supersession, a clear
  scope-split, a genuinely-ambiguous pair that must resolve `unresolved`, and a non-conflicting
  pair that must produce no write at all), asserted per LLM provider the same way
  `spec-indexing.md`'s existing Enricher fixtures are.
- **E2E (fewest).** Two: (1) seed two contradicting facts for a tenant, run a sweep, assert the
  correct disposition lands and (for the `unresolved` case) that a subsequent `knowhow_search`
  call returns both facts with `conflictFlag` populated — proving the full detect → judge →
  write → surface path, the same "one real path exercised end to end" shape
  `spec-webhook-connector.md`'s one justified E2E already established; (2) seed a `supersede`
  resolution, revert it via `ConflictAdmin`, assert the `fact_supersessions` edge is gone and
  the previously-superseded fact is retrievable again — the one path phase 5's risk tag
  (Delivery phases) specifically calls for end-to-end proof of, not just a unit-level check that
  the rejection logic works.
- **No sleep-based waits** for the sweep loop in tests — drive it synchronously, same rule
  `spec-indexing.md` already states for RAPTOR/community-detection batch jobs.

## Behavioral acceptance criteria

Each row names the Delivery phase it gates and the lowest pyramid level that can verify it
(per `docs/rules/rule-testing.md` — see Testing implications), so a planning agent can assign
each criterion to a phase and a test level without cross-referencing by content:

| # | Criterion | Phase | Pyramid level |
|---|---|---|---|
| 1 | Given a tenant with existing fact pairs, `ReconciliationSource.findConflictCandidates`/`getFactWithContent` return correct candidate/content data and `ConflictAdmin.listConflicts` returns an empty page (no conflicts logged yet) — all read-only, with zero writes to `fact_supersessions`/`fact_context`/`fact_conflicts` occurring. This is Phase 1's own "done" condition, checkable independently of any later phase. | 1 | Integration (`ReconciliationSource`/`ConflictAdmin` Postgres adapters, real DB) |
| 2 | Given two same-subject facts with no existing supersession edge, whose content genuinely contradicts with no time ordering, a sweep flags them `unresolved` (not silently ranked or picked). | 2 | Integration (`ConflictJudge` provider-contract fixture) |
| 3 | Given the same setup but one fact's content is clearly obsolete relative to the other, a sweep writes a `fact_supersessions` edge with `detected_by = 'reconciliation'`, and the superseded fact is subsequently excluded from default search results per the existing supersession hard filter. | 2 | Integration (`ConflictJudge` fixture) + E2E #1 (full path) |
| 4 | Given two facts that are both true under different scopes, a sweep narrows the older fact's `scopes` to exclude the new fact's scope, and both facts remain retrievable within their own scope afterward. | 2 | Integration (`ConflictJudge` fixture) |
| 5 | A `NarrowFactScope` call that would widen (not narrow) a fact's scopes is rejected. | 2 | Unit (`reconciliation/domain` validation) |
| 6 | Re-running a sweep against unchanged data does not duplicate `fact_conflicts` rows or re-flag a dismissed pair. | 2–3 | Unit (idempotency logic) + Integration (Postgres adapter) |
| 7 | A `knowhow_search` call whose results include a fact with an unresolved conflict returns a populated `conflictFlag`, joined from the existing `fact_conflicts` FK index with no added round-trip (Non-functional requirements' "Search-path latency"); a fact with no conflict returns `null`. | 4 | Integration (`IndexQuery` adapter) |
| 8 | A tenant admin can list conflicts of every disposition and dismiss an `unresolved` one with a note; a non-admin member can list but sees no dismiss/revert action rendered (UX & Design, "Permission-denied"). | 4 | Unit (CASL rules, component permission rendering) |
| 9 | Dismissing an already-dismissed conflict, or one a later sweep has since resolved to `supersede`/`split_scope`, is rejected with an "already resolved" error and the UI refreshes the row rather than leaving stale data (UX & Design, "Race/already-acted-on"). | 4 | Unit (`DismissConflict` disposition-gating) |
| 10 | A tenant admin can revert an active `supersede` resolution: the `fact_supersessions` edge is deleted and the previously-superseded fact becomes retrievable again. | 5 | E2E #2 (full revert path) |
| 11 | A tenant admin can revert an active `split_scope` resolution: the affected fact's `scopes` is restored to its `previous_scopes` snapshot. | 5 | Integration (`ConflictAdmin` Postgres adapter) |
| 12 | Reverting an already-reverted or `dismissed`-disposition-mismatched row is rejected (`RevertResolution` only accepts `supersede`/`split_scope` rows still `status = 'active'`). | 5 | Unit (`RevertResolution` disposition-gating) |
| 13 | A sweep never issues more than `RECONCILIATION_MAX_JUDGMENTS_PER_RUN` LLM judgment calls for one tenant in one run. | 3 | Integration (scheduler + pre-filter, real DB) |
| 14 | Disabling `reconciliation/` via its kill switch stops new sweeps but leaves all previously-written supersessions/scope-narrowings/flags in place and fully queryable, including via `ConflictAdmin` for revert. | 3 | Integration (composition-root wiring) |

## Decision log

| Decision | Status | Source |
|---|---|---|
| Three-disposition taxonomy (supersede / split-scope / flag-unresolved), never a fourth | Decided | `spec-fact-context.md` axis 5 |
| `reconciliation/` writes only through `indexing/`'s ports, owns zero tables | Decided | architecture rule 11; `spec-modules.md` dependency graph |
| Candidate generation reuses existing embeddings, no new dependency on `embedding/` | Decided (this draft, from precedent) | Design decision 1 |
| Pre-filter signals (age, trust tier, fan-in, prior flag), no LLM call | Decided | `spec-fact-context.md` axis 5 |
| Fourth `enrichment/` arm, `ConflictJudge` | **Assumption pending validation** — strong precedent (rule 14, three sibling arms), but a genuinely new decision this draft proposes | Design decision 3 |
| `fact_conflicts` new table, owned by `indexing/` | **Assumption pending validation** — no existing schema anticipates this table; shape follows `fact_supersessions`' precedent closely | Design decision 5 |
| Conflict surfaced as an annotation, not a ranking multiplier | Decided (derived) | `spec-fact-context.md` axis 5's "correct answer... never silently ranked away" |
| Admin visibility + dismiss screen included in v1 | Decided (interview) | User confirmation, 2026-08-06 |
| All three dispositions ship together in v1 (no phased disposition cut) | Decided (interview) | User confirmation, 2026-08-06 |
| Weekly, configurable sweep cadence | Decided (interview) | User confirmation, 2026-08-06 |
| PRD owner: Andy Beak | Decided (interview) | User confirmation, 2026-08-06 |
| Admin revert capability for automated `supersede`/`split_scope` writes, `fact_conflicts` broadened into a full resolution audit log (not unresolved-only) | **Assumption pending validation** — this draft's own response to the review-flagged rollout-safety gap (no undo path for an automated write); not separately interview-confirmed | Design decision 7; Delivery phase 5 |
| `ConflictJudge` reuses `enrichment/`'s existing LLM trust boundary; no new privacy/compliance surface | Decided (derived) | Non-functional requirements, "Security and privacy" — same reasoning `spec-indexing.md`'s existing Enricher arms already rely on |
| `RECONCILIATION_MAX_JUDGMENTS_PER_RUN` default value (200) | **Assumption pending validation** — no sizing data exists yet | Non-functional requirements |
| `ReconciliationSource.listFactIds` added (implementation necessity, 2026-08-06) | Decided (derived) — the original port sketch named only `findConflictCandidates`/`getFactWithContent` as reads, with no way to seed the former; added as a third, paginated read, same shape as every other cursor-paged list in this system | Ports; applied to `spec-indexing.md`'s copy of the same interface |
| `ReconciliationSource.narrowFactScope` widened with `peerFactId` (implementation necessity, 2026-08-06 final verification pass) | Decided (derived) — the original signature (`tenantId, factId, newScopes, reasoning`) could update `fact_context.scopes` but could never legally write the paired `fact_conflicts` logging row (`fact_a_id`/`fact_b_id` both `NOT NULL`) that `ConflictAdmin.revertResolution`'s `split_scope` branch depends on, silently breaking Delivery phase 5/acceptance criterion 11 for every split_scope write; `reconciliation/app` already has both facts of the judged pair in hand, so the widening costs the caller nothing | Ports; applied to `spec-indexing.md`'s copy of the same interface |
| `fact_conflicts.narrowed_fact_id` added (implementation necessity, 2026-08-06 final verification pass) | Decided (derived) — `RevertResolution`'s split_scope branch originally disambiguated "which fact does `previous_scopes` belong to" by comparing each fact's CURRENT scopes against the snapshot and picking whichever differed; verified WRONG via a real narrow-then-revert round trip (the untouched peer fact's own current scopes almost always differ too, since `previous_scopes` is specific to the narrowed fact alone) — could silently restore the wrong fact's scopes. `narrowed_fact_id` records the answer directly at write time instead of re-deriving it unreliably at revert time | Schema; Ports (`ReconciliationSource.narrowFactScope`'s adapter now writes it); applied to `spec-indexing.md`'s copy of the same schema |
| Backlog-alerting threshold (50 active-unresolved, or 14 days oldest-age, whichever first) | **Assumption pending validation** — no sizing data exists yet, same status as the judgments-per-run default | Observability |

## Open questions

- **`RECONCILIATION_MAX_JUDGMENTS_PER_RUN`, `RECONCILIATION_SWEEP_INTERVAL`, and the
  backlog-alerting threshold's exact default values** (200 judgments/run, weekly, 50
  active-unresolved-or-14-days-oldest respectively) all need validation against real corpus
  size/cost data once phases 1–2 are implementable against real tenant data — flagged, not
  blocking acceptance of this draft. The alerting *mechanism* itself stays deployment-specific
  (Observability); only the threshold number is this spec's to propose.
- **`spec-wiki.md`'s eventual visual treatment** of a `conflictFlag` on a synthesized page is
  explicitly deferred to that spec, not this one (decision 6).
- **The admin revert capability (decision 7, Delivery phase 5)** was added during this draft's
  own review pass in response to a flagged rollout-safety gap, not separately confirmed with
  the PRD owner the way the interview-sourced decisions above were — worth a explicit nod before
  acceptance, even though it follows directly from phase 2's own stated risk.

## Prior art

Operationally modeled on `indexing/`'s own RAPTOR (Layer 3) and GraphRAG community-detection
(Layer 4) background batch jobs (`spec-indexing.md`) — same "periodic batch job, no
sleep-based waits in tests, bounded cost, own scheduling loop" shape — and on `wiki/`'s
`ReconcileStructure` (`spec-wiki.md`) for the specific pattern of a cheap deterministic
pre-filter bounding an expensive judgment step against a growing corpus, and for the
list/dismiss admin-visibility shape reused here for the same underlying reason: automated
detection of a change a human should be able to see and, if wrong, override.

## Changelog

- 2026-08-06 — Initial draft.
- 2026-08-06 — Revised after first `prd-review` pass: added owner; broadened `fact_conflicts`
  into a full resolution audit log and added an admin revert capability (decision 7, Delivery
  phase 5, new acceptance criteria 9–11) to close a rollout-safety gap; added a full "UX & Design"
  section for the admin screen (flows, states, permission-denied, race handling, accessibility,
  responsive, performance-as-UX); added a "Security and privacy" and "Search-path latency"
  subsection to Non-functional requirements; added Phase/Pyramid-level columns to the Behavioral
  acceptance criteria table.
- 2026-08-06 — Revised after second `prd-review` pass: added a default alerting threshold
  (assumption pending validation) and an LLM-call-failure metric to Observability, closing the
  prior "no alerting proposed" gap; added acceptance criterion 1 covering Phase 1's own
  read-only "done" condition (previously the acceptance-criteria table had no row for Phase 1),
  renumbering criteria 2–14 accordingly.
- 2026-08-06 — Status moved to decided; all eight "Required amendments to other specs" applied
  to their target files; implementation started per "Delivery phases."
- 2026-11-24 — Amended (`docs/plans/plan-container-indexing-policy.md` Phase 3): `ReconciliationSource`
  excludes facts whose chunk/proposition document is stamped `llm_enrichment = false` (per-container
  indexing policy). `listFactIds` and `findConflictCandidates` never return them and
  `getFactWithContent` returns `null`, so `ConflictJudge` is never shown a flagged container's
  content. `reconciliation/` itself is unchanged; the filter lives in `PgReconciliationSource`.
  A first-page `excludedByPolicy` count is logged per sweep.
