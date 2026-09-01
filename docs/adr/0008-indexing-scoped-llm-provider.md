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

## Amended (2026-08-31)

`docs/plans/plan-update-feihoa.md` (its "Why this plan exists" section) reports what live testing
against the real Feihoa account surfaced after this ADR was written, and what
`https://feihoa.com/docs` — the only documentation that exists for the service, sparse but
authoritative where it says anything — confirms with real citations. In order:

1. A direct `curl` with `stream: true` against the real account returned HTTP `200` in `0.39s`,
   then delivered only ~1KB over the next 200+ seconds with no completion — a fast response
   start followed by a body that trickles or hangs for a very long time. Reproduced consistently,
   not a network fluke.
2. Our own non-streaming adapter, hitting the same account, sometimes got back `200` with a body
   that failed `isChatCompletionResponse` — `"response body was not a chat-completion shape
   (status 200, 1162 bytes)"`. Leading theory (not yet directly confirmed): our request never
   sent a `stream` field at all, and Feihoa may default to streaming when it's omitted — a client
   that only understands single-shot JSON can end up receiving an SSE frame stream it can't
   parse.
3. Both `curl` and our own server independently hit the same account-level condition, surfaced
   inconsistently as `409 Conflict` *and* `429` with an identical JSON body:
   `{"error":{"message":"Your current generation is still running. Please wait for it to finish
   before scheduling the next request.","type":"rate_limit_error","param":null,
   "code":"account_concurrency_limit"}}`. Aborting a request client-side does not cancel the
   generation server-side.
4. Reading `https://feihoa.com/docs` directly confirms and reframes all of the above with real
   citations, not inference:
   - *"Keep one request in flight per account. A second returns 429 `account_concurrency_limit`;
     retry after the current generation finishes."* — the concurrency-limit behavior from finding
     3 above is documented, stated Feihoa behavior, not a bug on Feihoa's side. `409` is not
     mentioned anywhere in the docs; it appears to be an undocumented alternate status Feihoa uses
     for the identical condition.
   - *"Streaming is built in."* Nothing forbids `stream: false`, but nothing documents its
     response shape either — finding 2 above is the observed consequence of that gap.
   - Guidance for long-running generations: **allow at least 30 minutes overall**, with a
     **30-second** figure given for chunk delivery.

**Correction to this ADR's "Short default wait-ceiling tradeoff" consequence.** That bullet
reasoned toward "a deliberately short default (on the order of minutes, not the much longer
ceiling a first-pass design might otherwise pick)" as a virtue of choosing a short wait ceiling.
That reasoning is now known to be wrong. Feihoa's own docs (finding 4 above) say to plan for **up
to 30 minutes as the normal case for a single call**, not a worst case reserved for rare
degraded conditions — so a "few minutes" ceiling was never actually compatible with the service
this ADR was choosing to route indexing's enrichment calls to. This makes the
`sync-container.ts` sequential-blocking consequence this same bullet already named **more severe
than originally reasoned**: a slow document now plausibly costs tens of minutes of a sync tick,
not a few minutes, since the ceiling has to be raised to match the documented normal case rather
than shortened to bound it. As with the original bullet, redesigning `sync-container.ts`'s
sequential-per-document processing to absorb this remains explicitly **out of scope** here — this
amendment corrects the reasoning and its stated consequence, it does not reopen that redesign
question. (`docs/plans/plan-update-feihoa.md` Phase 3 raises `FEIHOA_MAX_QUEUE_WAIT_MS`'s default
accordingly.)

**Correction to this ADR's Context section's characterization of the concurrency-limit
behavior.** Context originally described Feihoa's inference as queued with documentation that
"gives no wait-time SLA — only 'honor `Retry-After`, reuse the same `Idempotency-Key`.'" The
`429`/`409` `account_concurrency_limit` behavior — one generation in flight per account at a
time, a second concurrent request rejected, client-side abort not canceling the server-side
generation — was, at the time this ADR was written, inferred from live evidence (repeated
requests colliding against the real account) rather than confirmed by any documentation. Finding
4 above changes that: it is now Feihoa's own stated, documented behavior (*"Keep one request in
flight per account. A second returns 429 `account_concurrency_limit`; retry after the current
generation finishes."*), not this project's best guess from observed evidence. The underlying
behavior is unchanged; only its epistemic status is — worth recording precisely since the
decision above was made and shipped before this confirmation existed.

## Amended (2026-09-01) — client-side concurrency gate added inside `FeihoaChatModel`

Root-cause follow-up to a starvation/retry-storm risk this ADR's own wiring created but never
closed. `RunDueSyncs`'s old sequential `for` loop (removed in commit `e841291`, for an unrelated
starvation fix) had been *accidentally* serializing demand against the account-level
`account_concurrency_limit` documented in the amendment above: indexing's three enrichment
consumers (`DocumentIngestService`, `BuildRaptorTree`, `DetectCommunities`) share exactly one
`indexingEnricher`/`indexingChatModel`/`indexingRawChatModel` chain (`apps/server/src/main.ts`,
this ADR's "Decision" — one `LlmEnricher` instance, one `INDEXING_LLM_PROVIDER` selector), so as
long as only one call could be in flight at a time process-wide, that one shared instance never
actually needed to enforce single-flight itself. Once the accidental serialization was removed,
these three consumers can genuinely fire concurrently, and a second call collides with the first
against Feihoa's single per-account concurrency slot — surfacing as a `409`/`429
account_concurrency_limit`, retried every `DEFAULT_RETRY_AFTER_MS` (5s) against a queue-wait
ceiling now raised to 35 minutes by the amendment above, i.e. a genuine retry-storm risk, not
just wasted requests.

**Fix:** `packages/llm-provider/src/chat-model/feihoa.ts`'s `FeihoaChatModel` now enforces size-1
concurrency on itself — a simple async-mutex promise chain (`mutexTail`) wrapping `generateRaw` —
rather than this being solved at `main.ts`'s composition root. This was possible, and preferable
to a `main.ts`-level semaphore, because verification confirmed the wiring this ADR's "Decision"
already describes: `main.ts` constructs exactly ONE `FeihoaChatModel` instance for indexing (via
`selectRawChatModel` at the `indexingRawChatModel` call site), and all three consumers share that
one instance through the one `indexingEnricher` chain — not three separately-constructed
instances with matching config. A gate scoped to "one shared instance, one call at a time" is
therefore both correct and simpler than composition-root wiring (no new port, no cross-cutting
semaphore object threaded through `main.ts` past what already exists) — consistent with
architecture rule 5 ("wire dependencies at the edge") not being violated here, since nothing
outside `FeihoaChatModel`'s own adapter needs to know the gate exists; it's an internal
implementation detail of honoring the port contract Feihoa's transport actually requires. If a
future consumer ever constructs a SEPARATE `FeihoaChatModel` instance against the same account,
this gate would not protect it — that would need the `main.ts`-level semaphore alternative
instead, not a re-litigation of this fix.

## Amended (2026-09-01) — `INDEXING_LLM_PROVIDER=feihoa` reverted; unset in dev

The same investigation that produced the amendment above also root-caused a distinct,
non-transport failure class: Layer 4's `extractEntities` was repeatedly throwing
shape-validation errors on closed-enum fields (`epistemicStatus`, `entity.type`, `sensitivity` —
`packages/enrichment/src/adapters/llm/layer4-entity-extraction.ts`, schema/prompt unchanged since
the repo's initial commit). Root cause: `INDEXING_LLM_PROVIDER=feihoa` (set live in Doppler by
`d5e948a`, the commit that introduced this selector) was routing all three enrichment consumers
to Feihoa's hosted `Qwen3.8-27B-Uncensored` model, which does not reliably follow closed-enum
instructions — the same pattern recurred across multiple independent enum-typed fields in the
same prompt.

Fixing the resulting diagnosability gap (every closed-enum shape error now logs the actual
offending value, bounded/truncated) shipped regardless of what happened next, and is unaffected
by this amendment.

**What changed the decision:** while assessing whether the model-quality issue alone was worth
tolerating (mechanism 1's per-layer graceful degradation — see Context above — would have made it
tolerable on its own), a separate and more serious question came up: `INDEXING_LLM_PROVIDER=feihoa`
means every one of indexing's three enrichment consumers sends **raw chunk content** to Feihoa's
hosted inference as part of the enrichment prompts (Layer 1's summary/questions, Layer 2's
propositions, Layer 4's entities/relationships all embed the actual chunk text, not a derived
representation). That includes the `code` connector's chunks — confirmed directly from this
investigation's own evidence, real PHP source from the `local/justpark` backfill (10,144 files,
effectively the whole repo by the time this was caught) — and the `confluence` connector's chunks
(internal business documents). `feihoa.com/docs`, the only documentation found for this service
(see the 2026-08-31 amendment above), says nothing about data retention or training use — it is
"sparse but authoritative where it says anything," and what it says is entirely about
streaming/concurrency transport behavior, not data handling. No confirmation exists, in either
direction, of what Feihoa's operator does with received request content.

**Decision: `INDEXING_LLM_PROVIDER` is unset in the `dev` Doppler config as of this date**,
restoring the Decision section's documented default (indexing mirrors `LLM_PROVIDER`, currently
`lm-studio` — a locally-hosted model, nothing leaves the network). This is a precautionary
reversal, not a confirmed-bad-vendor finding: it was made without verifying Feihoa's actual
retention/training policy one way or the other, because routing an entire private codebase and
internal wiki through a third party by default is not a call to leave standing on an unconfirmed
assumption. All of the transport robustness work in the amendment above (content-vs-raw byte cap,
concurrency gate, chunk-gap timeout margin) remains in place and correct — it's about honoring
Feihoa's transport contract correctly whenever it *is* used, independent of whether indexing is
currently routed to it.

**To re-enable `INDEXING_LLM_PROVIDER=feihoa`:** first confirm Feihoa's data retention/training
policy (a vendor/contract question, not one this codebase can answer) is compatible with sending
proprietary source code and internal documentation through it. The model-quality question
(closed-enum instruction-following) is now separately diagnosable via the logging fix above and
would still need its own judgment call at that point — unrelated to, and not blocking, the data-
handling question this amendment is actually about.

## Amended (2026-09-01) — lm-studio concurrency gate added; cross-instance gap documented

Follow-up investigation prompted by the reversal above: with `INDEXING_LLM_PROVIDER` unset,
indexing's three enrichment consumers now fall back to `LLM_PROVIDER`'s value (`lm-studio` in
dev) — the SAME physical local model server (`LLM_BASE_URL`) that search's `QueryRewriter`/
`AnswerSynthesizer`, wiki's `PageSynthesizer`, and reconciliation's `ConflictJudge` already use
through the general instance. This ADR's "Decision" already establishes that indexing and the
general consumers get two SEPARATE `LlmEnricher`/`InstrumentedChatModel`/`RawChatModel`
instances — re-verified true in the current wiring (`apps/server/src/main.ts`'s `rawChatModel`
at ~L1513 vs. `indexingRawChatModel` at ~L1558, both constructed via `selectRawChatModel` off the
same `llmProviderConfig.lmStudio` sub-block, i.e. the same `LLM_BASE_URL`/`LLM_MODEL`). Neither
instance coordinated with the other, or with itself, in any way before this amendment.

**Gap found, same shape as the Feihoa concurrency-limit fix above, different underlying cause.**
`RunDueSyncs`'s per-container/per-source `Promise.all` fan-out (commit `e841291`) plus
`RaptorScheduler` and `CommunityDetectionScheduler` running on their own independent
`IntervalScheduler` ticks (verified: three separate scheduler wiring sites in `main.ts`, none
serializing against the others) mean indexing's three consumers
(`DocumentIngestService`/`BuildRaptorTree`/`DetectCommunities`) can genuinely fire concurrently
against the ONE shared `indexingRawChatModel` instance. Unlike Feihoa, `lm-studio.ts` had (and
still has) NO retry of any kind — `InstrumentedChatModel.generateJSON` never retries a raw
provider error at all (only malformed-JSON output, a distinct, later failure mode), and
`LmStudioChatModel` itself is deliberately fail-fast — so there is no Feihoa-shaped "retry storm"
risk here; that gap genuinely does not apply. What DOES apply: a local model server generally
loads one model and has limited real request parallelism, so concurrent calls don't get rejected
(no documented LM Studio equivalent of Feihoa's `429`/`409 account_concurrency_limit`) but instead
silently compete for the same compute — live evidence supports this: `docker logs
knowhow-server-1` shows `LmStudioTimeoutError`s at `2026-09-01T08:07:11Z` and
`2026-09-01T08:07:28Z`, only 17s apart even though each individual timeout takes the full
`DEFAULT_LM_STUDIO_TIMEOUT_MS` (120s) to fire — consistent with two calls overlapping in flight
around 08:05, not two independent unrelated slow calls.

**Fix:** `packages/llm-provider/src/chat-model/lm-studio.ts`'s `LmStudioChatModel` now enforces
size-1 concurrency on itself, the same `mutexTail` async-mutex pattern `feihoa.ts` uses — see that
file's header comment for the full reasoning, including why no queue-wait ceiling was added
(LM Studio has no documented queue-wait SLA to budget against, unlike Feihoa's "allow at least 30
minutes"; indexing's existing per-layer graceful degradation already tolerates a queued call
eventually failing its own timeout once dequeued) and why `DEFAULT_LM_STUDIO_TIMEOUT_MS` (120s)
was left unchanged (the observed failures were contention-driven, not under-provisioned in
isolation — the gate removes the contention at its source rather than papering over it with a
longer per-call ceiling).

**Known limitation, deliberately left open: no cross-instance coordination.** The gate is scoped
per-instance, matching `feihoa.ts`'s own scoping — it fixes intra-instance contention (indexing's
three consumers against each other; as a side effect, also the general instance's own
search/wiki/reconciliation consumers against each other) but does nothing to prevent the
INDEXING instance and the GENERAL instance from firing concurrently against each other, since
they remain two independent objects with two independent gates. In today's dev environment
(`INDEXING_LLM_PROVIDER` unset, both instances pointed at the same `LLM_BASE_URL`) that means a
live wiki/search request and indexing's bulk backfill traffic can still contend for the same
physical LM Studio process at the same time — the risk this whole investigation set out to
assess remains real, just not compounded further by same-instance retry/contention storms
anymore.

Closing this fully would need something like a semaphore keyed by `LLM_BASE_URL`, shared across
the two otherwise-independent `RawChatModel` instances constructed at `main.ts`'s d.4/d.7 sites —
this does not fit cleanly into either instance's own adapter (each only knows about itself, per
architecture rule 5 — wiring lives at the composition root) and would need a new object
constructed once in `main.ts` and threaded into both `selectRawChatModel` call sites, a
deliberate wiring change, not a same-day mechanical fix. Not implemented here, consistent with
this ADR's existing posture of scoping fixes to what a specific investigation actually confirmed
(e.g. the "Reconciliation is a candidate... not included here" consequence above) rather than
speculatively building cross-cutting infrastructure. If cross-instance contention is later
confirmed to matter in practice (e.g. live wiki/search timeouts correlated with indexing backfill
activity, not just the same-instance clustering already observed), that shared semaphore is the
next step — worth its own deliberate decision at that point, given it is genuinely
architecture-adjacent (a new kind of cross-cutting composition-root object, not a port/adapter
pattern already established elsewhere in this repo).
