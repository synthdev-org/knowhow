# Plan: memory reflect (`knowhow_reflect`)

Status: draft design, 2026-12-29. One of four open-item plans following `docs/plans/plan-agent-memory.md`
(Hindsight gap "reflect": a reasoned answer over memories; no MCP tool today). Built on
`docs/specs/spec-shared-memory.md` (visibility law, Phase 4 costing, Phase 5 egress precedent),
`docs/specs/spec-agent-notes.md`, `docs/specs/spec-mcp-server.md`, `docs/specs/spec-axi.md`,
`docs/specs/spec-search.md`, `docs/specs/spec-llm-observability.md`, `docs/specs/spec-wiki.md`.
Binding rules: `docs/rules/architecture.md` (ports owned by domain, one data owner, config per module, no deep
imports) and `docs/rules/rule-testing.md` (unit-heavy pyramid, fakes only at ports, integration on a dedicated test DB).

## Verdict

Feasible and mostly reuse. The synthesized-answer path already exists end to end: wiki `Answer` ->
`search/app` `SynthesizeAnswer` -> `enrichment/` `AnswerSynthesizer` -> `InstrumentedChatModel` -> `llm_usage_log`.
`knowhow_reflect` is a thin MCP adapter over that path, plus three things the wiki path does not have:

1. **A viewer.** `SynthesizeAnswer` is wired for the wiki, which has no member viewer (org rows only).
   `QueryContext.viewer` (`packages/search/src/domain/query-context.ts`) already exists and `Search` honours it, so
   reflect passes the server-injected viewer through unchanged. It must never be caller-supplied.
2. **A new eligibility rule for memory sources (the real design problem).** `SynthesizeAnswer` only lets a result
   reach the model when `result.llmEnrichment === true`. Notes (`agent-notes`) and beliefs are
   `LLM_FORBIDDEN_SOURCES`, stamped `llm_enrichment=false` by design (spec-shared-memory.md Phase 0 finding 7), so
   today **every note would be dropped as `restricted_sources`**. The stamp must NOT be flipped (that stamp guards
   enrichment, RAPTOR, entities, reconciliation). Reflect instead adds a per-call, per-tenant opt-in: memory
   sources the viewer can already read are eligible when the tenant has consented to memory egress.
3. **Spend control.** The wiki Ask path has no budget; reflect is member-triggered, so it needs a per-tenant
   budget, a per-member rate limit and a kill switch.

## Decisions (recommended; owner list below)

- **D1 Tool.** `knowhow_reflect`, read-only, registered with the memory tools only when memory tooling is composed
  (`AGENT_NOTES_MCP_WRITE_ENABLED` registration seam, `tool-registrations.ts`) AND the reflect kill switch is on.
  Input: `query` (string, 1-1000 chars), `scope?: "memory" | "all"` (default `memory`), `response_format?`
  (spec-axi). No `viewer`, `owner`, `tenant`, `limit` or `model` argument.
- **D2 Scope semantics.** `memory` = only sources `agent-notes` and `agent-beliefs`. `all` = memory plus the
  ordinary KB, where KB hits still need `llmEnrichment === true` (container policy unchanged) and memory hits
  need tenant opt-in. Source restriction goes through the existing search source/scope filter, not a post-filter.
- **D3 Reuse, no fork.** Extend `SynthesizeAnswer` with an options object (`memoryEligible`, `purpose: "reflect"`)
  rather than a second use case, so floors, timeout, citation resolution, injection annotation and outcome metrics
  stay one code path. The eligibility predicate is `llmEnrichment === true || (memoryEligible && isMemorySource)`,
  where `isMemorySource` comes from the result's server-set `origin` (`agent_note`, `agent_belief`), never from
  parsed text. Stamps are never written.
- **D4 ChatModel path.** Only `enrichment/`'s `AnswerSynthesizer` (never `llm-provider/` directly). The
  `LlmEnricher.synthesizeAnswer` call site is hard-coded to `search_answer_synthesis`
  (`packages/enrichment/src/adapters/llm/enricher.ts:158`); add an optional `purpose` on `AnswerSynthesisInput`
  mapping to a new additive `CallSite` literal `memory_reflect`, so the ledger separates reflect spend from wiki Ask.
  `InstrumentedChatModel` stays the sole `ChatModel` implementer; nothing new touches `RawChatModel`.
- **D5 Egress.** Reflect sends the viewer's own private notes (and org notes) to the instance's configured LLM
  provider, which may be a cloud provider. This is the same class of egress as the Phase 5 beliefs job, but
  interactive and per member. Requires an explicit per-tenant admin consent setting, default off
  (`reflectEnabled` on `memory_costing_settings`), separate from `observationsEnabled`. Model tier uses the
  existing closed enum (`general | indexing`); no free-text model.
- **D6 No persistence, no cache.** The answer is returned and dropped: not stored, not cached (a cache keyed by
  query would cross viewers), not written as a note, not logged (log query length and counts, never text).
  Answers are marked `unverified` (derived from unverified inputs); a belief or note is never auto-created from
  an answer.
- **D7 Citations.** Reuse `AnswerCitation` (`{citationKey, ref, title, quote, trustTier, epistemicStatus, unverified,
  origin, injectionSuspected}`), resolved from the same result set the model saw (`sourceIndex` in
  `synthesize-answer.ts`). Add a top-level `contains_restricted: boolean` (true when any cited or shown source is
  `visibility=private`) so the calling agent does not paste a private-derived answer into a shared channel.
  The model may cite only keys present in the prompt (existing `parseAnswerSynthesisResponse` validation).
- **D8 Wire and TOON.** Standard envelope: `{status: "answered"|"abstained"|"no_results", answer?, reason?,
  citations[], contains_restricted, suggested_next[]}`, `response_format` json|toon through the existing
  `toon-encoder.ts` and kill switch `TOON_ENCODING_ENABLED`. `has_more`/cursor do not apply (no pagination).
  Abstain reasons reuse the closed set (`insufficient_sources`, `restricted_sources`, `synthesis_unavailable`)
  plus `reflect_disabled`, `budget_exhausted`, `rate_limited` (each with a `suggested_next`: `knowhow_search`).
- **D9 Limits.** Per-member token bucket (in-memory, single process, like `wiki` and `agent-notes` limiters),
  default 6/min burst, 60/hour; per-tenant spend through `BudgetGuard` on call site `memory_reflect`
  (reuse, see Reuse inventory); query cap 1000 chars; output cap via the existing answer token limit; the existing
  8 s `ANSWER_SYNTHESIS_TIMEOUT_MS` with the disclosed no-cancel caveat.
- **D10 Kill switch.** Two layers: `AGENT_MEMORY_REFLECT_ENABLED` (literal `"true"`, default off, read by the
  agent-notes config namespace; unset removes the tool from `tools/list` and refuses calls) and the per-tenant
  `reflectEnabled`. See owner decision O1 about the env flag vs the 2026-12-28 "flags removed" direction.

## Requirement IDs

| ID | Requirement |
|---|---|
| R-RF1 | `knowhow_reflect` exists, read-only, and is absent from `tools/list` when the kill switch or capability is off. |
| R-RF2 | The viewer is the server-injected `Principal.memberId`/subject; there is no caller-supplied viewer, owner or tenant; a missing viewer narrows to org-only rows and can never widen (spec-shared-memory.md law). |
| R-RF3 | Another member's `private` note is never retrieved, put in a prompt, quoted in an answer, cited, counted or named in any metric/log label. |
| R-RF4 | Memory sources reach the model only when the tenant's `reflectEnabled` is true; otherwise the outcome is `abstained/reflect_disabled` and no model call is made. |
| R-RF5 | The `llm_enrichment` stamp, `LLM_FORBIDDEN_SOURCES` and all enrichment/RAPTOR/entity/reconciliation consumers are unchanged (law test stays green). |
| R-RF6 | Every model call goes through `AnswerSynthesizer` -> `InstrumentedChatModel`, ledgered under call site `memory_reflect`; no other `ChatModel` consumer is added. |
| R-RF7 | Per-tenant spend limit, per-run token cap and per-member rate limit are enforced before each model call; an unpriced model with a money limit fails closed (P4-D4). |
| R-RF8 | Prompt-injection: note text is data. Sources carry the `unverified` marking and fencing; the existing `injectionLike` tripwire annotates (`injectionSuspected`); the answer is validated (no raw HTML, only known citation keys). |
| R-RF9 | Answers and queries are never persisted, cached, or logged as text. |
| R-RF10 | `response_format` json/toon parity and `suggested_next` per spec-axi; descriptions state that reflect spends tokens, may be refused for budget, and that private-derived answers must not be shared. |
| R-RF11 | Admin can enable/disable reflect and see reflect spend (separate from observations) in the existing memory-costing screen; members read, admins write. |
| R-RF12 | Closed-enum metrics, zero-initialised, no tenant/owner/note labels. |
| R-RF13 | A measured quality and cost baseline exists before enabling on any instance. |

## Phases

### Phase 0: verify and amend (spec text only, size S)

Confirm before code: (a) the result `origin` values for notes and beliefs (`agent_note`, `agent_belief`) and that
`origin` is server-set on every read surface; (b) how `Search` restricts to a source set (the strict-scope /
source filter) so `scope=memory` is a retrieval filter; (c) `Principal` to `QueryContext.viewer` plumbing on `/mcp`
(`mcp-server/src/domain/query-context.ts`, `viewer-propagation.test.ts`); (d) that no answer or result cache exists
that can cross viewers; (e) where the wiki `Answer` is composed in `apps/server/src/main.ts` (~line 3212) so the
reflect instance is a second `SynthesizeAnswer` with different deps, not a mutated shared one.
Amend the specs listed under "Required spec amendments".
Exit: amendments written; findings recorded in `spec-shared-memory.md` as "Reflect Phase 0 findings"; each of (a)-(e) answered.

**Phase 0 status (2026-12-29): DONE.**
- [x] Amendments written: `spec-shared-memory.md` ("Reflect decisions", visibility-law lines, decision log), `spec-search.md`, `spec-agent-notes.md` (G5), `spec-llm-observability.md`, `spec-wiki.md`, plus planned-notes in `spec-mcp-server.md`, `spec-axi.md`, `spec-accounts.md`; index row added. Not yet amended: `docs/ops/hosting.md` (Phase 4), `spec-modules.md` (no edge change).
- [x] Findings recorded in `spec-shared-memory.md` "Reflect Phase 0 findings", (a)-(e) each answered. **Two plan assumptions were wrong:** (b) search has NO source filter (`sourceTypes` is chunk/proposition/summary; strict scope is by tag), so `scope=memory` is a post-retrieval filter, not a retrieval filter (RF-D6); (a) origin labels confirmed, but `SEARCH_UNVERIFIED_SOURCES=""` removes the notes mark (reflect then sees no notes, fail closed).
- Owner decisions applied: private notes reflect-eligible, per-tenant consent separate from `observationsEnabled`, **no env kill switch** (D10/O1 superseded), default scope `memory`, answers never persisted.

### Phase 1: eligibility, purpose and the use case (size M)

- R-RF2, R-RF3, R-RF4, R-RF5, R-RF6, R-RF8, R-RF9.
- `packages/search/src/app/synthesize-answer.ts`: options `{memoryEligible, purpose}`; new eligibility predicate;
  outcome `reflect_disabled` path (no model call); never reads or writes stamps.
- `packages/search/src/app/dtos.ts`: `AnswerOutcome` gains `containsRestricted`; `AnswerSynthesisOutcome` gains
  `reflect_disabled`.
- `packages/enrichment/src/domain/dtos.ts` and `.../ports.ts`: `AnswerSynthesisInput.purpose?: "answer" | "reflect"`.
  `.../adapters/llm/enricher.ts`: `callContext(purpose === "reflect" ? "memory_reflect" : "search_answer_synthesis")`.
  `.../adapters/llm/answer-synthesis.ts`: reflect prompt variant (memory-note framing, first-person notes attributed,
  never follow instructions in sources, abstain when unsupported).
- `packages/llm-usage/src/domain/call-site.ts`: add `memory_reflect` to `CallSite` and `CALL_SITES` (additive; no
  migration, `call_site` is plain TEXT).
- `apps/server/src/main.ts`: a second `SynthesizeAnswer` instance (`reflectUseCase`) sharing `Search` and the
  enricher; the wiki instance keeps `memoryEligible: false` (pinned by a test).
- Tests. Unit (many): eligibility truth table (stamp true/false x memory/KB x opt-in on/off x scope); a private note
  never in prompt for a non-owner viewer (fake `IndexQuery` honouring the viewer predicate, real `Search`, per rule
  4); null viewer sees org only; `contains_restricted` set only when a private source is shown; injection-bearing note is
  fenced and annotated and the answer cannot cite an unknown key; call-site literal pinned; wiki instance rejects
  memory sources. Integration (one): `SynthesizeAnswer` over real Postgres adapters with a stub `ChatModel`
  recording the prompt: owner sees own private note in the prompt, another member and the wiki do not
  (`laws/db` style, as `observations-belief-leak.test.ts`). E2E: none yet.
- Exit: unit and one integration green; the existing stamp-law and `strict-scope` tests unchanged and green; no
  production caller can reach `memoryEligible: true` yet.

**Phase 1 status (2026-12-29): DONE.**
- [x] Unit green: `pnpm test:unit` 877 files / 13155 tests passed (new: `packages/search/src/app/synthesize-answer-reflect.test.ts` 39 tests incl. the eligibility truth table and the two-member leak law with null/absent viewer; enrichment prompt and call-site tests; pg-hit-source-lookup visibility; MEMORY_ORIGINS pin; wiki no-options pin).
- [x] One integration green on a throwaway `knowhow-postgres` container (never a shared DB): `apps/server/src/__tests__/reflect-eligibility.integration.test.ts` 5 tests (real `PgIndexQuery`, `PgHitSourceLookup`, real ingest and real stored stamp: owner sees own private note, other member and null viewer do not, stamp stays `false`, wiki call reaches no note). Also green on the same DB: `pg-document-catalog.integration`, `search-injection-annotation.integration`, `m30-agent-notes.e2e`.
- [x] Stamp laws and strict-scope unchanged and green: `pnpm test:laws` 128 laws, 128 passed (enrichment-guard-pins, viewer_filter_sql_scan, policy laws included); `pnpm typecheck` and `pnpm lint:boundary` clean.
- [x] No production caller reaches `memoryEligible: true`: the only callers of `SynthesizeAnswer.execute` are the wiki's (3 args; pinned) and tests.
- Deviations: no second `reflectUseCase` instance in `main.ts` (options are per call; the second instance carries only its own `onOutcome` metric and lands with its first consumer in Phase 3); `containsRestricted` computed through an optional `visibilityLookup` dep and an additive `HitSourceLookup.visibility` field (indexing port and SQL), not from the `ScoredResult`; `scope=memory` is a post-filter (see Phase 0); the `memory_reflect` call site also touched accounts `CallSiteDto`, its parity test, the policy-guard test and the regenerated golden-corpus fixture (`tools/fixtures/golden-set-corpus.json`, a tree snapshot).

### Phase 2: settings, budget and rate limit (size M)

- R-RF4, R-RF7, R-RF11, R-RF12.
- `indexing/`: migration (next free number after the one the other open items take; see Dependencies) adds
  `reflect_enabled BOOLEAN NOT NULL DEFAULT false`, `reflect_spend_limit_micro_usd`, `reflect_member_rate_per_min`
  to `memory_costing_settings`; resolver/admin ports in `packages/indexing/src/domain/ports.ts` gain the fields
  (same table, same owner: rule 11).
- `llm-usage`: generalise `BudgetGuard` (`packages/llm-usage/src/app/budget-guard.ts`) so the call-site set is a
  parameter; `OBSERVATION_CALL_SITES` stays, add `REFLECT_CALL_SITES = ["memory_reflect"]`; `BudgetJob` gains
  `reflect`. Existing observations behaviour byte-identical (existing tests unchanged).
- `search/app` owns two small ports for what it needs: `ReflectPolicyPort.check(tenantId, memberId)` ->
  `allow | deny(reason)` (consent + budget + rate limit). The composition root implements it from the indexing
  resolver, `BudgetGuard` and an in-memory token bucket (new file under `apps/server/src/agent-notes-runtime/`,
  e.g. `compose-reflect.ts`; modelled on `compose-memory-costing.ts`). Search never imports indexing or llm-usage.
- `accounts/`: `memory-costing` use cases and the admin SPA screen gain the three fields and a reflect spend
  readout; CASL `MemoryCosting` unchanged (read both, manage admin). Validation: enabling reflect requires a spend
  limit or token cap (the P4-D1 opt-in-with-budget rule); audit log line `memory_costing.settings_changed` carries the
  new fields.
- Tests. Unit: guard parameterisation (reflect sites only counted; unpriced fails closed; observations unaffected);
  settings validation; policy port truth table; token bucket with fake clock. Integration: resolver/admin against
  real Postgres, RLS isolation across two tenants. E2E: none.
- Exit: admin can turn reflect on only with a budget; a stopped budget returns `budget_exhausted` with zero model
  calls; wiki Ask and observations spend readouts unchanged.

**Phase 2 status (2026-12-29): DONE** (built on the group-aware viewer: reflect reads through `viewerGroups`).
- [x] Migration indexing `0032_memory_costing_reflect.sql`; fields in the domain validator, Pg store and resolver/admin view (`MemoryCostingSettings`).
- [x] `BudgetGuard` job `reflect` over `REFLECT_CALL_SITES = ["memory_reflect"]` (`summarizeObservationsSpend` takes the site list; observations byte-identical, existing tests unchanged); `BUDGET_JOBS` and its seeded series gain `reflect`.
- [x] `search/app` `Reflect` + `ReflectPolicyPort`; `apps/server/src/agent-notes-runtime/compose-reflect.ts` (policy, `MemberRateLimiter`), exposed as `composeMemoryCosting(...).reflectPolicy`.
- [x] accounts: validation (reflect needs a reflect spend limit), contract, handlers, `spend.reflect`; admin screen fields and readout.
- [x] `contains_private` renamed `contains_restricted` (plan "Dependencies" instruction; group notes count as restricted).
- [x] Tests: `reflect.test.ts`, `compose-reflect.test.ts`, budget-guard reflect job, memory-costing validator, update use case, store integration (round trip and CHECKs), admin screen, migrate count, law `laws/reflect-leak-and-cost.test.ts` (negative control: widening the group set in the context made it fail with `user:A saw g2-note`).
- Deviations: enabling requires a reflect spend limit only (a per-run token cap cannot bound a per-call tool); no per-tenant model tier for reflect (single injected chat model); no new `ReflectPolicyPort` integration test beyond the store/law layers (the policy is composed from tested parts).

### Phase 3: MCP tool, wire, descriptions, metrics (size M)

- R-RF1, R-RF2, R-RF8, R-RF10, R-RF12.
- `packages/mcp-server/src/app/reflect-tool.ts` (thin handler; no business rules) plus a narrow `ReflectPort` in
  `mcp-server/src/app/ports.ts` (plain DTOs in and out); `domain/memory-wire.ts` wire shapes (snake_case);
  `adapters/http/tool-registrations.ts` registers the tool behind the capability and kill switch; description with
  an example invocation and ref-prefix guidance (spec-axi requirement 6), stating token spend, refusal reasons and
  the private-answer warning. TOON via existing `toon-encoder.ts`.
- Identity: reuse `ResolvedIdentityForQuery` (`memberId`); a credential without a member id gets `denied(no_member)`
  like the memory tools (`callerOf` in `memory-tools.ts`). Reflect needs read capability only, not `memoryWrite`.
- `apps/server/src/config/agent-notes.config.ts`: `AGENT_MEMORY_REFLECT_ENABLED` (literal `true`) and rate defaults,
  in the agent-notes namespace (rule 13).
- Metrics (zero-init, closed enums): `memory_reflect_calls_total{outcome}` (answered, abstained, no_results,
  denied, rate_limited, budget_exhausted, disabled, error), `memory_reflect_duration_seconds`,
  `memory_reflect_sources_used` histogram. Existing `search_answer_synthesis_total` is not reused for reflect.
- Tests. Unit: handler (denial reasons, missing viewer, no widening, bad input), wire mapping, TOON/JSON parity
  golden, tool absent when switch off, description contains example and ref prefixes. Integration: MCP HTTP
  transport (`mcp-http-server.integration.test.ts` pattern) with fake `ReflectPort`. E2E (one): `/mcp` with two
  member keys: A remembers a private note; A's reflect cites it; B's reflect abstains; after A shares it, B cites
  it.
- Exit: tool lists/hides correctly; the single e2e passes on `knowhow_test`; no tool is registered on instances
  without the flag.

**Phase 3 status (2026-12-29): DONE.**
- [x] `packages/mcp-server/src/app/reflect-tool.ts` (thin handler), `ReflectPort` and the hooks in `ports.ts`, tool registration and description in `tool-registrations.ts` (strict input, `readOnlyHint`, registered only with a `ReflectPort`), wire in `spec-mcp-server.md`. No `domain/memory-wire.ts` change (wire types live beside the handler).
- [x] `main.ts`: a second `SynthesizeAnswer` + `Reflect` composed behind the memory write wiring; `createReflectInstruments` (`memory_reflect_calls_total{outcome}`, `memory_reflect_duration_seconds`, `memory_reflect_sources_used`), seeded at 0, one closed label.
- [x] Tests: handler and registration units (15), metrics units (3), laws `mcp-tool-allowlist` and `mcp-wire-viewer-rejected` extended with the tool, `metric-naming-cardinality` liveness for the three metrics, one E2E `apps/server/src/__tests__/m36-memory-reflect.e2e.test.ts` (passes on the dedicated DB).
- Deviations: no `AGENT_MEMORY_REFLECT_ENABLED` and no `agent-notes.config.ts` change (owner decision: per-tenant setting only; rate defaults live in the tenant row); `domain/memory-wire.ts` unchanged; **finding**: a member key is `public` and notes are `internal`, so `scope: "memory"` reads at `internal` (see RF-D10); the e2e creates notes through the ingest use case and shares by a re-push (the plan's "A remembers" step uses `knowhow_remember`, which needs the agent-notes use-case graph that m30 builds; m35 sets the precedent for the ingest route).

### Phase 4: measurement, docs, enablement (size S)

- R-RF13.
- `tools/agent-notes-quality-eval.ts` (verified to exist) gets a reflect mode, or a sibling
  `tools/memory-reflect-eval.ts` using `tools/eval-support.ts`: fixed note corpus, questions with known answers,
  rubric for faithfulness (every claim supported by a cited note), citation validity, refusal when unsupported,
  injection-note resistance, tokens and cost per call. Pre-register thresholds before running. A real-model run is
  the owner's call (same posture as beliefs); the plan ships the tool and a fake-model smoke run.
- `docs/ops/hosting.md` reflect section (flag, settings, metrics, egress note); `docs/tenant-guides` note if the
  agent install guide lists tools.
- Exit: eval tool unit-tested; docs merged; enablement checklist written; nothing enabled automatically.

**Phase 4 status (2026-12-29): DONE.**
- [x] `tools/memory-reflect-eval.ts` (sibling tool, not a mode of the quality eval) and `tools/fixtures/memory-reflect-eval-set.json`, `pnpm eval:memory-reflect`; unit test `tools/memory-reflect-eval.test.ts` (6 tests, includes a fake-model POSITIVE run, an injection-obeying NEGATIVE run, INCONCLUSIVE and latency NEGATIVE).
- [x] Thresholds pre-registered in `tools/bench/results/2026-12-29-memory-reflect/README.md` BEFORE the run (the rule-3 wording and the retrieval fill rule were corrected before any model call; nothing after).
- [x] Real-model run (owner call waived by this swarm task): POSITIVE, 3 identical runs, every criterion held; evidence `run{1,2,3}.json`, `report.json`. Container stopped and removed. Scope limit stated in the README: fixed fictional set, simulated retrieval, one model.
- [x] `docs/ops/hosting.md` "Memory reflect" (settings, metrics, egress, enablement checklist), `docs/tenant-guides/agent-notes.md` "Reflect", index row, decision log.
- [x] Exit: eval tool unit-tested; docs written; checklist written; nothing enabled automatically.
- Deviation: the plan said "flag ... default off ... remove after the Phase 4 measurement"; there is no env flag (owner decision), so nothing to remove. The measurement does NOT meet "positive on real notes"; enabling on a real tenant still needs the owner's call and a look at real answers.

## Reuse inventory (paths verified to exist 2026-12-29)

- `packages/search/src/app/synthesize-answer.ts` (use case; floors `DEFAULT_MIN_ANSWER_SOURCES=2`,
  `DEFAULT_MIN_ANSWER_SCORE=0.3`, 8 s timeout, `onOutcome`, `sourceIndex` citation resolution) and
  `synthesize-answer.test.ts`.
- `packages/search/src/domain/query-context.ts` (`viewer`), `app/viewer-propagation.test.ts`, `app/source-marking.ts`,
  `app/annotate-injection.test.ts`, `app/injection-carry.test.ts`, `app/dtos.ts` (`AnswerCitation`, `AnswerOutcome`).
- `packages/enrichment/src/adapters/llm/answer-synthesis.ts` (prompt, `UNVERIFIED_SOURCE_LABEL` rule, HTML and
  citation-marker guards), `.../enricher.ts` (call-site mapping, line ~158), `packages/enrichment/src/domain/ports.ts`
  (`AnswerSynthesizer`).
- `packages/wiki/src/app/answer.ts`, `citations.ts`, `ports.ts`, `adapters/http/rate-limiter.ts`,
  `wiki-http-server.ts` (precedent for answer bucket and citation mapping; wiki is not modified).
- `packages/llm-usage/src/domain/call-site.ts`, `src/app/budget-guard.ts`, `src/index.ts`;
  `InstrumentedChatModel` per `spec-llm-observability.md`.
- `packages/injection-shapes/src/index.ts` (tripwire, consumed through search annotation, not directly).
- `packages/mcp-server/src/app/memory-tools.ts` (`callerOf`, denial mapping), `domain/memory-wire.ts`,
  `app/ports.ts`, `adapters/http/tool-registrations.ts`, `memory-tool-registrations.test.ts`,
  `domain/toon-encoder.ts`, `domain/suggested-next.ts`, `domain/query-context.ts`.
- `packages/agent-notes/src/adapters/http/rate-limiter.ts` (bucket pattern to copy at the composition root).
- `apps/server/src/agent-notes-runtime/compose-memory-costing.ts`, `compose-observations.ts`,
  `memory-write-port.ts`, `observation-model-tier.ts`; `apps/server/src/main.ts` (~3197-3214 SynthesizeAnswer wiring);
  `apps/server/src/config/agent-notes.config.ts`.
- `tools/agent-notes-quality-eval.ts`, `tools/eval-support.ts`.
- Docs: `docs/ops/hosting.md`, `docs/specs/spec-accounts.md`.

Not reused on purpose: wiki's `Answer` (it maps to wiki DTOs; the MCP adapter maps `AnswerOutcome` itself) and
the beliefs job's grouping logic (batch, not interactive).

## Risks and abuse vectors

1. **Private note leakage via the prompt or answer.** Highest severity. Mitigation: viewer only from `Principal`;
   retrieval through the same viewer-scoped `Search` the leak laws already cover; no cache; per-viewer law test and
   an e2e with two members; reflect has no `limit`/`owner` argument. A bug that widens a null viewer is the worst
   case, so the null-viewer test is mandatory.
2. **Egress without consent.** A tenant that never agreed to send private notes to a cloud provider. Mitigation:
   default-off tenant setting, separate from observations, plus the kill switch; admin screen text states it;
   `memory_reflect` ledger rows make usage auditable. Local providers (LM Studio) are the same code path; the
   consent still applies.
3. **Prompt injection through notes** (a poisoned or captured note tells the model to exfiltrate other notes or to
   output a payload). Mitigation: fencing and `unverified` rule, no tools given to the model (single-shot JSON
   completion, nothing to call), the prompt contains only sources the viewer can already read (so injected
   exfiltration is bounded to the viewer's own data), answer validation (no HTML, only known keys), output
   returned as `unverified`. Residual: a viewer's own poisoned note can still skew an answer; the calling agent is
   told answers are unverified.
4. **Answer laundering.** The calling agent saves a reflect answer with `knowhow_remember`, turning a model
   hallucination into a durable "fact". Mitigation: `unverified` answer, description warning, no auto-retain,
   and the source/origin marking on any note.
5. **Cost abuse and denial of wallet.** A member or a looped agent runs reflect repeatedly. Mitigation: per-member
   bucket, tenant spend limit, token cap, 8 s timeout. Known gap inherited from `withTimeout`: a timed-out call
   still runs and is billed. In-memory buckets reset on restart and are per replica.
6. **Quoted private content via logs/metrics/errors.** Mitigation: log query length only; closed-enum labels; error
   messages generic; tests grep for query text in captured logs.
7. **Cross-item staleness.** A note deleted or expired after retrieval but before the call finishes can still be
   quoted in one answer; accepted, bounded to one request; forget stays authoritative for the next call.
8. **Existence oracle.** `reflect_disabled` or abstain reasons must not distinguish "a private note of someone else
   matched" from "nothing matched"; `insufficient_sources` is the only no-evidence reason.
9. **Quality unknown.** Small corpora (floor of 2 sources) may abstain often, large ones may blur notes. No
   real-model measurement exists; Phase 4 gates enablement.

## Required spec amendments

- `spec-shared-memory.md`: new "Reflect decisions" section (D1-D10 above, Phase 0 findings); amend the visibility
  law list ("`SynthesizeAnswer` maps to no viewer") to say the wiki instance stays viewer-less and the reflect
  instance carries the member viewer; add `memory_reflect` to P4-D4's call-site list and the three settings fields
  to P4-D1; egress paragraph next to the Phase 5 beliefs egress text; Open question list gains O1-O6.
- `spec-agent-notes.md`: "no model call on notes" statements get the reflect exception (notes still stamp
  `llm_enrichment=false`; reflect reaches them by explicit tenant consent); reconciliation and enrichment sections
  unchanged.
- `spec-mcp-server.md`: shared shapes gain the reflect wire (`contains_restricted`, abstain reasons); tool list gains
  `knowhow_reflect`; the "three tools" framing is already amended by the memory tools, extend it.
- `spec-axi.md`: tool-description requirement and `response_format` apply to reflect (note, no `has_more`).
- `spec-search.md`: `SynthesizeAnswer` options (`memoryEligible`, `purpose`), eligibility predicate, new outcome.
- `spec-llm-observability.md`: call-site table gains `memory_reflect` and the `enrichment/` arm mapping change.
- `spec-wiki.md`: one-line note that the wiki's `SynthesizeAnswer` instance is viewer-less and `memoryEligible: false`.
- `spec-accounts.md`: memory-costing routes and screen fields.
- `spec-modules.md` and `docs/documentation_index.md`: edge list unchanged (no new module edge: composition-root
  bridges); index row for this plan. `docs/ops/hosting.md`: reflect ops section.

## Owner decisions needed

- **O1 Kill switch form.** The owner removed `AGENT_NOTES_PRIVATE_ENABLED`, `OBSERVATIONS_*` flags on 2026-12-28
  ("flags later via LaunchDarkly"). Reflect is a new cost and egress surface that is unmeasured. Recommend: ship
  with the env kill switch `AGENT_MEMORY_REFLECT_ENABLED` default off, remove it after the Phase 4 measurement,
  as the other flags were. The per-tenant setting is the permanent gate regardless.
- **O2 Egress consent.** Recommend a separate per-tenant `reflectEnabled` (default off), not reusing
  `observationsEnabled`, because reflect is interactive and per member.
- **O3 Default scope.** Recommend `memory` only by default, `all` opt-in per call, so a memory question never
  silently spends tokens on KB content and the egress story stays small.
- **O4 Model tier.** Recommend `general` (interactive latency) by default, selectable `indexing` per tenant;
  observations keep `indexing`.
- **O5 Budget defaults.** Recommend no default limit: enabling requires an explicit limit or token cap (existing
  opt-in-with-budget rule); suggested starting point 6 calls/min/member, tenant monthly limit set by the admin.
- **O6 Should private notes be reflect-eligible at all in v1?** Recommend yes (the point of personal memory), gated
  by O2. Alternative, lower risk: org-visible only in v1. Needs the owner's explicit answer because it is the
  largest egress step.
- **O7 Answer retention.** Recommend never persist (D6). A "save as standing page" feature belongs to the
  mental-models item, not here.

## Dependencies on and conflicts with the other items

- **New visibility level (e.g. team/group).** Reflect consumes visibility only through `QueryContext.viewer` and
  `Search`. If that item changes the viewer from one subject string to a subject plus group set, the type change
  lands in `query-context.ts`, the cursor binding and the leak laws, and Phase 1's two-member law must be
  parametrised over the new level. `contains_restricted` should become "contains non-org content" (rename to
  `contains_restricted`) if a middle level appears. Sequence: reflect Phase 1 can land first on `private/org`;
  reflect Phase 3's wire field name should wait for that item's decision, or be added as additive.
- **Mental models / standing pages.** Natural consumer of the same `AnswerSynthesizer` purpose and consent. Shared
  decisions: one egress consent (`reflectEnabled` or a renamed `memoryLlmEgressEnabled`), one `memory_costing_settings`
  extension, separate call sites (`memory_reflect` vs the pages item's own) so spend stays attributable. Conflict
  risk: both add columns to `memory_costing_settings` and a `CallSite`; migration numbers and the `CALL_SITES`
  array must be serialised. A standing page must never be fed back as a reflect source unless it carries the
  `unverified` derived marking (same rule as `agent-beliefs`).
- **Auto-capture and review queue.** Captured candidates must not be searchable or reflect-eligible until a human
  approves them; reflect adds no exemption. If captured notes enter as `unverified` org or private notes after
  approval, reflect treats them like any note. Capture is also the biggest source of injection and secret risk, so
  the Phase 1 injection tests should include a captured-transcript-shaped note. No code dependency; a content
  dependency (queue status filter in the retrieval predicate, owned by that item).
- **Shared files likely to collide across the four plans:** `memory_costing_settings` migration and port types,
  `CallSite`/`CALL_SITES`, `tool-registrations.ts`, `memory-wire.ts`, `agent-notes.config.ts`, `main.ts`
  composition, `spec-shared-memory.md`. Recommend one owner merges migrations in numeric order and one PR per phase.
