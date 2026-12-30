# Plan: memory mental models ("standing pages")

Status: draft, design only, 2026-12-29. Not built. Hindsight gap row "Mental models / pages". Sits on
`docs/specs/spec-shared-memory.md` (Phases 1-5 built) and `docs/plans/plan-agent-memory.md`. Binding rules read:
`docs/rules/architecture.md`, `docs/rules/rule-testing.md`.

## Verdict (read this first)

**Mostly already covered. Build one thin extension of the beliefs job, not a new subsystem, and only after the
owner has seen real-model belief quality.**

- A Phase 5 belief is already a derived, evidence-linked, viewer-scoped, budgeted, auto-refreshed document, stored as a
  plain `agent-beliefs` document that search, fetch and the wiki already read at no LLM cost per read.
- The one thing missing is **who chooses the question**. The beliefs job lets the grouping model decide what a group is
  about, so the result is unnamed, unstable ("depends on history", spec Phase 5 limit 9) and cannot answer "what is our
  retry policy?" on purpose. A mental model is a **belief whose subject, selector and name the human fixed**.
- Not distinct from: RAPTOR (document/chunk-tree summaries, public-by-source, indexing-owned, excluded for private
  documents), wiki pages (live render of search results, no viewer, org rows only), or the wiki `Answer` (one-shot,
  per request, costs tokens on every read). The honest delta is "pinned question plus pinned selector plus stable
  name", about 1 domain module in `agent-notes/`, 0 new tables, 0 migrations, 1 new call site.
- Do **not** build it if Phase 5 Step B stays unproven (real-model belief quality is unmeasured; plan-agent-memory
  Phase 5 record). A model is a belief with a different input; if beliefs are not worth enabling, models are not
  either. Gate: owner has enabled `observationsEnabled` on at least one real tenant and read the beliefs.
  Status 2026-12-29: Step B measured with a real local model, POSITIVE on the seeded 18-note set only (plan-agent-memory P5-14; spec decision log). The gate as written (real notes, owner has read real beliefs) is NOT met.

## Reuse inventory (all paths verified to exist 2026-12-29)

| Need | Reuse | Path |
|---|---|---|
| Job, drop-out, hash skip, delete-on-no-evidence | `ObserveNotes` | `packages/agent-notes/src/app/observe-notes.ts` |
| Scheduler, per-tenant isolation, min interval | `ObservationsScheduler` | `packages/agent-notes/src/adapters/scheduler/observations-scheduler.ts` |
| Ports (`NoteCorpus`, `BeliefStore`, `BeliefModel`, `BudgetGate`, `RunRecorder`) | agent-notes domain ports | `packages/agent-notes/src/domain/ports.ts` |
| Evidence parse, hash, `sourceId` | `belief-evidence.ts` | `packages/agent-notes/src/domain/belief-evidence.ts` |
| Render and parse belief header | `render-belief.ts` | `packages/agent-notes/src/domain/render-belief.ts` |
| Untrusted model output (schema, size, secret, injection) | `validate-belief-output.ts` | `packages/agent-notes/src/domain/validate-belief-output.ts` |
| Visibility grouping (never mix owners) | `belief-groups.ts` | `packages/agent-notes/src/domain/belief-groups.ts` |
| Note grammar (repo, tags, paths already exist: selector fields) | `grammar.ts` | `packages/agent-notes/src/domain/grammar.ts` |
| Remember/share/forget/expiry/caps/rate limits for the definition | note use cases | `packages/agent-notes/src/app/remember-note.ts`, `share-note.ts`, `forget-note.ts`, `expire-stale-notes.ts` |
| Writer-side corpus, stored beliefs | `PgNoteCorpusReader`, `BeliefDocumentLookup` | `packages/indexing/src/adapters/postgres/pg-note-corpus-reader.ts`, `packages/indexing/src/domain/ports.ts` |
| One viewer predicate on every read | `viewerFilterSql` | `packages/indexing/src/adapters/postgres/viewer-filter.ts` |
| Source constants, forbidden-from-LLM list | `scope.ts` | `packages/agent-notes/src/domain/scope.ts` |
| Budget, spend, call sites | `BudgetGuard`, `OBSERVATION_CALL_SITES` | `packages/llm-usage/src/app/budget-guard.ts` |
| Tenant settings, tier, intervals | `memory-costing.ts`, store | `packages/indexing/src/domain/memory-costing.ts`, `packages/indexing/src/adapters/postgres/pg-memory-costing-store.ts` |
| Model tier resolver | `observation-model-tier.ts` | `apps/server/src/agent-notes-runtime/observation-model-tier.ts` |
| Composition of the job | `compose-observations.ts` | `apps/server/src/agent-notes-runtime/compose-observations.ts` |
| Admin spend readout, CASL subject | accounts | `packages/accounts/src/app/get-memory-costing-spend.ts`, `packages/accounts/src/domain/authorization.ts` |
| Admin screen to extend | memory-costing screen | `packages/admin/src/screens/memory-costing/MemoryCostingScreen.tsx` |
| MCP memory tools, tool allowlist law | memory tools | `packages/mcp-server/src/app/memory-tools.ts`, `packages/mcp-server/src/adapters/http/tool-registrations.ts`, `laws/mcp-tool-allowlist.test.ts`, `laws/memory-tool-schemas.test.ts` |
| Laws to clone | derived-never-destructive, belief leak, budget stops | `laws/observations-derived-never-destructive.test.ts`, `laws/db/observations-belief-leak.test.ts`, `laws/memory-budget-stops-before-call.test.ts` |
| Wiki ingress has no viewer (org only) | wiki answer | `packages/wiki/src/app/answer.ts` |
| RAPTOR (not reused, see verdict) | | `packages/indexing/src/app/build-raptor-tree.ts` |

## Design

### What a model is

A **definition note**: an ordinary agent note (source `agent-notes`) that carries the tag `model`. No grammar change, no table.

- `key` = `model/<slug>` (existing key grammar allows `/`). The slug is the stable **name**.
- `title` = the display name. `body` = the **question** (the note body cap, 900 chars, bounds it; single chunk invariant holds).
- Selector = the note's own `repo` and other `tags` (evidence = notes whose repo equals the definition's repo, when set, and whose tags
  include every non-`model` tag of the definition; at least one of repo or one extra tag is required, so a model cannot be "all notes").
- Scope and visibility = the definition's own visibility. `private`: the model, its question and its page belong to the owner and its evidence is that
  owner's notes (private and org) only. `org`: evidence is org notes only (existing law: org derived from org).
- Everything the owner already has for notes works unchanged: `share`/`unshare`, `forget`, TTL expiry, caps, secret tripwire, `my_memories`.

Rejected alternative: a new `memory_models` table (indexing-owned, migration 0030, an accounts wrapper, routes). Costs a migration, a new
write surface and a second visibility implementation for something a tagged note already expresses. Revisit only if a model needs
fields a note cannot carry (per-model budget, per-model schedule).

### What the page is

One `agent-beliefs` document per definition, `sourceId` `model/org/<slug>` or `model/<ownerUuid>/<slug>` (distinct prefix from the
`org/<hash>` belief ids, so `BeliefDocumentLookup` consumers and the existing id parsers cannot confuse them). Header adds `Model: <ref of the
definition note>`, `Refreshed-At`, plus the existing `Derived-From` and `Evidence-Hash`. The name is stable; the evidence set changes the hash
and the body, not the id (the beliefs job's changing-id behaviour is deliberately not copied: a standing page keeps its ref).
Same marking as a belief: `unverified`, origin `agent_belief` (an owner decision below may add a `model` marker), LLM-forbidden source,
never grouped as evidence by the beliefs job, never derived from.

### Refresh and staleness

- Trigger v1: the existing scheduler tick only (`ObservationsScheduler`; per-tenant `observationsEnabled`, `minIntervalMinutes`). No write-time refresh and no
  refresh on read (cost and amplification; mem0 and Cognee moved away from write-time merging).
- A model is recomputed when its `Evidence-Hash` (selector result plus definition body hash) differs from the stored one. Unchanged = zero model calls.
- Staleness is shown, not hidden: the page carries `Refreshed-At`; the admin and `list` surfaces show age and `stale` when the evidence set
  changed since `Refreshed-At` (computed, no LLM). Budget stop leaves the old page in place with its old `Refreshed-At` (spec Phase 5 review fix 2: only lost evidence deletes).
- Delete rules reuse P5-D5: no evidence left, definition forgotten/expired/unshared-away, or owner removed deletes the page. A private page is
  deleted when its definition note is gone.

### Cost

One call per changed model per run, new call site `observations_model` added to `OBSERVATION_CALL_SITES`, so the existing budget guard, spend readout, tier resolver,
concurrency cap and per-run token cap apply without a settings migration. Models run after the beliefs groups in a run and consume what the budget leaves; a per-run model cap (config constant, default 10 per tenant per run) and a per-owner cap (default 5 private, 20 org per tenant) bound spend before the budget does.

## Phases

Sizes: S/M/L. No flag: the feature rides `AGENT_NOTES_ENABLED` plus each tenant's `observationsEnabled` (owner decision 2026-12-28 removed feature flags; no new flag). A kill switch is therefore the tenant setting plus a code-level constant cap of 0.

### Phase 0: decide and amend (S, text only)

- MM-0.1 Record owner decisions below. MM-0.2 Amend specs (list below). MM-0.3 Re-verify: `PgNoteCorpusReader` can return a note's repo and tags (else parse them from stored content as untrusted text, as `Disputes:` is). MM-0.4 Confirm `viewerFilterSql` needs no change for `model/...` source ids (the filter keys on `visibility` and `owner_subject`, not source id).
- Exit: spec text merged, decisions recorded, no code.

### Phase 1: definitions and refresh core (M)

| ID | Requirement | Files |
|---|---|---|
| MM-R1 | A definition is a note tagged `model` with key `model/<slug>`; the beliefs job excludes definition notes from grouping and from belief evidence | `packages/agent-notes/src/domain/belief-groups.ts`, new `domain/model-definition.ts` (+ test) |
| MM-R2 | Selector = repo and non-`model` tags; refuse a selector that matches everything; evidence order newest first, token-trimmed, at most `clusterSizeCap` notes | `domain/model-definition.ts`, `domain/belief-groups.ts` |
| MM-R3 | Visibility inheritance: private definition reads the owner's private plus org notes and writes a private page; org definition reads org notes only and writes an org page; a note with a contradicting `owner_subject` is excluded (P5 fix 5) | `domain/model-definition.ts`, `app/observe-notes.ts` |
| MM-R4 | Stable page id `model/<org|ownerUuid>/<slug>`, `Model:` and `Refreshed-At` headers; page rendered with the question as a quoted untrusted line, body fenced | `domain/render-belief.ts`, `domain/belief-evidence.ts` |
| MM-R5 | Recompute only when evidence hash or definition body hash changes; otherwise zero calls | `app/observe-notes.ts` |
| MM-R6 | New call site `observations_model` is budgeted, counted in spend, tier-resolved; budget stop keeps the old page | `packages/llm-usage/src/app/budget-guard.ts`, `apps/server/src/agent-notes-runtime/observation-model-tier.ts`, `compose-observations.ts` |
| MM-R7 | Model output validated like a belief (schema, size, secret, injection); the question itself is scanned at write (existing note tripwire) and again before use; rejected output writes nothing | `domain/validate-belief-output.ts` |
| MM-R8 | Drop-out: definition forgotten, expired, unshared away, owner removed, or no evidence deletes the page; delete-only pass runs even when refinement is skipped | `app/observe-notes.ts` |
| MM-R9 | Caps: models per owner, per tenant, per run (config constants); over-cap definitions are skipped and counted | `app/config.ts` |
| MM-R10 | Metrics closed enums, no tenant/owner/slug label: `memory_models_runs_total{outcome}`, `memory_models_pages_total{result}` (`written`, `skipped_unchanged`, `deleted`, `rejected`, `over_cap`), reusing the spend ledger for money | `apps/server/src/agent-notes-runtime/agent-notes-metrics.ts`, `packages/agent-notes/src/domain/notes-metrics.ts` |

Tests (pyramid, unit-heavy): unit for every MM-R in the domain/app files above, `observe-notes.test.ts` extended, `model-definition.test.ts` new, `validate-belief-output.test.ts` extended;
integration (real Postgres, `knowhow_test` only): one extension of `apps/server/src/agent-notes-runtime/observations.integration.test.ts` (page written, reread, deleted with definition; tenant B sees nothing);
laws: `laws/model-pages-derived-never-destructive.test.ts` (clone of `laws/observations-derived-never-destructive.test.ts`: definition note unchanged, page evidence a live subset, org page holds no private text, repeat run writes nothing, budget stop keeps the page, definition notes are never belief evidence),
`laws/db/model-page-leak.test.ts` (clone of `laws/db/observations-belief-leak.test.ts`: person B never reaches A's private page through search, fetch, list, count, related, wiki, export or a guessed ref; the page id leaks nothing); extend `laws/memory-budget-stops-before-call.test.ts` and `laws/policy-never-reaches-llm.test.ts` for the new call site and `agent-beliefs` pages.
E2E: extend `apps/server/src/__tests__/m30-agent-notes.e2e.test.ts` with one case (define, tick, search finds page, forget definition, tick, page gone). Exit: leak law green, typecheck, `lint:boundary` unchanged module graph, `lint:schema`, laws, integration on `knowhow_test` run one after the other; no migration expected (`laws/migration-lists-match-directory.test.ts` stays green).

### Phase 2: surfaces (M)

| ID | Requirement | Files |
|---|---|---|
| MM-R11 | MCP: `knowhow_model_define` (writes the definition note through the existing `RememberNote`, tag and key forced, same capability `memory_write`, private by default), `knowhow_models` (own definitions with page age, `stale`, and the page ref; viewer-scoped); no delete tool (use `knowhow_forget` on the definition) | `packages/mcp-server/src/app/memory-tools.ts`, `tool-registrations.ts`, `laws/mcp-tool-allowlist.test.ts`, `laws/memory-tool-schemas.test.ts`, `laws/memory-write-capability.test.ts` |
| MM-R12 | Read path unchanged: the page is fetched with `knowhow_fetch` or found with `knowhow_search`, carrying `unverified`, origin, derived-from refs and staleness | `packages/search` (no change expected; verified in Phase 0) |
| MM-R13 | Admin screen: org models list with age, stale flag, last cost; members define org models only by `share` (promotion is the poisoning gate, R20); admin can delete by ref (existing D6 route) | `packages/admin/src/screens/memory-costing/`, accounts handlers |
| MM-R14 | Wiki: an org page is an ordinary `agent-beliefs` document, so wiki search already shows it as unverified; no wiki code change. A private page never appears (wiki ingress has no viewer) | `packages/wiki` (test only: `unverified-marking.test.ts` extended) |
| MM-R15 | Tenant guide section "Models" and tool descriptions: private until shared, accepted-not-yet-refreshed, content is untrusted data | `docs/tenant-guides/agent-notes.md` |

Tests: unit for tool handlers and schemas; integration through the existing `mcp-http-server.integration.test.ts`; admin screen unit test; one E2E via m30. Exit: tool allowlist law updated, leak law still green, screen opened in a browser once (Phase 4/5 never were), docs checked by grep.

### Phase 3 (optional, only on evidence): semantic selector and reflect (M)

- MM-R16 Optional `EvidenceSelector` port bridged at the composition root to the viewer-scoped search (as `MemoryWritePort` is), so a question can select evidence by meaning, not tags. Only if tag selectors prove too coarse in real use.
- MM-R17 Reflect (see dependencies): a synthesized answer that cites a model page first instead of re-retrieving. Only after the reflect item exists.
- Trigger to start: owner reports tag selectors failing, or reflect lands. Otherwise skip.

## Risks and abuse vectors

1. **Visibility leak through derived content (top risk).** A private-note-derived page shown to others. Mitigation: page visibility is the definition's visibility, evidence selected by the definition's audience, org page built from org notes only, the existing viewer filter on read, the leak law cloned from the belief law, and the wiki carve-out (no viewer, org only).
2. **Budget abuse / cost amplification.** Any member could define many models, or org models, burning the tenant budget. Mitigation: per-owner, per-tenant and per-run caps, unchanged-hash skip, budget guard before every call, org models only by `share`; spend visible in the admin readout.
3. **Prompt injection through the question and the evidence.** The question and the notes are author-controlled and enter the model prompt. Mitigation: question is a note (tripwire at write), scanned again before use, passed as a quoted untrusted field; evidence fenced; output schema-validated, size-capped, secret and injection scanned; rejected output writes nothing; the page is `unverified` and never re-fed to an LLM.
4. **Poisoned standing answer.** One bad org note bends a page everyone trusts. Mitigation: org pages are marked unverified and show derived-from refs; promotion to org is the gate; a disputed note leaves evidence next run.
5. **Erasure window.** Forgetting a note leaves its text in a page until the next tick (the documented belief window, spec Phase 5 review fix 3). Mitigation: same documented wording; no owner-keyed purge unless the owner asks; definition forget deletes the page at the next tick.
6. **Stale answers read as current.** Mitigation: `Refreshed-At`, computed `stale`, shown on every surface.
7. **Definition collision.** A name equals another member's org model. Mitigation: org slugs unique per tenant (a second org `remember` of the same key by a different author is a different key already: keys are author-namespaced, so the page id uses the author uuid or `org` plus slug and an org slug conflict is refused at `share`).
8. **Scope creep into a second belief pipeline.** Mitigation: models are a mode of `ObserveNotes`, not a new job.

## Required spec amendments (Phase 0)

- `spec-shared-memory.md`: new "Mental models decisions" block (P6-D1...), D8/P5-D1 note that pages are beliefs with a fixed question; "Phase 5 as built" known-limit 9 cross-reference.
- `spec-agent-notes.md`: the `model` tag convention, `model/<slug>` key namespace, definition notes excluded from belief evidence.
- `spec-indexing.md`: `agent-beliefs` `sourceId` prefix `model/...` and the `BeliefDocumentLookup` contract (no new port expected).
- `spec-llm-observability.md`: call site `observations_model`.
- `spec-mcp-server.md`: two tools, annotations, capability.
- `spec-search.md`: only if marking changes (an owner decision below).
- `spec-wiki.md`: one line, org pages appear as unverified documents; no new surface.
- `spec-modules.md` and `docs/documentation_index.md`, `CLAUDE.md` summary line. `tools/module-graph.json` should not change (all inside `agent-notes/` and existing bridges); if it must, the boundary is wrong.

## Owner decisions needed

1. **Build at all?** Recommended: not until Phase 5 Step B is positive on real notes with a real model; then build Phases 0-2 only.
2. **Definition as a tagged note vs a new table.** Recommended: tagged note (no migration, reuses visibility, share, forget, expiry).
3. **Who may define an org model.** Recommended: any member defines privately, `share` promotes (admin approval not required, same gate as notes); admins can delete by ref.
4. **Refresh trigger.** Recommended: scheduler tick only; no refresh on write or read.
5. **Caps.** Recommended: 5 private per owner, 20 org per tenant, 10 refreshes per run; constants, no settings migration.
6. **Marking.** Recommended: keep origin `agent_belief` and `unverified` (no new origin value, so no search/MCP/wiki marking change).
7. **Stable page id vs hash id.** Recommended: stable `model/...` id (a standing page keeps its ref); the beliefs job keeps hash ids.
8. **Selector.** Recommended: repo plus tags in v1; semantic selector only in Phase 3 on evidence.

## Dependencies on or conflicts with other items

- **Reflect (synthesized answers):** complementary, not duplicate. Reflect answers a fresh question at read time and costs tokens per call; a model is a precomputed answer to a fixed question. Reflect should prefer a matching model page as evidence (Phase 3, MM-R17) and must obey the same viewer rule (a private page only for its owner). Conflict risk: both want a new MCP tool name; agree names before Phase 2 (`knowhow_model_define`, `knowhow_models` vs reflect's tool) and register both in `laws/mcp-tool-allowlist.test.ts` in one coordinated change.
- **Groups (new visibility level):** the page inherits the definition's visibility, so a `group` level works if (a) the `ObserveNotes` grouping rule "never mix audiences" generalises from owner to group, and (b) the evidence rule becomes "the narrowest audience of any source". Models should land after or with the groups visibility law, never before it defines the viewer filter for groups. If groups ship first, MM-R3 gains a group arm; if models ship first, that arm is added by the groups item (tests: extend `model-page-leak`).
- **Auto-capture (review queue):** captured items are private and unreviewed. They must **not** be evidence for a model until the owner has accepted them (the review queue state must be readable by `NoteCorpus`; add `reviewState` to the evidence filter). Otherwise a poisoned transcript can steer a standing page. Block MM-R3 evidence on `reviewed` when that item lands.
- **Costing (Phase 4):** reuses its budget and settings; adds one call site only. No settings change unless owner decision 5 flips to admin-set caps.
- **Beliefs job:** same file set (`observe-notes.ts`, `compose-observations.ts`); sequence this work after any change to the beliefs job to avoid merge conflicts, and do not fix the beliefs history-dependence here.

## Not in scope

Automatic model suggestion, per-model schedules, per-model model-tier choice, exporting pages to Confluence, a read-time LLM, any new tables, any new module.
