# Plan: Rebuild the Feihoa adapter around SSE streaming, not single-shot JSON

**Status: Proposed.** Sequences a correction to `packages/llm-provider/src/chat-model/feihoa.ts`
(built by the now-removed `plan-feihoa-indexing-provider.md`, ADR 0008) whose transport model
turns out to be wrong for the real service, discovered entirely through live testing after that
plan shipped — not a new feature, a fix to a wrong assumption the original build made in the
absence of real documentation.

## Why this plan exists — read this before touching code

The original Feihoa adapter was built against `429`/`503` + `Retry-After` as the only signal for
"still processing," and a single blocking `fetch` → `response.text()` → `JSON.parse` for
everything else — reasonable for a documented OpenAI-compatible API, and it's what
`LmStudioChatModel` already does. Feihoa's docs turned out to be too sparse to have caught this
at design time; the truth only surfaced by actually running the adapter against the real service
and reading what came back. In order, this is what happened and what it means:

1. **A direct `curl` with `stream: true` against the real account** returned HTTP `200` in
   `0.39s`, then delivered only ~1KB over the next 200+ seconds with no completion — a fast
   response start, then a body that trickles or hangs for a very long time. Not a network
   fluke: reproduced consistently.
2. **Our own non-streaming adapter**, hitting the same account, sometimes got back
   `200` with a body that failed `isChatCompletionResponse` — `"response body was not a
   chat-completion shape (status 200, 1162 bytes)"`. The leading theory, not yet directly
   confirmed (a follow-up `curl` to test it got blocked by finding #3 below before it could
   reach generation): our request never sends a `stream` field at all, and Feihoa may default to
   streaming when it's omitted — meaning a client that only understands single-shot JSON
   sometimes receives an SSE frame stream it can't parse.
3. **Both `curl` and our own server independently hit the same account-level condition**,
   surfaced inconsistently as `409 Conflict` *and* `429` with an identical JSON body:
   `{"error":{"message":"Your current generation is still running. Please wait for it to finish
   before scheduling the next request.","type":"rate_limit_error","param":null,
   "code":"account_concurrency_limit"}}`. Aborting a request client-side does **not** cancel the
   generation server-side — so retrying while the original attempt is still "in flight" from
   Feihoa's point of view collides with its own concurrency limit instead of getting a clean
   shot. `packages/llm-provider/src/chat-model/feihoa.ts` was already patched in-session to treat
   both `409`/`429` as retryable and to raise `FEIHOA_REQUEST_TIMEOUT_MS` close to
   `FEIHOA_MAX_QUEUE_WAIT_MS` (a wall-clock queue-wait ceiling rewrite went with it, since a
   sleep-only ceiling stops being safe once individual attempts can themselves run long — see
   that file's own header comment and `feihoa.test.ts`'s "wall-clock queue-wait ceiling" describe
   block for the full reasoning already landed there). **That patch is real and stays** — the
   retry/ceiling machinery it added is still correct — but it was aimed at making a
   single-shot-JSON model tolerate a queued service, not at the actual transport shape the
   service uses.
4. **Reading `https://feihoa.com/docs` directly** (the only documentation that exists — sparse,
   per the user, but authoritative where it says anything at all) confirms and reframes all of
   the above with real citations, not inference:
   - *"Keep one request in flight per account. A second returns 429 `account_concurrency_limit`;
     retry after the current generation finishes."* — the concurrency-limit behavior from #3 is
     documented, not a bug on Feihoa's side. `409` is not mentioned anywhere; it appears to be an
     undocumented alternate status Feihoa uses for the identical condition, which is why the
     in-session patch treats both as retryable rather than picking one.
   - *"Streaming is built in."* Nothing forbids `stream: false`, but nothing documents its
     response shape either, and finding #2 is the observed consequence of that gap.
   - Guidance for long-running generations: **allow at least 30 minutes overall**, with a
     **30-second** figure given for chunk delivery. Read together with #1 and "streaming is
     built in," this is chunk-to-chunk gap tolerance *within a stream*, not a whole-response
     timeout — a fundamentally different timeout shape than the single `requestTimeoutMs` this
     adapter has today.

**Net effect: this adapter's transport model needs to change from "one blocking request, retried
on 429/503/409" to "one SSE stream, consumed incrementally, with two independent timeout axes"** —
time-to-first-chunk (retryable, same spirit as today) and gap-between-chunks (not retryable, see
the design decision below). The queued-inference retry/ceiling machinery the in-session patch
built is not wasted — it still governs the pre-first-chunk phase — but the single-shot
fetch-and-parse core it wraps is being replaced.

**Design decision already made with the user, not this plan's to re-litigate:** once a stream has
delivered at least one real content chunk, a subsequent stall (no chunk within the gap timeout)
or a dropped connection is **terminal for that call — no retry**. Retrying mid-stream would
re-collide with the account's concurrency-limit (the original generation may still be "in flight"
server-side even though our read stalled) and discards whatever partial output was already
produced, for nothing. A reconnect-and-retry is still correct **before** any chunk has arrived at
all — a pure connection/queue-wait failure, safe to retry since nothing has been generated yet,
exactly like today's behavior. A terminal failure still degrades gracefully through indexing's
existing per-layer catch (`packages/indexing/src/app/ingest-pipeline.ts`'s `logEnrichmentFailure`
degrade path, spec-indexing.md's "layers are additive, never blocking" — unchanged by this plan)
and gets another chance on indexing's next scheduled sync sweep.

## Scope

**In scope:**
- Amend ADR 0008 and `spec-indexing.md`'s existing Feihoa amendment note with the real,
  docs-confirmed facts above, correcting the specific reasoning that turns out to be wrong (see
  Phase 1 — the ADR's own "Short default wait-ceiling tradeoff" consequence explicitly reasoned
  toward a short ceiling using language this plan now contradicts with a primary source).
- Rewrite `FeihoaChatModel.generateRaw` to send `stream: true` and consume the response as
  Server-Sent Events, accumulating `delta.content` fragments into the final `RawCompletion`,
  rather than a single blocking `fetch` + `response.text()` + `JSON.parse`.
- Two independent timeout axes replacing today's single `requestTimeoutMs`: time-to-first-chunk
  (bounds connecting and getting the stream started; retryable) and a new chunk-gap timeout
  (bounds silence between chunks once streaming has started; terminal, per the design decision
  above). The existing wall-clock `maxQueueWaitMs` ceiling continues to bound the whole call
  end-to-end (Phase 2 covers exactly how it composes with the new axes).
- A new `FEIHOA_CHUNK_GAP_TIMEOUT_MS` config knob, `FEIHOA_MAX_QUEUE_WAIT_MS`'s default raised
  from 3 minutes to reflect the documented "at least 30 minutes" guidance, and
  `FEIHOA_REQUEST_TIMEOUT_MS`'s meaning narrowed back to "time to first chunk" (its value can
  come back down from the in-session patch's ~150s — see Phase 3's reasoning).
- Updating the local-HTTP-server integration fixture in `raw-chat-model.integration.test.ts` to
  emit real SSE frames instead of a single JSON body, so the shared `RawChatModel` contract
  suite still exercises the real (new) wire format.
- Full unit test rewrite for the new SSE-parsing/dual-timeout logic in `feihoa.ts` — the
  in-session patch's retry/ceiling tests stay conceptually valid but need re-pointing at the new
  stream-based flow; new tests are needed for the parser itself (split/partial chunks, `[DONE]`,
  malformed frames, missing terminator, usage-field placement).

**Out of scope (explicitly deferred, not rejected):**
- Confirming finding #2's exact root cause (the missing `stream` field) via a dedicated,
  isolated `curl` — Phase 2 makes it moot by always sending `stream: true`, so root-causing the
  old non-streaming failure further has no remaining value.
- Any change to `sync-container.ts`'s sequential per-document processing. Still a real, known,
  bigger-scope concern (ADR 0008's own "Short default wait-ceiling tradeoff" consequence already
  named it), and now more acute given a ~30-minute-per-call ceiling instead of 3 minutes — Phase
  1's ADR amendment says this plainly rather than letting it go unstated, but redesigning that
  concurrency model is still a separate, bigger change, not this plan's job.
- Routing reconciliation's `ConflictJudge` through Feihoa. ADR 0008 already named this as a small
  independent follow-up; unaffected by this plan.
- A live `FEIHOA_LIVE_TEST` run as part of CI. This environment happens to have a real
  `FEIHOA_API_KEY` in Doppler right now (set during this session's live debugging) — Phase 4
  notes this as a manual verification opportunity, not a new CI requirement; nothing here makes
  the live-gated suite mandatory to pass anywhere it wasn't already.

## Assumptions this plan makes (flagged, not decided)

- **`FEIHOA_MAX_QUEUE_WAIT_MS` new default of 35 minutes (2,100,000ms).** The docs say "at least
  30 minutes overall" — 35 minutes keeps that as a floor with headroom rather than a knife-edge
  default, while still being a real, finite ceiling (never truly unbounded, preserving the
  original ADR's security posture). Overridable via env var, same as today.
- **`FEIHOA_CHUNK_GAP_TIMEOUT_MS` default of 30 seconds (30,000ms)**, taken directly from the
  docs' own figure for chunk delivery. Terminal when it fires, per the design decision above —
  not clamped against `maxQueueWaitMs` the way a retry backoff is, since there is nothing to
  retry once it fires.
- **`FEIHOA_REQUEST_TIMEOUT_MS` (time-to-first-chunk) reverts toward something short again — a
  proposed default of 30 seconds, matching the chunk-gap figure.** The in-session patch raised
  this to ~150s specifically to avoid prematurely aborting a slow *single-shot* response before
  retrying — a concern that mostly evaporates once retrying is only ever a pre-first-chunk,
  nothing-generated-yet action; a slow time-to-first-chunk is exactly the case where a
  reconnect-and-retry is still cheap and safe, so there's no longer a reason to wait long before
  trying again. Flagged, not decided, because it's a real behavior change from what was live-
  verified working this session — worth a second look before shipping, not an obvious call. Not
  a compatibility break for any real deployment either way: the ~150s value was only ever live
  in this session's local dev environment, never released.
- **Accumulated stream content is capped at a maximum byte length** (proposed: 1MB, matching no
  existing constant in this codebase — a fresh, conservative choice) **before being treated as a
  malformed/oversized-response error**, closing a gap the original plan's own Security Review
  explicitly named but deferred ("Response body size is unbounded before `response.json()`...
  worth a follow-up... if it's raised"). A streaming accumulator is more exposed to this than a
  single-shot body ever was — a compromised/MITM'd endpoint can stream indefinitely — so this
  plan closes it for Feihoa specifically while leaving the deferred cross-adapter follow-up as-is
  for lm-studio/bedrock/vertex.
- **Usage token counts, when present in the stream, are read from whichever chunk carries a
  non-null `usage` field** (commonly the final chunk in OpenAI-compatible streaming, sometimes
  requiring `stream_options: {include_usage: true}` in the request body — the docs don't say
  either way for Feihoa). Missing entirely: defaults to zero, matching the existing "omitted
  fields default to zero, never null" convention `parseResponse` already establishes elsewhere in
  this file.
- **ADR 0008 is amended in place** with a dated note (mirroring the amendment convention this
  repo's specs already use — e.g. `spec-indexing.md`'s own "Amended (`docs/adr/0008-...`)" note),
  rather than superseded by a new ADR number. The underlying decision (indexing gets its own
  provider selector) is unchanged; only its "Short default wait-ceiling tradeoff" consequence,
  reasoned from an assumption this plan's findings directly contradict, needs correcting. No ADR
  in this repo has been amended before (only specs have), so this establishes that pattern for
  ADRs too — flagged as a small, low-risk documentation-process call, not an architecture
  decision needing its own gate.

## Phase 1 — ADR 0008 and spec-indexing.md amendments

**Why first:** Phase 2's redesign directly implements a correction to reasoning ADR 0008 already
recorded; landing the correction first means Phase 2 cites an ADR that's already accurate, not
one contradicting the code being written against it. Matches this plan family's own established
pattern (the original plan's Phase 1 did the ADR/docs work before any code, for the same reason).

- In `docs/adr/0008-indexing-scoped-llm-provider.md`, add a dated "Amended" block (see the
  Assumptions note above on why an amendment, not a new ADR):
  - Records the four numbered findings from this plan's "Why this plan exists" section, with
    direct quotes from `https://feihoa.com/docs` where available — this is the primary
    documentation source that didn't exist (or wasn't found) when the ADR was first written.
  - Revises the "Consequences" section's "Short default wait-ceiling tradeoff" bullet: the
    "on the order of minutes, not the much longer ceiling a first-pass design might otherwise
    pick" reasoning is now known to be wrong — Feihoa's own docs recommend planning for up to 30
    minutes as the *normal* case, not a worst case. State plainly that this makes the
    `sync-container.ts` sequential-blocking consequence more severe than originally reasoned
    (a slow document now plausibly costs tens of minutes of a sync tick, not a few), while
    keeping that redesign explicitly out of scope here, same as the original ADR did.
  - Notes the concurrency-limit behavior (`429`/`409` `account_concurrency_limit`, one generation
    in flight per account, client-side abort doesn't cancel server-side work) as now-documented
    fact rather than inferred-from-evidence, since it changes from "our best guess" to "Feihoa's
    stated behavior" in a way worth recording precisely.
- In `docs/specs/spec-indexing.md`'s existing "Amended (`docs/adr/0008-...`)" note (~L920),
  correct "a queued inference provider with no documented wait-time SLA" — no longer accurate;
  Feihoa's docs do give wait-time guidance now (30 min overall, 30s per chunk), just sparse
  and only found after the original amendment was written. One sentence, not a rewrite.

**Tests:** N/A — documentation only.

**Observability & rollback:** N/A — no runtime behavior changes in this phase. Rollback is
reverting the doc edits if a factual correction turns out to be wrong before Phase 2 lands.

**Acceptance:** ADR 0008 carries a dated amendment block with direct docs citations;
`spec-indexing.md`'s Feihoa note no longer claims "no documented wait-time SLA."

## Phase 2 — Rewrite `FeihoaChatModel` around SSE streaming

**Why second:** Self-contained within `packages/llm-provider/`, fully unit-testable via the
existing injected `fetchFn`/`sleepFn`/`nowFn` seams (the wall-clock ceiling machinery the
in-session patch already built stays and is reused, not rebuilt) — same "build and prove the
adapter in isolation before composition-root config touches it" ordering the original plan's
Phase 3 used, and no reason to depart from it now.

- `generateRaw`'s request body gains `stream: true` (never omitted — closing finding #2's gap
  directly, whether or not it was the exact root cause of that specific malformed-body error;
  sending an explicit value removes the ambiguity either way).
- Replace `parseResponse`'s single `await response.text()` + `JSON.parse` with an SSE frame
  reader over `response.body`'s stream, using **`eventsource-parser`** rather than hand-rolling
  frame-splitting logic — it is **already resolved in this workspace's `pnpm-lock.yaml`**
  (`eventsource-parser@3.1.0`, pulled in transitively by `@modelcontextprotocol/sdk`, which
  `packages/mcp-server` already depends on for its own `text/event-stream` HTTP transport —
  see `packages/mcp-server/src/adapters/http/mcp-http-server.integration.test.ts:186`). Adding
  it as a direct dependency of `packages/llm-provider` resolves to an already-locked version —
  zero new supply-chain surface — and gets battle-tested handling of exactly the edge cases this
  phase's own test list below worries about (split/partial frames across reads, comment lines,
  malformed data) instead of re-deriving that correctness by hand. Feed each parsed event's
  `.data` through `JSON.parse`, stop cleanly on a literal `data: [DONE]` event **or** the stream
  simply ending without one (both must be treated as "generation complete," not an error — the
  docs don't confirm `[DONE]` is sent at all). Accumulate each event's `choices[0].delta.content`
  (OpenAI-compatible streaming shape) into the final text, matching the non-streaming
  `choices[0].message.content` shape's role in the old code as closely as the two APIs allow.
- **Two independent timeouts replace today's single `requestTimeoutMs`-guarded `attempt()`:**
  - *Time-to-first-chunk* (config field renamed or reused — see Phase 3): an `AbortController`
    armed the same way `attempt()` already arms one today, but now only covers up to the FIRST
    SSE frame arriving, not the whole response. Firing here is treated exactly like today's
    transport-level retry path (same `waitOrThrowCeiling` machinery, same Idempotency-Key reuse)
    — nothing has been generated yet, so a fresh attempt is safe and cheap.
  - *Chunk-gap timeout* (`FEIHOA_CHUNK_GAP_TIMEOUT_MS`, new): re-armed after every frame once
    streaming has started. Firing here is **terminal** — per the design decision already made,
    throw a new typed error (`FeihoaStreamStalledError`, mirroring `FeihoaRequestTimeoutError`'s
    shape) directly out of `generateRaw`, no retry, no `waitOrThrowCeiling` call. Its `.message`
    should NOT contain the literal substring `"timeout"`/`"timed out"` — deliberately, so
    `InstrumentedChatModel`'s `classifyProviderError` (`packages/llm-provider/src/chat-model/
    instrumented.ts` ~L89) buckets it as `'provider_error'`, not `'timeout'`: `'timeout'` in this
    codebase's existing usage-ledger vocabulary means "we gave up waiting, might work if retried
    later" (`FeihoaQueueTimeoutError`'s existing meaning), whereas a mid-stream stall is a
    distinct outcome (partial generation lost, this specific call is simply done) that shouldn't
    be conflated with it in the ledger. Add a focused classification test proving this
    distinction, mirroring the existing `FeihoaQueueTimeoutError`-classifies-as-`'timeout'` test
    the original plan already added to `instrumented.test.ts`.
  - `maxQueueWaitMs`'s existing wall-clock ceiling (already correct, from the in-session patch)
    continues to bound the whole call end-to-end unchanged — it still governs the pre-first-chunk
    retry loop exactly as today, and additionally now bounds total streaming duration as a
    defense-in-depth backstop (see the Assumptions note on its new ~35-minute default) even
    though a chunk-gap stall is expected to catch a truly stuck stream well before that ceiling
    is ever reached in practice.
- Cap accumulated stream content at a maximum byte length (see Assumptions) — exceeding it throws
  a malformed-response-shaped error carrying only the accumulated length, never content, matching
  this file's existing "status + byte length, never body content" discipline for the equivalent
  non-streaming malformed-body error.
- Usage extraction: scan frames for the first (or last — whichever the real service turns out to
  use once observed; unit tests should cover both placements defensively) non-null `usage` field;
  default every count to zero if none ever arrives, matching the existing convention.
- `FeihoaRequestTimeoutError` keeps its existing name/shape but its doc comment is updated to
  describe "time to first chunk," not "one HTTP attempt" — same class, corrected scope. The
  pre-first-chunk retry path (429/503/409 responses, raw transport errors, and now this
  first-chunk timeout) is otherwise unchanged from the in-session patch: same
  `waitOrThrowCeiling` clamp-and-ceiling logic, same Idempotency-Key reuse across retries, same
  `RETRYABLE_STATUSES` set.
- Add `eventsource-parser` as a direct dependency of `packages/llm-provider/package.json`
  (already resolved in the workspace lockfile — see above — so this pins an existing resolution,
  it doesn't introduce a new one).
- Add a dedicated `knowhow.llm_provider.feihoa.stream_stall_total` counter (same
  cheap-dedupe-safe-constructed-once posture as the existing `retryCounter`), incremented once
  per `FeihoaStreamStalledError`. The existing `retryCounter` only counts *retried* attempts
  (pre-first-chunk failures); a mid-stream stall is never retried, so without this it would be
  invisible to anyone watching that metric — distinguishable operationally from "we're being
  rate-limited/queued a lot" (rising `retryCounter`) versus "streams keep stalling mid-generation"
  (rising `stream_stall_total`), which call for different operator responses.

**Tests:** Full rewrite of the "success path"/"malformed response" describe blocks in
`feihoa.test.ts` around a fake `ReadableStream`-shaped `fetchFn` response instead of a flat
`text()` promise (a new `fakeSseResponse(frames: string[])` test helper, replacing today's
`fakeResponse({body: ...})` for the success path specifically — the 429/503/409/transport-error/
malformed-status describe blocks stay conceptually as-is, since those never reach the streaming
body at all). New coverage: a single-frame stream; multiple frames accumulating correctly;
`[DONE]` present vs. stream ending without it (both succeed identically); an SSE comment/
keep-alive line interleaved between data frames (ignored, not treated as content or an error); a
malformed/non-JSON data frame (surfaces the malformed-response error, still status + byte length
only); a chunk arriving mid-way through a "frame" split across two underlying stream reads
(proves the parser buffers partial lines correctly, the classic SSE-parsing correctness gap);
the chunk-gap timeout firing after at least one real frame has arrived — asserts
`FeihoaStreamStalledError`, zero retries, and (via the classification test in
`instrumented.test.ts`) `errorType: 'provider_error'` not `'timeout'`; the accumulated-length cap
tripping on an oversized stream; usage extracted correctly from both a final-chunk and (if
covered) first-chunk placement; usage defaulting to zero when never present; **a response that
claims `stream: true` but never actually arrives SSE-framed** (e.g. a single non-chunked JSON
blob) — the docs are too sparse to rule this out, so the parser must fail into the existing
malformed-response error rather than hang waiting for frame boundaries that never arrive. The
in-session patch's existing wall-clock-ceiling/retry-on-transport-error/409-retryable tests are
re-pointed at the new pre-first-chunk-only attempt path rather than deleted — they're still
testing real, unchanged behavior, just narrower in scope than before (they used to also
implicitly cover the "whole response," now they specifically cover "time to first chunk").
**Reuse the `fakeClock()`/`fakeSleepFn(clock)` pattern already established in `feihoa.test.ts`
for any new chunk-gap-timeout tests that need controlled elapsed time** — avoid combining
`vi.useFakeTimers()` with the real default `sleepFn`; that combination produced unreliable test
hangs when tried directly against this exact retry-loop shape in-session (a newly-scheduled
timer due at the same fake-clock instant a prior `vi.advanceTimersByTimeAsync` call was already
processing did not reliably get flushed within that same call). The working alternative — used
throughout the in-session patch's own wall-clock-ceiling tests — simulates attempt/chunk
duration by advancing a manually-controlled fake clock directly inside the mocked `fetchFn`,
with no real or fake OS timers involved at all.

**Observability & rollback:** No wiring changes yet (Phase 3 threads the new config value through)
— this phase's new code is unused-until-Phase-3, same posture the original plan used for its own
adapter-first phase. Nothing to roll back beyond reverting the file changes.

**Acceptance:** Rewritten `feihoa.test.ts` passes in full; the adapter still satisfies the
`RawChatModel` port contract (verified by Phase 4's updated shared integration suite); a manual
sanity check against the real service (this environment currently has a live `FEIHOA_API_KEY` in
Doppler from this session's debugging) shows a real multi-chunk stream accumulating into a
sensible completion.

## Phase 3 — Config wiring

**Why third:** Needs Phase 2's `FeihoaConfig` shape (whatever field names it settles on for the
two timeout axes) to exist before `apps/server/src/config/llm-provider.config.ts` and `main.ts`
have anything concrete to wire.

- Add `FEIHOA_CHUNK_GAP_TIMEOUT_MS` to `llm-provider.config.ts`'s `feihoa` sub-block
  (`~L69-119` today), same `parseOptionalPositiveInteger` pattern already used for
  `FEIHOA_MAX_QUEUE_WAIT_MS`/`FEIHOA_REQUEST_TIMEOUT_MS` — reject non-positive values at load
  time, same as its siblings.
- Update `DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS` (in `feihoa.ts`) to the new ~35-minute default (see
  Assumptions), and `DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS` back down toward a short value now that
  it only bounds time-to-first-chunk (see Assumptions — flagged as worth a second look, not an
  obvious call).
- `apps/server/src/main.ts`'s `case "feihoa":` branch (`~L546-570`) gains one more field
  (`chunkGapTimeoutMs: config.feihoa.chunkGapTimeoutMs`) passed into the `FeihoaChatModel`
  constructor call — no other change to this call site; it already reads only `config.feihoa.*`
  regardless of which selector (`LLM_PROVIDER` vs `INDEXING_LLM_PROVIDER`) routed here, per its
  own existing comment.
- `docker-compose.yml`'s `server` service `environment:` passthrough list (fixed in-session after
  it was found missing the original five `FEIHOA_*`/`INDEXING_LLM_PROVIDER` vars entirely) gains
  the new `FEIHOA_CHUNK_GAP_TIMEOUT_MS` line alongside its siblings — a one-line addition to an
  already-fixed list, not a repeat of that earlier gap.

**Tests:** Extend `llm-provider.config.test.ts` with `FEIHOA_CHUNK_GAP_TIMEOUT_MS` parsing/
defaulting/positive-integer-rejection cases, mirroring the existing sibling var's test shape
exactly.

**Observability & rollback:** Config-only, read-once-at-boot, no hot-reload — same posture every
other `LLM_PROVIDER`-family var already has in this codebase. Rollback is a config revert plus
restart.

**Acceptance:** New config tests pass; `docker-compose.yml`'s environment list includes the new
var; a live server boot with `INDEXING_LLM_PROVIDER=feihoa` picks up a non-default
`FEIHOA_CHUNK_GAP_TIMEOUT_MS` value correctly (spot-checked manually, this environment already has
a running dev stack from this session).

## Phase 4 — Integration test fixture + live-gated suite update

**Why last:** Depends on Phase 2's real request/response shape being final; updating the shared
contract suite before that would just mean redoing it once Phase 2's exact frame-parsing details
settle.

- `raw-chat-model.integration.test.ts`'s local-`node:http`-server Feihoa fixture (`setupFeihoa`,
  currently returning a single JSON body, plus its dedicated 429-then-200 describe block) is
  updated to emit real `text/event-stream` SSE responses — proving the adapter's real
  fetch/parse/frame-accumulation path against an actual HTTP server, the same gap this file's own
  header comment already explains unit tests can't close on their own.
- The `FEIHOA_LIVE_TEST`-gated describe block (`~L255`, unchanged mechanism — still skipped by
  default, still requires real credentials) continues to work unmodified in shape; only the
  request it sends now includes `stream: true` via Phase 2's change. Note in this phase (not a
  requirement to act on): this dev environment currently has a real `FEIHOA_API_KEY` in Doppler,
  so `FEIHOA_LIVE_TEST=1` can actually be run here manually as a real-world sanity check before
  calling this plan done — genuinely optional, not gating.

**Tests:** The updated fixture and live-gated block themselves are the test changes for this
phase — no separate test-of-the-test needed beyond running the suite.

**Observability & rollback:** N/A — test-only phase, no production code paths touched.

**Acceptance:** `raw-chat-model.integration.test.ts` passes with the SSE-emitting fixture; the
`RawChatModel` contract suite (fixed prompt → parses to expected shape, reports usage) passes for
Feihoa exactly like every other adapter in that shared suite.

## Security review

- **SSE parsing is new input-handling surface.** A malformed/adversarial frame (bad JSON, an
  oversized single frame, a frame with unexpected structure) must fail closed into the existing
  malformed-response error shape (status + byte length only, never content) — Phase 2's tests
  cover this explicitly; no new content-leakage vector beyond what the non-streaming path already
  guarded against.
- **Unbounded stream length is a new, real risk the old single-shot body didn't have in the same
  way** (a compromised/MITM'd endpoint can stream indefinitely, not just return one oversized
  blob) — closed by the accumulated-byte-length cap in Phase 2 (see Assumptions for the proposed
  1MB default), extending rather than duplicating the original plan's already-deferred
  cross-adapter "unbounded body size" follow-up.
- **`FeihoaStreamStalledError`'s message must carry only what's needed to debug** (which layer,
  how long since the last chunk) **and never partial generated content** — the same discipline
  `logEnrichmentFailure` (`ingest-pipeline.ts`) already depends on for every other Feihoa error
  type, since it logs `.message` directly in tenant-facing structured logs.
- **Longer-lived connections (up to the new ~35-minute ceiling) hold a Node HTTP client
  connection and an in-memory accumulation buffer open for longer than before.** Bounded by the
  new byte-length cap and the existing per-document sequential processing in `sync-container.ts`
  (unchanged, still one call in flight per sync tick, never parallelized by this plan) — no new
  unbounded-concurrency exposure, just a longer per-call hold time than the old 3-minute ceiling
  allowed, which is the direct, accepted consequence Phase 1's ADR amendment names explicitly.
- **Idempotency-Key handling is unchanged and, if anything, lower-risk than before**: it's still
  generated once per logical call and reused across every pre-first-chunk retry attempt (Phase 2
  doesn't touch this), and the new terminal-once-streaming policy means it's never reused for a
  *mid-stream* retry the way an uninformed redesign might have introduced — fewer duplicate-
  submission opportunities than the old design implicitly risked, not more.
- **Cross-tenant confidentiality/availability posture is unchanged** from ADR 0008's own Security
  Review — this plan doesn't touch which tenants' content reaches Feihoa or how `sync-container.ts`
  schedules across tenants, only how one already-authorized call is transported and bounded.

## Compatibility & rollout

- **Config-additive, not breaking.** `FEIHOA_CHUNK_GAP_TIMEOUT_MS` is a new optional var with a
  sensible default (30s, per the docs); existing `FEIHOA_MAX_QUEUE_WAIT_MS`/
  `FEIHOA_REQUEST_TIMEOUT_MS` overrides, if any deployment has set them explicitly, keep working
  — only the *default* values change, and only for deployments that haven't overridden them.
- **Behavior change deployments should be aware of:** `INDEXING_LLM_PROVIDER=feihoa` deployments
  will now tolerate (and expect) individual generations taking up to tens of minutes rather than
  a few, per Phase 1's ADR correction — this is a real shift in expected sync-tick latency for
  any container being synced through Feihoa, not a silent one; the ADR amendment is where this
  gets recorded as the source of truth.
- **No schema changes.** Nothing here touches Postgres, pgvector, or Apache AGE.
- **Rollout is code + config + restart**, same posture as the original plan — no flag needed
  beyond what `INDEXING_LLM_PROVIDER=feihoa` already gates; a deployment not opted into Feihoa
  sees no behavior change at all from this plan.
- **Rollback** is a straight revert of the Phase 2 code change (back to the in-session-patched
  single-shot-JSON version, which is itself a real, working, tested state — not a broken
  intermediate) plus reverting Phase 1's ADR amendment if the streaming-based redesign is
  abandoned entirely, not just paused.

## Amended (2026-09-01) — byte-cap unit correction and chunk-gap timeout margin

Root-cause investigation of real production failures found two defects in what this plan actually
shipped, both corrected in code (`packages/llm-provider/src/chat-model/feihoa.ts`) without
reopening this plan's phased structure:

- **The "Assumptions" section's proposed 1MB accumulated-byte cap was measuring the wrong unit.**
  It was enforced against RAW, undecoded wire bytes read directly from `reader.read()` — BEFORE
  `decoder.decode()`/`parser.feed()` — not the decoded `delta.content` text a caller actually
  receives. DB investigation of real failures found tiny (~1.4KB) source chunks from PHP
  translation files failing this cap: Layer 4's entity-extraction output amplifies a small source
  chunk into a much larger JSON response, and every SSE frame repeats its own per-token envelope
  overhead (`id`/`object`/`created`/`model`/`choices[].index`/`finish_reason`, etc.) on top of the
  actual generated content — none of which the cap's original intent ("is the actual output too
  big") cared about, but all of which counted against the raw-byte cap. Fixed by splitting into
  two independent caps:
  - `MAX_ACCUMULATED_CONTENT_BYTES` (4MB) — the cap that now actually matters, measured via
    `Buffer.byteLength(deltaContent, "utf8")` and incremented only when real `delta.content` is
    appended, inside the SSE event handler. Raised from the original 1MB proposal to 4MB, sized
    for Layer 4's exhaustive-extraction shape (a chunk producing dozens of
    entities/relationships, each with a full per-relationship context object).
  - `MAX_ACCUMULATED_RAW_BYTES` (15MB) — kept as a separate, much higher defense-in-depth
    backstop, preserving the original "Security review"'s actual threat model: a truly
    runaway/malicious stream that never produces parseable content at all (endless
    comment/keep-alive lines, or a compromised/MITM'd endpoint streaming garbage indefinitely).
    A content-based cap alone would never catch this case, since it never accumulates any real
    content.
  - `feihoa.test.ts` gained fixtures modeling realistic per-chunk SSE envelope overhead (not the
    prior minimal `{choices:[{delta:{content}}]}` shape) to exercise both caps against something
    resembling real wire format.
- **`FEIHOA_CHUNK_GAP_TIMEOUT_MS`'s default (30s) had zero safety margin over the documented
  figure it was taken directly from**, unlike `FEIHOA_MAX_QUEUE_WAIT_MS` (deliberately given
  headroom over its own documented 30-minute figure — 35 minutes — per this plan's own
  Assumptions above). Firing this timeout is unconditionally terminal
  (`FeihoaStreamStalledError`, never retried) and orphans the server-side generation, which
  continues occupying Feihoa's single per-account concurrency slot (see the file's own
  `account_concurrency_limit` discussion). A knife-edge default meant ordinary network jitter
  could spuriously abort a healthy stream. Raised to 75 seconds — the same "floor with headroom,
  not a knife-edge default" posture already applied to the queue-wait ceiling — while still
  catching a genuinely stalled stream well before `maxQueueWaitMs`'s much longer backstop.

Neither correction reopens this plan's Phase 1-4 structure or its Security Review's conclusions —
the review's stated threat model (unbounded stream length as a new risk the old single-shot body
didn't share) is unchanged; only the cap's measured unit and the chunk-gap timeout's margin were
wrong in the shipped implementation. A third, structurally distinct issue found in the same
investigation — no client-side concurrency admission control across indexing's three shared
enrichment consumers — is out of this plan's scope entirely (it predates this plan and isn't a
streaming-transport concern); see `docs/adr/0008-indexing-scoped-llm-provider.md`'s own
2026-09-01 amendment for that fix.
