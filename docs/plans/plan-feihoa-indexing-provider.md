# Plan: Feihoa as an indexing-scoped `RawChatModel` provider

**Status: Proposed.** Sequences a new `llm-provider/` adapter for the Feihoa queued
inference service, plus the composition-root wiring needed to route indexing's
background enrichment calls to it without exposing wiki/search's request-bound calls
to the same queue delay. Built against `spec-indexing.md`'s "LLM provider
abstraction" and `spec-llm-observability.md`'s frozen `RawChatModel`/`ChatModel`
seam (`packages/llm-provider/`), following the exact adapter-swap pattern
`lm-studio.ts`/`bedrock.ts`/`vertex.ts` already establish.

**Revision note:** this is the second draft. The first draft cited
`connectors/runtime`'s transient-failure quarantine as the safety net that makes it
acceptable to send indexing through an unreliable, newly-onboarded, queued provider.
That citation was wrong: indexing's own degrade-on-failure behavior
(`ingest-pipeline.ts`) is a *different*, correct, pre-existing mechanism (see "Why
this needs an ADR" below) but it currently has zero logging, and the regular
connector-sync path (`sync-container.ts`, as opposed to the webhook push-drain path)
processes documents sequentially, so a slow Feihoa call stalls that whole sync tick
per document rather than being isolated. Phase 2 below fixes the logging gap before
anything is wired to Feihoa; the sequential-blocking behavior is documented as a
known consequence with a much smaller default wait ceiling than originally proposed
(see "Assumptions").

## Why this needs an ADR, not just code

Today there is exactly **one** `LLM_PROVIDER` selector and one `LlmEnricher`
instance shared by indexing's use of `enrichment/`'s `Enricher` port, search's `QueryRewriter`/
`AnswerSynthesizer`, wiki's `PageSynthesizer`, and reconciliation's `ConflictJudge`
(`apps/server/src/main.ts` d.5, `const enricher = new LlmEnricher(chatModel)`). This
is a **documented invariant**, not an oversight:

- `wiki.config.ts`: "wiki/'s page synthesis reuses the SAME `enrichment/`
  LlmEnricher instance ... duplicating `LLM_PROVIDER` here would violate that, not
  honor it."
- `main.ts` (reconciliation wiring comment): "the SAME single enrichment/
  implementation instance every other arm is wired to, never a separate
  instantiation" (quoting `spec-reconciliation.md`).
- Three separate "the SAME `enricher`/`embedder` instances" comments at the RAPTOR,
  community-detection, and reconciliation wiring sites.

Feihoa's inference is queued and its docs give no wait-time SLA — only "honor
`Retry-After` ... reuse the same `Idempotency-Key`." Indexing's enrichment calls run
entirely inside scheduler-driven background jobs (connector sync sweep, webhook
push-drain loop, RAPTOR/community-detection batch jobs) with no live HTTP client
waiting. Two genuinely different degrade mechanisms already exist there, and it's
important not to conflate them (the first draft did):

1. **Per-layer graceful degradation** (`ingest-pipeline.ts`, spec-indexing.md
   "Failure handling": "layers are additive, never blocking"): a failed
   `enrichChunk`/`extractPropositions`/`extractEntities` call is caught and the
   document is still indexed, just without that layer's contribution. This is
   correct, intentional, pre-existing behavior — but the current `catch {}` blocks
   are bare, discarding the error with **no logging at all**. A systemic Feihoa
   problem (e.g. every call hitting the queue-wait ceiling) would degrade every
   document's quality silently, indistinguishable from "everything is fine." Phase
   2 fixes this before Feihoa is wired to anything.
2. **The webhook push-drain loop's transient-failure quarantine**
   (`deliver-push-events.ts`): this one genuinely parks and retries a failed
   `indexDocument` call. It only covers the webhook ingestion path, not the regular
   connector-sync path.

The regular connector-sync path (`sync-container.ts`'s `deliverPageEvents`) is
different again: it processes each page's documents in a sequential `for` loop,
`await`ing `indexDocument` one at a time, catching failures per-event (recording
Confluence-only status via `documentStatusStore`, otherwise silent) and moving on —
it never reaches the quarantine ceiling. A slow/queued Feihoa call here blocks that
one sync tick for however long the call takes, for every document in the batch,
sequentially. This is a real operational consequence of routing a queued provider
through this path, addressed in "Assumptions" below with a much smaller default
wait ceiling than a first pass would suggest, rather than by redesigning
`sync-container.ts`'s concurrency (out of scope — a bigger, separate change).

Wiki's `GetPage`/Ask and search's HyDE/`SynthesizeAnswer` are the opposite of all of
the above: they hold open a live HTTP connection with **no timeout anywhere
upstream** (no Node server timeout override, no Caddy `reverse_proxy` timeout in
either the dev or Ansible-managed config) — a queued Feihoa call there just hangs a
real user's request, with no degrade path at all.

Decision made with the user: route Feihoa to indexing only, deliberately reversing
the "one `LLM_PROVIDER` instance" invariant for indexing's three background
consumers, while search/wiki/reconciliation keep sharing the existing general
`LLM_PROVIDER`. None of this repo's existing ADRs (0001–0007) cover a
config-routing/instance-splitting runtime decision like this one — the closer
precedent for that shape is a dated "Amended" section in the relevant spec (used for
six comparable decisions already, e.g. `spec-indexing.md`'s recurring-windows and
components-axis amendments), and Phase 1 does that too. This decision earns a
standalone ADR on its own merits, not because it's the established pattern for
decisions this size: it explicitly reverses an invariant stated three separate times
in comments across `main.ts`/`wiki.config.ts` (see above), which is exactly the kind
of hard-to-reverse, cross-cutting call worth a durable, dedicated record rather than
folding into a spec's running amendment log. Phase 1 is that ADR.

## Scope

**In scope:**
- A new `FeihoaChatModel` (`RawChatModel` adapter) in `packages/llm-provider/` that
  tolerates queued responses: honors `Retry-After` (clamped to a hard ceiling on
  *each* wait, not just checked after), reuses one `Idempotency-Key` across retries
  for the same logical call, and gives up with a typed error past that ceiling.
- Fixing the pre-existing silent-swallow logging gap in `ingest-pipeline.ts`'s three
  degrade paths — a prerequisite the plan's own safety argument depends on, not a
  drive-by refactor (see "Why" above; same class of fix this repo already made once
  for `RunDueSyncs`).
- `feihoa` as a fourth `LLM_PROVIDER` value, config-wired the same way
  bedrock/vertex/lm-studio already are — including the CLI's independent copy of the
  provider selector (`wiki-admin-cli.ts`), so it fails loudly there too instead of
  silently falling through to lm-studio.
- A second, independent `INDEXING_LLM_PROVIDER` selector, owned by `indexing/`'s own
  config namespace, so indexing's three consumers of `enrichment/`'s `Enricher`
  port (ingest, RAPTOR, community detection) can point at Feihoa while
  search/wiki/reconciliation stay on the existing shared provider.
- The composition-root wiring split this requires: a second `LlmEnricher` instance
  used only by indexing's three background consumers.
- The ADR recording this decision, plus the `spec-indexing.md`/`wiki.config.ts`
  documentation updates it obsoletes.

**Out of scope** (explicitly deferred, not rejected):
- Making wiki/search's request-bound synthesis paths tolerant of queued/delayed
  inference (would need an actual async job/polling contract change to
  `spec-wiki.md`/`spec-search.md`'s HTTP surface — a separate, larger plan).
- Redesigning `sync-container.ts`'s sequential per-document processing to isolate a
  single slow document from the rest of its sync tick. Real gap, but a concurrency
  change to a shared kernel module is a bigger, separate change; this plan instead
  bounds the damage with a small default wait ceiling (see "Assumptions").
- Routing reconciliation's `ConflictJudge` to Feihoa. It is also scheduler-driven and
  would be equally safe, but the user scoped this work to indexing specifically; adding
  it later is a small follow-up (one more line in main.ts) once this plan lands.
- Any change to `InstrumentedChatModel`'s retry policy (it already correctly treats
  every raw provider error, including a Feihoa queue-timeout, as terminal — see
  Phase 3's error-classification note).
- A warning signal for a call that succeeds but still stalls a `sync-container`
  tick for most of `FEIHOA_MAX_QUEUE_WAIT_MS`. Real gap — Phase 2's logging only
  fires on the failure path, so an operator sees just "sync is slow," no root
  cause — but a well-calibrated fix is more machinery than this plan's core safety
  argument needs. Deferred as a smaller follow-up, mirroring how
  `sync-container.ts`'s concurrency redesign is deferred above.

## Assumptions this plan makes (flagged, not decided)

- **`FEIHOA_MAX_QUEUE_WAIT_MS` default of 3 minutes (180,000ms)**, deliberately
  short. Feihoa's docs give no queue SLA, and `sync-container.ts`'s sequential
  per-document processing (see "Why" above) means this ceiling is paid once per
  slow document in a sync batch, not once per sync tick — a 15-minute ceiling
  could stall a whole container's sync for hours on a bad day. 3 minutes is a
  judgment call, overridable via env var without a code change; a tenant that wants
  to tolerate longer queue waits can raise it, accepting slower sync cadence. This
  ceiling is paid not just once per slow document within one container's sync, but
  potentially once per slow document across *every* due container in a given
  `RunDueSyncs` sweep — the scheduler processes due containers sequentially with no
  concurrency limit (see "Failure containment during rollout" below), so a short
  per-document ceiling matters even more than a single-container view suggests.
- **`FEIHOA_REQUEST_TIMEOUT_MS` default of 30 seconds** for each individual HTTP
  attempt (distinct from the overall queue-wait ceiling above) — bounds a single
  hung `fetch`, not the whole wait.
- **Default fallback wait of 5 seconds** when a `429`/`503` response is missing a
  `Retry-After` header or it doesn't parse — the docs don't say what to do here,
  and failing the whole call on a missing header would be more surprising than a
  short default wait.
- **`429` and `503` are the two statuses treated as "queued, retry after the given
  delay."** The docs name `Retry-After` conceptually but never enumerate which
  statuses carry it; these two are the standard HTTP statuses `Retry-After` applies
  to and match the "unavailable request" wording in the docs' one retry sentence.
- **A `FeihoaQueueTimeoutError` (queue ceiling exceeded) classifies as
  `'timeout'`** in `llm-usage`'s usage ledger, not `'rate_limited'`. The first draft
  proposed engineering the error message to trigger a `'rate_limited'` bucket via
  `InstrumentedChatModel`'s string-matching `classifyProviderError` — but that
  function checks for `"timeout"` *before* `"rate limit"`, and "we gave up waiting"
  is arguably a more accurate fit for `'timeout'` anyway. No trick needed; Phase 3
  adds a test proving this classification rather than engineering around it. This
  depends on `FeihoaQueueTimeoutError`'s `.message` literally containing the
  substring `"timeout"` (or `"timed out"`) — not yet pinned by this plan, since the
  error doesn't exist until Phase 3 writes it. Phase 3's error-message text must be
  chosen deliberately (e.g. `"Feihoa queue wait exceeded FEIHOA_MAX_QUEUE_WAIT_MS
  (timed out after Nms)"`) so the classification test proves something real rather
  than the implementation being written to match whatever `classifyProviderError`
  happens to check for after the fact.
- **`INDEXING_LLM_PROVIDER` defaults to whatever `LLM_PROVIDER` is set to when
  unset**, so no existing deployment's behavior changes until someone opts in
  explicitly. This is the same "config-only, read once at boot" shape every other
  `LLM_PROVIDER` change already has (no hot-reload).
- **`FEIHOA_BASE_URL` scheme validation is a plain `startsWith("https://")` check**
  at config-load time, not a `net-guards/` SSRF-style host-allowlist. This is an
  operator-supplied outbound endpoint (like `LLM_BASE_URL`/`BEDROCK_REGION`), not a
  user-supplied value that could be redirected to an internal host — `net-guards/`'s
  concern (validating an end-user-supplied URL against SSRF) doesn't apply here.
- **A live-gated `FEIHOA_LIVE_TEST` integration test**, matching the existing
  `BEDROCK_LIVE_TEST`/`VERTEX_LIVE_TEST` pattern, since no Feihoa credentials exist
  in this environment to exercise the adapter against the real service routinely.

## Phase 1 — ADR + decision-record documentation

**Why first:** Phases 4–5's composition-root changes directly implement this
decision and should cite it, not the other way around; this also gives the user a
single reviewable artifact for the architecture call before any code changes land.

- Write `docs/adr/0008-indexing-scoped-llm-provider.md` (next number after
  `0007-knowhow-axi-non-module-package.md`), following this repo's existing ADR
  shape (Status / Context / Decision / Consequences, per `0006`/`0007`). Context
  cites the exact invariant text above, the two distinct degrade mechanisms and
  which one actually applies to indexing, the wiki/search timeout gap, and
  `sync-container.ts`'s sequential-processing consequence. Decision states indexing
  gets its own `INDEXING_LLM_PROVIDER` selector (owned by `indexing/`'s config
  namespace) and its own `LlmEnricher` instance; search/wiki/reconciliation are
  unaffected. Consequences notes the two-instance wiring cost, the short default
  wait ceiling tradeoff, and that reconciliation could follow the same pattern
  later if wanted.
- Amend `docs/specs/spec-indexing.md`'s "LLM provider abstraction" section: document
  `feihoa` as a fourth provider option and note indexing's independent selector,
  referencing ADR 0008.
- Update `wiki.config.ts`'s header comment: it currently states flatly that a
  separate `LLM_PROVIDER` for wiki "would violate" the shared-instance rule. Revise
  it to say wiki continues sharing the *general* `LLM_PROVIDER`/`LlmEnricher`
  instance, while indexing now has its own independent selector per ADR 0008 — the
  invariant this file describes still holds for wiki specifically, it just needs to
  stop reading as if no module can ever diverge.
- Note (for Phase 5, not done here) that the two existing "the SAME
  `enricher`/`embedder` instances" comments — at the RAPTOR (`main.ts` ~L1605) and
  community-detection (~L2138) wiring sites — will need updating once the code
  actually changes; `DocumentIngestService`'s construction site (~L1591) carries no
  such comment today but should gain one describing the same new reality.

**Tests:** N/A — documentation only.

**Observability & rollback:** N/A — no runtime behavior changes in this phase.
Rollback is deleting/reverting the ADR and doc edits if the decision is reversed
before Phase 2 starts.

**Acceptance:** ADR 0008 exists with Accepted status (or Proposed, matching this
plan's own status, promoted together); `spec-indexing.md` and `wiki.config.ts`
reflect the decision.

## Phase 2 — Fix silent enrichment-failure swallowing (prerequisite)

**Why second, before the adapter exists:** this is independent of Feihoa entirely —
it fixes a pre-existing gap in `packages/indexing/src/app/ingest-pipeline.ts` that
the plan's own safety argument depends on. Landing it before Feihoa is wired to
anything means the very first Feihoa-caused failure is already observable, not
discovered after the fact. This is the same class of fix this repo already made
once for a different subsystem (`RunDueSyncs`'s per-container/sweep failures).

- In `ingest-pipeline.ts`, the three bare `catch {}`/`catch { return [] }` blocks
  around `enricher.enrichChunk` (~L96), `enricher.extractPropositions` (~L158), and
  `enricher.extractEntities` (~L234) currently discard the caught error entirely.
  Add a single structured log line in each (tenant id, document/chunk identifier,
  the layer name, and the error) before continuing with the existing degrade
  behavior. **The degrade-and-continue behavior itself does not change** — this is
  a purely additive visibility fix, per spec-indexing.md's "layers are additive,
  never blocking," which stays correct and intentional.
- No change to `sync-container.ts` in this phase (its sequential-blocking behavior
  is a design constraint this plan documents and bounds via a short wait ceiling,
  not a bug to fix here — see "Why" and "Assumptions" above).

**Tests:** Unit tests in `ingest-pipeline.test.ts` (existing file) asserting each of
the three degrade paths logs when the underlying `Enricher` call throws — pinning
the structured fields themselves (tenant id, document/chunk identifier, layer name,
error), not just that some log call occurred, since the fix's whole point is those
fields being discoverable — and that the document is still indexed/the existing
return value (`[]` for propositions, empty entity list) is unchanged — i.e. prove
the fix is additive-only, not a behavior change. Also assert what each log call
does *not* carry — no request/response body content, matching the equivalent
body-exclusion test Phase 3 adds for its own error messages — so this fix doesn't
quietly reopen the leak Phase 3's security note guards against.

**Observability & rollback:** This phase *is* the observability fix. No rollback
concern beyond reverting the log-line additions if they turn out to be noisy in
practice (e.g. need log-level tuning) — no functional behavior to roll back.

**Acceptance:** New `ingest-pipeline.test.ts` cases pass; existing tests for the
degrade paths' return values are unchanged (proving no behavior regression).

## Phase 3 — `FeihoaChatModel` adapter

**Why third:** The adapter is a self-contained `RawChatModel` implementation with
no dependency on the composition-root wiring split — it can be built and fully unit-
and integration-tested in isolation, exactly like `lm-studio.ts` was, before anything
in `main.ts` changes.

- Add `packages/llm-provider/src/chat-model/feihoa.ts`, implementing `RawChatModel`
  (reusing `RawCompletion` from `../domain/raw-chat-model.js`, and reusing the
  existing `FetchLike` type from `./lm-studio.js` rather than redeclaring an
  identical one — `provider = "feihoa"`, `host` = the resolved base URL).
- `generateRaw(prompt, opts)`:
  - Generate one `Idempotency-Key` (`crypto.randomUUID()`) for this logical call and
    send it on every HTTP attempt made while resolving it — reusing the key across
    retries is required by Feihoa's own docs to avoid the queue processing (and
    billing) the same request twice, not just a style choice.
  - `POST {baseUrl}/chat/completions` with `Authorization: Bearer ${apiKey}`,
    `Idempotency-Key`, the OpenAI-compatible chat body (same shape
    `lm-studio.ts` sends), non-streaming.
  - Each individual attempt is bounded by `AbortController` +
    `FEIHOA_REQUEST_TIMEOUT_MS` (default 30s), mirroring `LmStudioChatModel`'s
    timeout pattern with its own typed `FeihoaRequestTimeoutError`.
  - On `429`/`503`: parse `Retry-After` — numeric seconds, or an HTTP-date (use the
    built-in `Date` parser for the date form, e.g. `new Date(header).getTime()`,
    rather than hand-rolling RFC 7231 date parsing) — falling back to the 5s
    default when absent/unparseable. **Before sleeping**, clamp the wait to
    `min(parsedWaitMs, remainingBudgetMs)` where `remainingBudgetMs =
    FEIHOA_MAX_QUEUE_WAIT_MS - totalElapsedSoFar` — this is the fix for the first
    draft's gap where a single huge (or malicious/compromised-provider) `Retry-After`
    value could sleep past the ceiling in one uninterrupted wait before the check
    ever ran. Sleep via an injectable `sleepFn` (defaults to real `setTimeout`, so
    tests can fake it per rule-testing rule 6), then retry with the same
    `Idempotency-Key`. If the clamped sleep used up the remaining budget without a
    successful response, throw `FeihoaQueueTimeoutError` immediately after — the
    ceiling is now enforced *during* the wait, not just checked after it.
    **Not extracted from/into a shared helper, deliberately noted rather than
    silently duplicated:** three other `Retry-After` numeric-seconds parsers already
    exist (`packages/connectors/confluence/src/domain/classify-error.ts`,
    `packages/connectors/slack/src/domain/classify-error.ts`,
    `packages/wiki/src/domain/classify-confluence-write-error.ts`), and
    `connectors/runtime/src/domain/retry-policy.ts` already owns a classify →
    backoff/jitter/`Retry-After`-hint dispatcher shared by `sync-container.ts` and
    the webhook quarantine. The wiki file's own header comment records that this
    exact "should this be a shared helper" question was raised and rejected before
    ("genuinely non-identical per-vendor, not byte-for-byte duplicates"). The same
    conclusion applies here for a different reason: Feihoa's is an inline sleep-loop
    bounded by `sleepFn`/`AbortController` inside one `generateRaw` call, not an
    externally-scheduled backoff dispatcher — `retry-policy.ts` persists its next
    attempt via `SyncStateStore.upsert` and is driven by the scheduler on its next
    sweep, a structurally different shape from a bounded in-call retry loop. It's
    also distinct from the three per-vendor header parsers, which only handle the
    numeric-seconds form and don't clamp against an overall budget or drive a retry
    loop themselves. Reusing the numeric-seconds-parsing one-liner itself
    (`Number.parseInt` + `Number.isFinite` fallback) is fine to copy — it's a
    three-line idiom, not a component — but a shared helper *module* isn't proposed
    here for the same reason it wasn't extracted for the three existing parsers.
  - Any other non-OK status throws immediately, no retry — same "terminal, not our
    job to retry twice" posture `InstrumentedChatModel` already assumes of every
    `RawChatModel`. This error's message also carries only status and statusText
    (`` `Feihoa request failed: ${status} ${statusText}` ``, matching `lm-studio.ts`'s
    equivalent non-OK branch), never response body or header content — the same
    no-body-content discipline Phase 3's response-parsing fix below applies to the
    malformed-response case, since Phase 2 logs this message too.
  - Response body parsed the same defensive way `lm-studio.ts` does
    (`isChatCompletionResponse` guard-shaped check), mapping `usage` into the
    canonical `TokenUsage` shape. **Diverges from `lm-studio.ts` on one point:** the
    malformed-response error thrown here must not embed raw response-body content
    (unlike `lm-studio.ts`'s existing `JSON.stringify(body).slice(0, 200)` snippet
    in its equivalent error message) — only the HTTP status and a byte length.
    Phase 2's new logging surfaces this error's `.message` directly in tenant-facing
    logs, and the response body can echo back tenant document content sent in the
    prompt; carrying `lm-studio.ts`'s existing snippet-in-message pattern into
    Feihoa unmodified would leak that content into logs the moment Phase 2 lands.
    This is a narrow, Feihoa-specific fix, not a retroactive change to `lm-studio.ts`
    (which has no equivalent logging consumer today).
- Export `FeihoaChatModel`, `FeihoaConfig`, `FeihoaQueueTimeoutError`,
  `FeihoaRequestTimeoutError` from `packages/llm-provider/src/index.ts`'s barrel,
  matching the existing per-adapter export blocks (and confirm `FetchLike` is
  imported from `lm-studio.js`, not redeclared).

**Tests:**
- Unit (`feihoa.test.ts`, fake injectable `FetchLike`/`sleepFn`, no real waits):
  success path; single `429` + numeric `Retry-After` then success; single `503` +
  numeric `Retry-After` then success (both retryable statuses covered, not just
  `429`); `Retry-After` as an HTTP-date; missing/malformed `Retry-After` falls back
  to the 5s default; repeated `429`s whose accumulated wait exceeds
  `FEIHOA_MAX_QUEUE_WAIT_MS` throws `FeihoaQueueTimeoutError`, asserting the sleep
  passed to `sleepFn` was clamped to the remaining budget rather than the full
  (possibly huge) `Retry-After` value; the same `Idempotency-Key` header value is
  sent on every attempt within one `generateRaw` call, and a different key on a
  second, separate call; a non-retryable status (e.g. `401`) throws immediately
  with zero retries; a hung individual attempt throws `FeihoaRequestTimeoutError`
  at `FEIHOA_REQUEST_TIMEOUT_MS` without waiting for the outer queue ceiling; a
  malformed/non-chat-completion `200` response body throws an analogous defensive
  parse error to the one `lm-studio.test.ts` already covers for its own adapter —
  same guard-shaped check, but asserting only status code and body byte length in
  the thrown error's message, per the security note above, never the same
  body-snippet content `lm-studio.ts`'s equivalent error carries.
- A focused test (in `instrumented.test.ts` or alongside it) proving
  `FeihoaQueueTimeoutError` thrown from a fake `RawChatModel` is recorded with
  `errorType: 'timeout'` by `InstrumentedChatModel` — verifying the classification
  claim in "Assumptions" rather than asserting it without proof.
- Integration: extend `raw-chat-model.integration.test.ts`'s shared contract suite
  with a Feihoa fixture (a local `node:http` server, same technique as the existing
  lm-studio fixture) proving the real fetch/parse path over the wire. Add one more
  integration test in the same file driving a real `429`-then-`200` sequence against
  that local server, injecting a near-instant fake `sleepFn` (the same injection
  point `feihoa.test.ts`'s unit suite already uses) rather than waiting out a real
  `Retry-After` — this still proves the real fetch/parse/header-parsing/
  Idempotency-Key-reuse path end-to-end against a real HTTP server, the actual gap
  the unit suite's mocked `fetch` can't close, without a real elapsed-time wait. An
  earlier draft of this phase proposed a real 1-second sleep here as an exception to
  rule-testing rule 6 ("no sleep-based waits") — that reasoning doesn't hold once
  the adapter's `sleepFn` is already injectable end-to-end: nothing about proving
  the real-server path requires the wait itself to be real, and a real sleep only
  adds avoidable flakiness surface (rule 5) for no incremental proof. Live-gated
  `FEIHOA_LIVE_TEST` variant added alongside the existing
  `BEDROCK_LIVE_TEST`/`VERTEX_LIVE_TEST` ones, exercising the real Feihoa endpoint
  once credentials exist — not required to pass in this environment, mirroring how
  the other two live variants are already treated.

**Observability & rollback:** No wiring yet, so no live blast radius — this phase
only adds a new, unused-until-Phase-5 class and its tests. Nothing to roll back
beyond reverting the file additions.

**Acceptance:** `feihoa.test.ts`, the classification test, and the extended
integration suite pass; the adapter is fully swappable into `selectRawChatModel`
per its `RawChatModel` contract (verified by running the shared contract suite
against it, same as lm-studio).

## Phase 4 — Config wiring

**Why fourth:** Needs Phase 3's `FeihoaChatModel` to exist so `selectRawChatModel`
has something to construct; needs to land before Phase 5's composition-root split
consumes the new `indexingProvider` field.

- Extend `LlmProviderSelector` (`apps/server/src/config/llm-provider.config.ts`) to
  `"lm-studio" | "bedrock" | "vertex" | "feihoa"`.
- Add a `feihoa` sub-block to `LlmProviderConfig`/`loadLlmProviderConfig`:
  `FEIHOA_API_KEY`, `FEIHOA_BASE_URL` (default `https://api.feihoa.com/v1`,
  rejected at load time if it doesn't start with `https://`), `FEIHOA_MODEL`
  (default `Qwen3.8-27B-Uncensored`), `FEIHOA_MAX_QUEUE_WAIT_MS`,
  `FEIHOA_REQUEST_TIMEOUT_MS` — same per-adapter-sub-block shape the file already
  uses for `lmStudio`/`bedrock`/`vertex`. `llm-provider.config.ts` stays entirely
  ignorant of "indexing" as a concept — it only knows about provider adapters.
- **`INDEXING_LLM_PROVIDER` is read in `apps/server/src/config/indexing.config.ts`**
  (the file that already owns the `INDEXING_*` namespace — `INDEXING_RECURRING_WINDOWS`,
  `INDEXING_RAPTOR_*`, etc.), as `indexingConfig.llmProvider?: LlmProviderSelector`,
  **not** added to `LlmProviderConfig`. This corrects the first draft, which would
  have commingled indexing's consumer-selection choice into `llm-provider/`'s own
  config namespace (architecture rule 13). `main.ts` resolves the effective
  indexing provider itself: `indexingConfig.llmProvider ?? llmProviderConfig.provider
  ?? "lm-studio"` — the same default-resolution order `selectRawChatModel` already
  uses internally for `provider`, kept consistent so the two never diverge.
  Importing `LlmProviderSelector` from `llm-provider.config.ts` to type this field
  is composition-root-to-composition-root type sharing (both files live under
  `apps/server/src/config/`, not inside a `packages/*` module) — not the
  credential/adapter commingling rule 13 actually prohibits. No existing
  `apps/server/src/config/*` file currently imports another config file's exported
  type, so this is a new (small) pattern; worth calling out here rather than
  leaving silent, so a future reader doesn't mistake it for a rule-13 violation.
  Rule 14 ("no deep imports into a module's internals") doesn't literally govern
  this either way — neither `indexing.config.ts` nor `llm-provider.config.ts` lives
  inside a `packages/*` module; both are `apps/server`'s own composition-root
  wiring, outside the boundary rule 14 protects.
- Add a `case "feihoa":` branch to `selectRawChatModel` in `main.ts`: throws loudly
  (`FEIHOA_API_KEY is required when LLM_PROVIDER=feihoa` /
  `... INDEXING_LLM_PROVIDER=feihoa`) if the key is missing, same fail-fast
  discipline as the existing `bedrock`/`vertex` branches — never silently guesses a
  key.
- **Add the matching `case "feihoa":` branch to `wiki-admin-cli.ts`'s own
  `selectRawChatModelForCli`.** This file deliberately duplicates
  `selectRawChatModel`'s branches (documented in its own header comment as "same
  branches, same defaults"). Its `case "lm-studio": default:` fallthrough means
  that without this addition, setting `LLM_PROVIDER=feihoa` — now a valid value —
  would silently make the CLI fall through to lm-studio instead of failing loudly,
  an existing consumer left subtly wrong by widening the shared type. This is a
  required consequence of the type change, not scope creep.
- Reject a non-positive `FEIHOA_MAX_QUEUE_WAIT_MS`/`FEIHOA_REQUEST_TIMEOUT_MS` at
  load time (reuse `parse-number.ts`'s existing positive-integer parsing helper,
  same as `LLM_REQUEST_TIMEOUT_MS` already does) rather than letting a `0` or
  negative value silently produce a zero-wait retry loop.

**Tests:** Extend `apps/server/src/__tests__/llm-provider.config.test.ts` (existing
file) with cases for: `feihoa` sub-block env parsing and its defaults, including
the `https://`-only rejection; `selectRawChatModel` throwing when
`LLM_PROVIDER=feihoa`/effective indexing provider is `feihoa` and `FEIHOA_API_KEY`
is unset; rejecting a `0`/negative value for each of `FEIHOA_MAX_QUEUE_WAIT_MS` and
`FEIHOA_REQUEST_TIMEOUT_MS` separately (both go through the same positive-integer
parsing helper — both need their own case, not just one). Extend
`indexing.config.test.ts` (existing file, alongside its other `INDEXING_*` cases)
with `INDEXING_LLM_PROVIDER` parsing. Extend `wiki-admin-cli.test.ts`
(or add one if none exists covering `selectRawChatModelForCli`) asserting `feihoa`
is handled identically to `main.ts`'s branch, not silently falling through.

**Observability & rollback:** Still no live wiring change (Phase 5 is where
`main.ts` actually starts constructing a second instance), so this phase is purely
additive config surface — a deploy with this phase alone but not Phase 5 is a no-op
in production, safe to ship independently if needed.

**Acceptance:** New config tests pass across all three files; `selectRawChatModel`
and `selectRawChatModelForCli` both accept `"feihoa"` and fail loudly without a key,
exactly like the bedrock/vertex branches.

## Phase 5 — Composition-root wiring split

**Why last:** Depends on Phases 3–4 existing; this is the phase that actually
changes indexing's runtime behavior, so it lands after everything it depends on
(including Phase 2's logging fix) is independently tested.

- In `main.ts`, resolve the indexing-specific provider once:
  `const indexingProvider = indexingConfig.llmProvider ?? llmProviderConfig.provider ?? "lm-studio"`.
- Construct a second raw/instrumented/enricher trio **unconditionally** —
  `indexingRawChatModel = selectRawChatModel({ ...llmProviderConfig, provider: indexingProvider })`,
  `indexingChatModel = new InstrumentedChatModel(indexingRawChatModel, recordUsage, tracer, meter)`,
  `indexingEnricher = new LlmEnricher(indexingChatModel)`. The first draft proposed
  an identity-comparison short-circuit to reuse the original instance when the two
  providers match, saving one redundant construction in the common (unset
  `INDEXING_LLM_PROVIDER`) case; dropped here as unnecessary complexity for a
  one-time, cheap-to-construct object at boot — three chained ternaries to save one
  object construction isn't worth the added surface for future edits to get wrong.
  One real, accepted consequence of unconditional construction in the common
  (unset `INDEXING_LLM_PROVIDER`) case: indexing's three consumers now record usage
  through a *second* `InstrumentedChatModel` instance wrapping the same underlying
  provider as the shared one, so `llm-usage`'s ledger gets two separate rows per
  logically-identical call pattern instead of one, distinguishable only by which
  `LlmEnricher` instance made the call, not by any different `provider` value. This
  is an acceptable tradeoff — per-consumer usage attribution in the ledger is
  arguably a benefit, not just redundancy, and it's boot-time-cheap either way — but
  it's a real behavior change worth naming rather than leaving implicit.
- Rewire the three indexing-only consumers to `indexingEnricher`:
  `DocumentIngestService`'s `enricher` field (~L1591), `BuildRaptorTree`'s
  `enricher` field (~L1615), `DetectCommunities`'s `enricher` field (~L2143).
- Leave `conflictJudge: enricher`, `queryRewriter: enricher`,
  `answerSynthesizer: enricher`, and `pageSynthesizer = enricher` untouched — they
  keep using the original shared instance.
- Update the two existing "the SAME `enricher`/`embedder` instances" comments
  flagged in Phase 1 (RAPTOR, community-detection), and add an equivalent one at
  `DocumentIngestService`'s construction site, to describe the new reality
  (indexing now has
  its own instance, referencing ADR 0008; `embedder` genuinely is still shared and
  that half of each comment is unchanged).
- Update `docs/documentation_index.md`'s landing entry, matching this repo's
  standing convention of recording every landed change there (module/spec touched,
  one-line summary, ADR reference), once this phase ships.

**Tests:** Extend `apps/server/src/__tests__/main.test.ts` (existing composition-root
wiring test file) with: `INDEXING_LLM_PROVIDER` unset →
`DocumentIngestService`/`BuildRaptorTree`/`DetectCommunities` receive a distinct
`LlmEnricher` instance than `conflictJudge`/`queryRewriter`/`answerSynthesizer`/
`pageSynthesizer` (a behavior change from the first draft's "identical when unset"
claim, now that construction is unconditional — this is the correct assertion given
Phase 5's simplification, not a bug); `INDEXING_LLM_PROVIDER=feihoa` (with a fake
`FEIHOA_API_KEY` supplied to the test's config, so `selectRawChatModel`'s fail-fast
check doesn't fire) with `LLM_PROVIDER=lm-studio` → the same instance-split holds,
and the indexing-side instance's `provider` is `"feihoa"` while the other is
`"lm-studio"`. Use two distinct existing techniques, not one "spy-subclass"
pattern: the existing ctor-arg-capture spies already used for
`DocumentIngestService`/`BuildRaptorTree`/`DetectCommunities` construction to
inspect which `enricher` each received, and the plain `.toBe()` reference-equality
check the existing wiki-Answer test (~L2704-2719) already uses for `LlmEnricher`
instance identity — `LlmEnricher` itself is never mocked in this file today and
doesn't need to become mocked for this assertion.

**Observability & rollback:** Phase 2's logging fix means a bad Feihoa rollout is
now visible per-document via the ingest-pipeline failure-path log lines, not just
via the usage ledger's `'timeout'`-classified entries. That ledger visibility is real but weaker
than "visible" implies: the ledger's dashboard is pull-only with no proactive
alerting (an explicit non-goal of its own spec), and the `InstrumentedChatModel`
duration histogram's OTel export destination isn't confirmed configured in this
environment (`OTEL_EXPORTER_OTLP_ENDPOINT` is optional/unset) — an operator has to
know to go look, not get paged. The Phase 2 log lines are the primary signal this
plan actually relies on; treat the ledger as a secondary confirmation, not an
independent alerting path. Rollback is a config-only revert: unset
`INDEXING_LLM_PROVIDER` (or set it back to match `LLM_PROVIDER`) and restart the
server — per the existing "read once at boot, no hot-reload" pattern every
`LLM_PROVIDER` change already has (`loadLlmProviderConfig()`/`loadIndexingConfig()`
called once at composition root). An in-flight `indexDocument` call
stalled inside a Feihoa wait at the moment of restart is safely redelivered on the
next sync tick, not lost — `sync-container.ts` persists its cursor only *after*
delivery succeeds, so a killed in-flight call simply gets redelivered, the same
guarantee every other mid-sync restart already relies on. Documents that degraded
(missing propositions/entities, per Phase 2's now-visible logs) during a bad Feihoa
window are not automatically reprocessed by a rollback alone — the manual follow-up
step is re-triggering a full sync for the affected connector containers (existing
capability, `TriggerFullSync`), identified from the Phase 2 log lines' document
identifiers.

**Acceptance:** New `main.test.ts` cases pass; a manual local run with
`INDEXING_LLM_PROVIDER=feihoa` and real `FEIHOA_API_KEY` set successfully indexes a
test document end-to-end (including at least one observed `Retry-After` wait, if
the account's queue is active enough to produce one), while a wiki `GetPage`/search
call in the same running instance continues to use the original fast provider.

## Security review

- **New external egress.** The server will make outbound HTTPS calls to
  `api.feihoa.com` carrying tenant document content (chunk text, extracted
  propositions, cluster/entity summaries) for indexing's three enrichment layers.
  This is the same class of exposure bedrock/vertex already have (raw content sent
  to a third-party model provider) — not a new risk category, but Feihoa is a
  newly-onboarded vendor, so `FEIHOA_BASE_URL` is validated `https://`-only at load
  time (Phase 4) and `FEIHOA_API_KEY` is sourced from Doppler only, per this repo's
  existing environment convention — never logged, including inside Phase 2's new
  log lines (log the layer, identifiers, and error, never request/response bodies,
  headers, or the API key).
- **A malicious/compromised/MITM'd provider returning an enormous `Retry-After`
  cannot force an unbounded wait.** Phase 3's clamp-before-sleep fix (each
  individual sleep is capped to the remaining `FEIHOA_MAX_QUEUE_WAIT_MS` budget, not
  just checked after a potentially huge sleep completes) closes this — the first
  draft's version was vulnerable to exactly this.
- **Idempotency-Key correctness is a security-adjacent correctness requirement, not
  just an optimization.** Regenerating it per-attempt instead of reusing it across
  retries would let the same logical request enter Feihoa's queue multiple times —
  Phase 3's tests assert the same key is sent on every attempt within one call.
- **Response body size is unbounded before `response.json()`**, matching
  `lm-studio.ts`'s existing (pre-existing, not introduced here) gap — a
  compromised/MITM'd endpoint returning an oversized body risks memory pressure.
  Not fixed in this plan since it's an existing pattern shared by every fetch-based
  adapter, not a regression Feihoa introduces; worth a follow-up across all
  fetch-based adapters if it's raised, not scoped to this one.
- **Malformed-response error messages must not leak response-body content into
  logs.** `lm-studio.ts`'s existing malformed-response error embeds a raw
  `JSON.stringify(body).slice(0, 200)` snippet in its message — harmless today
  because nothing logs it. Phase 2 adds structured logging of caught enrichment
  errors (including this one, once Feihoa is wired), so `FeihoaChatModel`'s
  equivalent error must carry only the HTTP status and body byte length, never body
  content (Phase 3). This is scoped to the new adapter, not a retroactive fix to
  `lm-studio.ts`.
- **Prompt-injection-via-document-content is pre-existing, not novel to Feihoa.**
  Attacker-controlled content (including `connectors/webhook`'s user-supplied
  payload) already flows into every provider's prompt today, and every provider's
  output is already trusted for extraction. This plan doesn't change that trust
  boundary.
- **Cross-tenant exposure (confidentiality):** unchanged — `generateRaw`/
  `ChatModel.generateJSON` carry no tenant-identifying data in the request body
  today (the existing adapters don't either — verified by reading
  `lm-studio.ts`/`instrumented.ts`), and `LlmCallContext.tenantId` is only used for
  usage-recording attribution *after* the call returns, never sent to the provider.
  This plan doesn't change that boundary.
- **Cross-tenant exposure (availability):** new, and real — `RunDueSyncs.runDuePerContainerFetches`
  loops every due container sequentially with no concurrency limit or tenant
  partitioning (see "Failure containment during rollout" below), so one tenant's
  slow Feihoa document can delay another tenant's due sync in the same sweep, up to
  `FEIHOA_MAX_QUEUE_WAIT_MS` per affected document. Bounded, not unbounded, and
  already documented in "Failure containment during rollout" — called out here too
  since it's the one place this plan introduces a genuinely new cross-tenant effect,
  as opposed to the confidentiality boundary above, which stays unchanged.
- **`FEIHOA_MODEL` default of `Qwen3.8-27B-Uncensored`:** worth flagging distinctly
  from the generic "third-party model provider" framing above — this default routes
  tenant document content to a model explicitly marketed as unmoderated, at a
  newly-onboarded vendor with no existing trust record in this codebase (unlike
  bedrock/vertex's AWS/GCP backing). This doesn't change the request/response
  handling this plan is scoped to, but it's a vendor/data-handling risk the user
  should weigh before setting `FEIHOA_MODEL` — it's one deployment-wide value read
  once at boot (Phase 4), with no per-tenant override anywhere in this plan or
  `spec-tenancy.md`, so on the managed SaaS deployment this choice applies to every
  co-tenant at once, not one tenant in isolation. Not something this plan's adapter
  code can mitigate.

## Compatibility & rollout

- **Fully additive to `LLM_PROVIDER`.** The three existing values
  (`lm-studio`/`bedrock`/`vertex`) and every existing deployment's behavior are
  unaffected — `feihoa` is a fourth option in the same union, and
  `INDEXING_LLM_PROVIDER` defaults to mirroring `LLM_PROVIDER` when unset. One
  nuance, not a contradiction of "unaffected": Phase 5's unconditional-construction
  simplification means indexing's three consumers get a second, distinct
  `LlmEnricher` instance even in this default case — same provider, same config,
  same observable enrichment output, but (as Phase 5 itself notes) two separate
  `llm-usage` ledger rows per logically-identical call instead of one. Existing
  deployments see no config change and no different enrichment results; the only
  visible effect is that ledger duplication, which is deliberate and documented in
  Phase 5, not a compatibility break.
- **No schema changes.** Nothing here touches Postgres, pgvector, or Apache AGE.
- **`wiki-admin-cli.ts`'s independent provider-selector copy is updated in lockstep**
  (Phase 4) — without this, widening the shared `LlmProviderSelector` type would
  leave that existing consumer silently wrong instead of failing loudly.
- **Rollout is config + restart**, matching every other `LLM_PROVIDER` change this
  repo already makes (read once at boot, no hot-reload) — set
  `FEIHOA_API_KEY`/`INDEXING_LLM_PROVIDER=feihoa` in Doppler for the target
  environment, restart the `server` container. Reversible the same way.
- **Failure containment during rollout:** Phase 2's logging fix makes a bad Feihoa
  rollout visible per-document instead of silent. The regular
  connector-sync path (`sync-container.ts`) is not isolated per-document the way the
  webhook push-drain path is — a slow Feihoa call there stalls that sync tick for
  that container, bounded by the (deliberately short, 3-minute default)
  `FEIHOA_MAX_QUEUE_WAIT_MS` ceiling per document, not unbounded. This blast radius
  is larger than "that one container," though: `RunDueSyncs.runDuePerContainerFetches`
  loops over every due container fully sequentially with no scheduler-level
  concurrency limit, so a container stalled on a slow Feihoa document also delays
  every other due container's fetch in that same sweep — including other tenants'
  containers, since due-sync scheduling isn't tenant-partitioned. Bounded (by the
  same per-document ceiling, times however many affected documents are in that one
  container), but real, and worth knowing before treating "stalls that sync tick for
  that container" as the full extent of the exposure — this cross-tenant sweep-stall
  applies just as much to a call that eventually *succeeds* as to one that fails, so
  it's not something Phase 2's failure-path-only logging makes visible either (see
  the deferred slow-call-warning note under "Out of scope"). Search/wiki/reconciliation
  never touch the indexing-scoped `LlmEnricher`/`RawChatModel` instance, so a bad
  rollout cannot affect their business logic — and the shared-infrastructure
  exposure is narrower than it might sound: `FeihoaChatModel`'s 429/503 retry/sleep
  loop is entirely internal to one `generateRaw` call (a plain HTTP wait, no DB or
  OTel activity), and `InstrumentedChatModel` only calls `recordUsage`/emits its
  OTel metrics once per top-level call, after all internal retries resolve — so a
  slow or retry-heavy Feihoa call doesn't multiply writes to the shared
  `recordUsage`(Postgres pool-backed)/`tracer`/`meter` singletons the original
  instance also uses, it just delays when its single write/emission happens. There
  is no Postgres-connection-pool-contention risk either: `ingest-pipeline.ts` runs
  enrichment entirely outside any DB transaction or connection (its own header
  comment states this — "zero DB/adapter dependency"), and `index-document.ts`'s
  `execute()` only touches the DB in short, discrete checkouts before and after
  enrichment (a tenant check before; `documentStore.writeDocument` and a
  conditional `graphStore.upsertEntities` after — sync-state/status writes happen
  separately, in `sync-container.ts`'s own call site, not here),
  never spanning the Feihoa wait itself — so a stalled Feihoa call holds no
  connection open longer than usual. The shared-infrastructure exposure from a bad
  Feihoa rollout is genuinely limited to what's stated above: delayed ledger
  writes/OTel emissions timing (not volume), and the sync-tick/scheduler blast
  radius already described.
