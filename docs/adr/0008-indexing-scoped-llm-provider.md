# 0008. Indexing gets its own `LLM_PROVIDER` selector

## Status

Accepted

## Context

Today there is exactly **one** `LLM_PROVIDER` selector and one `LlmEnricher` instance shared by
indexing's use of `enrichment/`'s `Enricher` port, search's `QueryRewriter`/`AnswerSynthesizer`,
wiki's `PageSynthesizer`, and reconciliation's `ConflictJudge` (`apps/server/src/main.ts` d.5,
`const enricher = new LlmEnricher(chatModel)`). This is a **documented invariant**, not an
oversight — stated three separate times in comments across this codebase:

- `apps/server/src/config/wiki.config.ts`'s header comment: "wiki/'s page synthesis reuses the
  SAME `enrichment/` LlmEnricher instance ... duplicating `LLM_PROVIDER` here would violate that,
  not honor it."
- `apps/server/src/main.ts`'s reconciliation wiring comment: "the SAME `enricher` instance from
  d.5 is ... the SAME single enrichment/ implementation instance every other arm is wired to,
  never a separate instantiation" (quoting `spec-reconciliation.md`'s "Composition root wiring").
- Two further "the SAME `enricher`/`embedder` instances" comments in `main.ts`, at the RAPTOR
  batch-job construction site (`grep -n "the SAME" apps/server/src/main.ts`, ~L1605, in the
  `BuildRaptorTree` wiring block) and the community-detection construction site
  (`DetectCommunities`, ~L2138), both explaining that `summarizeCluster`/community summarization
  are "simply a new consumer of the already-wired `Enricher` -> `InstrumentedChatModel` path,"
  not a separately instantiated one. `DocumentIngestService`'s own construction site (~L1591)
  carries no such comment today, but relies on the same shared `enricher` value.

Feihoa, a newly-onboarded queued inference provider, is being onboarded as a fourth
`RawChatModel` adapter alongside `lm-studio`/`bedrock`/`vertex`. Its inference is queued and its
documentation gives no wait-time SLA — only "honor `Retry-After`, reuse the same
`Idempotency-Key`." Whether it is safe to route any of the four consumers above through Feihoa
depends entirely on what happens when a call to it is slow, and that is different for each
consumer.

**Two genuinely distinct degrade mechanisms already exist in this codebase, and conflating them
would be a mistake:**

1. **Per-layer graceful degradation** (`packages/indexing/src/app/ingest-pipeline.ts`,
   `spec-indexing.md`'s "Failure handling": "layers are additive, never blocking"). A failed
   `enrichChunk`/`extractPropositions`/`extractEntities` call is caught at each call site and the
   document is still indexed, just without that layer's contribution. This is correct,
   intentional, pre-existing behavior for indexing's three enrichment consumers
   (`DocumentIngestService`, `BuildRaptorTree`, `DetectCommunities`) — a slow or failing Feihoa
   call degrades enrichment quality for that one chunk/cluster, never blocks ingestion itself.
2. **The webhook push-drain path's transient-failure quarantine**
   (`packages/connectors/webhook/.../deliver-push-events.ts`). This one genuinely parks and
   retries a failed `indexDocument` call after a transient failure. It only covers webhook
   ingestion (`connectors/webhook/`'s `DeliverPushEvents`), not the regular connector-sync path.

Mechanism 1 is the one that actually applies to indexing's enrichment calls — it is what makes
routing indexing's three enrichment consumers to a slower, less-proven provider tolerable.
Mechanism 2 does not apply here at all; it is a different subsystem protecting a different
failure mode (delivery, not enrichment).

The regular connector-sync path (`packages/connectors/runtime/.../sync-container.ts`'s
`deliverPageEvents`) is a third, distinct shape again: it processes each page's documents
sequentially in a `for` loop, `await`ing `indexDocument` one at a time, catching failures
per-event and moving on — it never reaches mechanism 2's quarantine ceiling. A slow, queued
Feihoa call in this path blocks that one sync tick for however long the call takes, once per
document, for every document in the batch, sequentially. This is a real operational consequence
of routing a queued provider into indexing's enrichment path, not eliminated by either degrade
mechanism above — it is bounded instead by a wait ceiling (see Consequences).

Wiki's `GetPage`/Ask and search's HyDE/`SynthesizeAnswer` are the opposite case entirely: they
hold open a live HTTP request with no timeout anywhere upstream (no Node server timeout override,
no reverse-proxy timeout in either the dev or Ansible-managed configuration). Routing either of
them through a queued provider with no wait-time SLA would simply hang a real user's request,
with no degrade path at all — neither mechanism 1 nor mechanism 2 protects a live synchronous
HTTP handler.

None of this repo's existing ADRs (0001–0007) cover a config-routing/instance-splitting runtime
decision of this shape. This decision explicitly reverses an invariant stated three separate
times in comments across `main.ts`/`wiki.config.ts` — exactly the kind of hard-to-reverse,
cross-cutting call worth a durable, dedicated record.

## Decision

**Indexing gets its own `INDEXING_LLM_PROVIDER` selector, owned by `indexing/`'s own
configuration namespace (`apps/server/src/config/indexing.config.ts`), and its own `LlmEnricher`
instance**, used only by indexing's three background enrichment consumers:
`DocumentIngestService`, `BuildRaptorTree`, and `DetectCommunities`.

- `INDEXING_LLM_PROVIDER` lives in `indexing.config.ts` alongside `indexing/`'s other
  `INDEXING_*` knobs (`INDEXING_RECURRING_WINDOWS`, `INDEXING_RAPTOR_*`) — never added to
  `llm-provider.config.ts`'s own `LlmProviderConfig`, per architecture rule 13 ("configure each
  module independently ... never commingled with another module's config"). `llm-provider/`
  stays entirely ignorant of "indexing" as a concept; it only knows about provider adapters.
- When unset, `INDEXING_LLM_PROVIDER` defaults to whatever `LLM_PROVIDER` resolves to, so no
  existing deployment's behavior changes until an operator opts in explicitly.
- **search/, wiki/, and reconciliation/ are unaffected.** They keep sharing the existing
  `LLM_PROVIDER` selector and the single, original `LlmEnricher` instance wired at `main.ts`'s
  d.5 — `queryRewriter`, `answerSynthesizer`, `pageSynthesizer`, and `conflictJudge` all continue
  to reference that one instance, exactly as documented in the three "the SAME instance" comments
  cited above (which are updated in place to describe the new reality, rather than deleted, so
  the invariant they state — a single shared instance for those four consumers — stays accurate
  going forward).
- This makes it safe to route indexing's enrichment calls to Feihoa (or any future queued/slow
  provider) without ever exposing wiki's or search's request-bound calls to the same queue delay
  — the two consumer groups are now wired to genuinely separate `RawChatModel`/`InstrumentedChatModel`/`LlmEnricher`
  instances, selectable independently.

## Consequences

- **Two-instance wiring cost.** Indexing's three consumers now record usage through a second
  `InstrumentedChatModel` instance, distinct from the one search/wiki/reconciliation use — so
  `llm-usage`'s ledger gets two separate rows per logically-identical call pattern, distinguishable
  only by which `LlmEnricher` instance made the call, even when `INDEXING_LLM_PROVIDER` is unset
  or set to the same value as `LLM_PROVIDER`. This is deliberate, not a bug: per-consumer usage
  attribution in the ledger is arguably a benefit in its own right, and constructing a second,
  boot-time-cheap object unconditionally is simpler and less error-prone than an
  identity-comparison short-circuit that tries to reuse the original instance only when the two
  configured providers happen to match.
- **Short default wait-ceiling tradeoff.** Because `sync-container.ts`'s regular connector-sync
  path processes each page's documents sequentially, any per-call wait ceiling placed on a queued
  provider (e.g. Feihoa's queue-wait ceiling) is paid once per slow document, potentially many
  times over the course of one sync sweep — not once per sync tick. This pushes toward a
  deliberately short default (on the order of minutes, not the much longer ceiling a
  first-pass design might otherwise pick), overridable per-deployment via env var, accepting
  slower sync cadence as the cost of tolerating longer queue waits. This tradeoff is a direct
  consequence of choosing not to redesign `sync-container.ts`'s sequential-per-document
  processing as part of this decision — that redesign is a bigger, separate change, out of scope
  here.
- **Reconciliation is a candidate for the same treatment, not included here.** Reconciliation's
  `ConflictJudge` is also scheduler-driven and would be equally safe to route to a queued
  provider by the same reasoning above (mechanism 1's sibling reasoning doesn't even apply — it
  has no per-item degrade-and-continue path of its own, but it is background-only, same as
  indexing). This decision scopes the split to indexing only, per the user's explicit direction;
  extending the same `*_LLM_PROVIDER` pattern to reconciliation later is a small, independent
  follow-up (one more instance-selection line at the composition root), not a reason to widen
  this ADR's scope now.
