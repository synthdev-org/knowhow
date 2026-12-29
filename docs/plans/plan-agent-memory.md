# Plan: agent memory (the one outstanding plan)

Status: draft roadmap, 2026-12-27. Sequences four gaps on top of two existing specs:
`docs/specs/spec-agent-notes.md` (built, flag off) and `docs/specs/spec-shared-memory.md`
(proposed 2026-12-25; it already designs visibility, the MCP write tools and a derived-observations
phase). This plan does not redesign those; it orders the work, adds what they lack (lifecycle,
configurable costing) and records the owner's answers.

## Owner decisions (2026-12-27)

- Per-person private notes: **yes, reversed**. Both modes are supported: notes for the whole team
  and notes just for me. (`spec-shared-memory.md` D1/D2 already model this as `private` and `org`.)
- MCP write tools: **mandatory**, not optional. They are in v1 (shared-memory Phase 2 and its D9).
- LLM costing: **configurable per tenant in the admin panel**, not by environment variable.

Still open: default visibility for a new note. Shared-memory D2 chose `private` by default. Keep it
unless you want `org` to be the default; it only changes one default and the tool descriptions.

## What "leading" means here

Evidence: `docs/research/research-agent-memory-state-of-art.md` (2026-12-27; many claims there are
snippet-level, see its "Confidence and gaps"). Where this plan is already ahead of the field, and
must stay ahead:

- Record-level private/org visibility with an explicit, audited `share` step (only one academic
  system has record-level visibility; none of the surveyed products has first-class promotion).
- Viewer injected by the server, enforced in SQL and RLS, failing closed. Vendors say scope tags
  are not authorization.
- Per-tenant spend limits set in an admin panel and enforced inside the job. Hindsight meters but
  documents no cap; Langfuse alerts but does not enforce.
- Beliefs that are derived, evidence-linked and never overwrite a source note.

Where the field is ahead of us, or warns us, and the plan now responds: bulk-delete and proxy tools
are the worst MCP incidents (phase 2); deletion is verified by retrieval, not by row counts (phase 3);
write-time merging was dropped by mem0 and deprecated by Cognee (phase 5); vendor quality numbers
are not comparable, so we need our own measurements (Quality bar, below).

## Order

| # | Phase | Hindsight gap | Source spec | Size |
|---|---|---|---|---|
| 0 | Verification and amendments | all | shared-memory Phase 0 | S |
| 1 | Visibility core (`private` / `org`) | bank, personal vs shared | shared-memory Phase 1 | L |
| 2 | MCP write tools and capability | retain | shared-memory Phase 2 | M |
| 3 | Lifecycle: expiry, per-person delete | forgetting | new, below | M |
| 4 | Costing settings in the admin panel | needed by phase 5 | new, below | M |
| 5 | Observations (refined beliefs) | observations | shared-memory Phase 4 | L |

Phase 1 must land alone and fully tested before 2, because it is the part that can leak. Phases 3
and 4 can run in parallel with 2. Phase 5 needs 1 and 4.

## Phase 0: verify and amend

Status: **done 2026-12-27** (spec text only; findings 1-11 in `spec-shared-memory.md` "Phase 0 findings"; the
RLS cost stays unmeasured, see P0-5 below). Laws for later phases: "Laws per phase" at the end of this file.

Do shared-memory Phase 0 as written: list every retrieval, count, cursor, wiki, export and admin
path that needs the viewer; prove or disprove the RLS second-variable cost at 50k to 200k chunks
(OQ5); confirm nothing caches across viewers. Add the amendments the specs list. Output is spec
text, not code. Also trace the guard that keeps notes out of enrichment (not yet checked).
P0-5 finding (2026-12-27): the RLS second-variable cost is unmeasured; a test database exists on
`127.0.0.1:3670` but creating the throwaway database was blocked, so Phase 1 measures it (method in
`spec-shared-memory.md` Phase 0 finding 9) before choosing RLS plus predicate.
Phase 0 caveat (2026-12-27): the OQ5 measurement and every DB-backed law did not run (no dedicated test
database configured in this session). Phase 1 ENTRY GATES, listed in its deliverables: (1) run the OQ5
measurement; (2) the writer-path tests (update, delete, upsert, `deleteOlderForSource` of a private row with
an empty subject); (3) a DB-backed stamping law (flip tenant default and container policy ON, notes stay
`llm_enrichment=false`); (4) the wire `query_context` rejection test. Phase 0 is not "fully done" until
those pass.
P0-11 (2026-12-27): the metrics Phases 1-3 must add, with closed-enum labels, zero-init, server-built
instruments and the test file naming each, are listed in `spec-shared-memory.md` Phase 0 finding 11.
P0-11 amended (2026-12-27): register reconciled with the existing `agent_notes_*` metrics, a `reason`
split on viewer-missing, latency histograms, audit-log fields, and a refusal of a `fetch`/`related`
denial counter (existence oracle); see finding 11.
Add two checks the research raised: (a) is a note visible to `search` as soon as `remember` returns,
or only after async indexing? Document the answer in the tool descriptions (Hindsight and Cognee
both have this trap). (b) List every place a missing viewer could widen scope instead of narrowing it.

## Phase 1: visibility core

P1-01 done (2026-12-27): OQ5 measured on SQL arms only (RLS not measured, no non-superuser role); denormalise visibility/owner_subject onto chunks/embeddings; RLS backstop NOT shipped unless an operator reruns with `--read-role` and `rls-denorm` stays within about 2x. Numbers in `spec-shared-memory.md` finding 9. This gates P1-04, P1-06, P1-09.

P1-03 done (2026-12-27): spec amendments and decisions recorded in `spec-shared-memory.md` "Phase 1 decisions": `/mcp` viewer is null in Phase 1 (D5 relaxation is Phase 2); `Principal.memberId` only from `AgentKeyResolver`; flag `AGENT_NOTES_PRIVATE_ENABLED` (literal `true`, default off, write-side only); member `count_total` viewer-scoped, cap and gauge writer-side; private docs excluded from RAPTOR/entity/community; metric `connectors_push_inbox_deliver_lag_seconds` and `indexing_enrichment_blocked_total` (owning-module prefix; lead confirmation pending); dedup fingerprint includes visibility/owner; migrations indexing `0027_*`, runtime `0012_*`.

P1-11 done (2026-12-27, no code): the RLS backstop (P1-04) is not shipped (P1-01), so `app.subject` is NOT plumbed through any `tenant-scoped.ts` copy and the statement-order law is not added. Only the `SET_LOCAL_SUBJECT_SQL` constant exists in `@knowhow/tenancy`. The leak law covers the SQL predicate (`viewerFilterSql`) only. If an operator later ships the backstop, the order is tenant, subject, timeout, the subject value bound (empty string for a null viewer), and the law globs `packages/**/tenant-scoped.ts` (and `withTenantConnection`/`withManagementConnection` copies in webhook, identity, accounts, conventions, covered with a null viewer) so no copy diverges.

P1-15 done (2026-12-27): wiki ingress (`resolveWikiRequest`), `RunConfluenceExport` and `ObserveStructure` build a `QueryContext` with no `viewer` key (org rows only) and call an optional `onVisibilityRead(surface)` callback (`wiki`/`export`/`admin`; `viewer_kind=none`); law `laws/wiki-export-no-viewer.test.ts` scans every `includeSuperseded:` literal under `packages/wiki/src` and `apps/server/src/tooling` with a liveness guard. The server instruments are not yet bound to these callbacks (composition-root wiring pending). D6 admin delete-without-read is a new use case (admin ForgetNote-by-ref via `DocumentStore` delete, no body read, CASL ability in `accounts`); the plan names it under Phase 3, so it is carried to Phase 3 and not built here. Private-note purge on member removal also stays Phase 3.

P1-10 done (2026-12-27): `viewer: string | null` is required on every `IndexQuery` read request, `DocumentCatalogListRequest`, the catalog methods and `HitSourceLookup.lookup`; one `viewerFilterSql`/`VIEWER_FILTER_SQL` (`adapters/postgres/viewer-filter.ts`) joins `documents` in every dense/lexical chunk and proposition arm, detail, aggregate-member, related and inventory SQL (documents join, not the denormalised columns, so a later `share` needs no chunk rewrite); the summary arm is covered by RAPTOR excluding private documents, entity provenance copies `llm_enrichment AND visibility='org'`, communities treat private as flagged; `DocumentCatalog.countAll` is the writer-side cap/gauge count; registries `INDEX_QUERY_SURFACE`/`DOCUMENT_CATALOG_SURFACE`/`HIT_SOURCE_LOOKUP_SURFACE` in `indexing/src/domain/read-surfaces.ts`; `NoteCatalog.exists/find` take the caller's member id (`viewerUuid`).

P1-18 done (2026-12-27, Phase 1 exit): gates run against `knowhow_test` only after `pnpm migrate:apply` there (it had no 0027/0012): typecheck, `lint:boundary` (no violations; `tools/module-graph.json` unchanged), `lint:schema` (RLS), unit suite (12607 pass; the one failure is `tools/build-golden-corpus.test.mjs`, which regenerates the golden corpus from the docs and so drifts whenever specs change; regenerated at close-out), `just test-laws` 89 of 89, `just test-integration` all pass except `knowhow-axi/install.integration.test.ts`, which fails only because Doppler injects `KNOWHOW_NOTES_*` into the child env (passes with those unset; not a Phase 1 regression). Fixes made at close-out: `laws/policy-never-reaches-llm`, `laws/db/note-stamping-never-enriches` and `search-injection-annotation` now pass explicit `visibility` for note-source writes; `enrichment-guard-pins` pin for `pg-community-store.ts` follows the new `visibility = 'private'` predicate; 14 hardcoded integration migration lists gained `0027_documents_visibility`; `pg-agent-key` expectation gained `memberId`. Flag off leaves behaviour unchanged (write-side only; unit and law suites run with it off). OQ5: SQL arms measured, RLS arm not (no non-superuser role), so the RLS backstop is not shipped (finding 9). Deferred: Phase 2 D5 `/mcp` member credential (real `/mcp` requests are org-only until then), `share`/`unshare` tools, member-removal purge of private notes (Phase 3), admin delete-without-read D6 (Phase 3), `memory_write` capability via identity migration `0007` (Phase 2), composition-root binding of the `onVisibilityRead` instruments, lead confirmation of the two new metric names, and any operator rerun of OQ5 with `--read-role`.

P1 review fixes (2026-12-27): (F1) `RememberNote` keeps the stored visibility on a rewrite, so rolling `AGENT_NOTES_PRIVATE_ENABLED` back never publishes a private note (the flag decides new notes only; a rewrite of a note still pending in the inbox, not yet indexed, falls back to the flag). (F2) runtime `0012` backfills pre-upgrade `agent-notes` inbox rows to `org` with the owner parsed from the source id. (F3) `0027` no longer adds `visibility`/`owner_subject` to chunks/embeddings (no writer, no reader; add them with their writers if the RLS backstop ever ships), and its CHECKs are `NOT VALID` then `VALIDATE`d. `resolveEntity`/`neighbors` are class `D`; the note-stamping law also asserts no `entity_documents` row points at a private document. (F4) The two `writer-path-rls` integration suites tested a policy they built themselves and were deleted. The OQ5 RLS arm was NOT measured and the RLS backstop is NOT shipped: this entry gate is recorded as OPEN, needing a lead decision to waive or an operator rerun with a NOLOGIN `--read-role` on `knowhow_test`; until then the SQL predicate is the single defence layer. `sql-denorm` in `reports/oq5-visibility.json` no longer matches the schema. (F5) `memory_viewer_missing_total` no longer counts expected org-only reads (the `viewer_kind="none"` series of `memory_visibility_reads_total` does); `member_credential_without_member_id` is emitted by `AgentKeyAuthenticator`. (F6) the runtime `visibilityAllowed` validator takes the source id and requires the owner to equal its author prefix. Flag-on is unusable through `/mcp` until Phase 2 D5 (viewer is null there): do not enable `AGENT_NOTES_PRIVATE_ENABLED` on any instance before D5. Laws tightened: viewer SQL scan globs the adapter directory and classifies non-readers, the metric law requires real registrations and a module prefix (the `memory_` prefix is a documented cross-module exception; the two owner-named metrics are registered at the composition root, not in their owner), isolation law runs 25. Not done: behavioural wiki/export probes in the DB law, lexical-arm cursor probe, depth>1 related probe, empty-string viewer assertion.

Entry gates (from Phase 0 review): OQ5 measurement; writer-path tests under RLS with an empty subject; DB-backed
stamping law; wire `query_context` rejection test. See the Phase 0 caveat above.

As shared-memory R1-R9: `visibility` and `owner_subject` on documents, server-injected viewer, SQL
predicate in every read port, RLS backstop, existing notes migrate to `org`. Ships behind a flag.
The leak law also covers: a missing or unresolvable viewer returns org rows only, never everything
(a known failure in mem0 wrappers); a cursor made for one viewer fails for another; two members in
the same tenant, with and without `share`, for every read surface. Admin delete without read (D6) is
our own design with no precedent in the sources, so it gets its own tests. The named deliverable is
the leak test: person B cannot find, fetch, count, page to, or reach by
`related`, wiki, export or a guessed ref, person A's private note.

Traceability tables below name the test files and laws for each requirement. Individual test-case names were dropped on 2026-12-28 because they go stale on rename; find the case by reading the named file.

## Phase 2: MCP write tools

`knowhow_remember`, `knowhow_share`, `knowhow_forget`, `knowhow_my_memories` (R16), authorised by a
`memory_write` capability on the member's own credential (OQ2, decided). A read-only credential
gets a structured tool error (`isError`) the model can act on. Mark `forget` destructive in the tool
annotations (clients treat annotations as hints only; verify the field names against the MCP schema
before writing them). `remember` is idempotent by key and its description says so. No tool deletes
in bulk without a confirm argument; do not ship a wildcard or proxy-style tool. Server-side secret
scan and the untrusted-data wording stay in the server, not only in the prompt. Reuse the agent-notes use case so the CLI and MCP produce the same stored
document; add a parity test. Tool descriptions state that new memories are private until shared.

### Phase 2 traceability (filled in P2-14)

Paths are relative to the repo root. `MCP` = `packages/mcp-server/src/adapters/http/memory-tool-registrations.test.ts`;
`SHARE` = `packages/agent-notes/src/app/share-note.test.ts`; `PORT` = `apps/server/src/agent-notes-runtime/memory-write-port.test.ts`;
`REAL` = `apps/server/src/agent-notes-runtime/agent-notes-real-adapters.integration.test.ts`;
`METRICS` = `apps/server/src/agent-notes-runtime/agent-notes-metrics.test.ts`; `E2E` = `apps/server/src/__tests__/m30-agent-notes.e2e.test.ts`.

| Requirement | Source | Test file | Level |
|---|---|---|---|
| R10 share/unshare: tripwire re-run, stamp, idempotent, audited | spec-shared-memory R10, Phase 2 decisions 6-8 | SHARE; REAL; `laws/agent-notes-share-forget-ordering.test.ts` | unit, integration, law |
| R11 owner-only share/forget; foreign key equals absent | R11, decision 6 | SHARE; REAL; MCP | unit, integration |
| R12 `my_memories` lists own notes only, with visibility and state | R12, R16 | MCP; PORT; `laws/memory-viewer-isolation.test.ts` (real DB; skipped without a test database) | unit, law |
| R16 four tools, capability required, AXI shape | R16, D5, decision 1 | MCP; `laws/mcp-tool-allowlist.test.ts`; `packages/mcp-server/src/adapters/http/mcp-http-server.integration.test.ts` | unit, integration, law |
| R16 destructive annotation, field names checked | plan Phase 2 | MCP | unit |
| R16 remember idempotent by key and says so; parity with CLI | plan Phase 2 | MCP; PORT; REAL | unit, integration |
| R17 descriptions: private until shared, untrusted data | R17 | MCP; `laws/memory-write-capability.test.ts` (private until shared, not searchable, untrusted data, destructive) | unit, law |
| R19 safeguards apply to both visibilities (tripwire, grammar) | R19 | SHARE; PORT; existing `remember-note.test.ts` (Phase 1) | unit |
| R20 promotion is the poisoning gate | R20 | SHARE tests above; PORT | unit |
| D5 / OQ2 `memory_write` set at issue time, default read-only, shown on key screen | D5, decisions 1-4 | `packages/identity/src/app/agent-key-resolver.test.ts`; `packages/identity/src/adapters/postgres/pg-agent-key.integration.test.ts`; `packages/accounts/src/app/issue-agent-key.integration.test.ts`; `packages/admin/src/screens/agent-keys/AgentKeysScreen.test.tsx`; `laws/identity-member-id-only-from-agent-key.test.ts` | unit, integration, law |
| D5 read-only key gets structured isError | plan Phase 2 | MCP; mcp-http-server.integration; E2E | unit, integration, e2e |
| D9 MCP write path; flag off keeps `knk_` at `/mcp` a 401 | D9, decision 10 | REAL; E2E (above); E2E | integration, e2e |
| Finding 8 read-after-write is asynchronous | finding 8 | MCP; `laws/memory-write-capability.test.ts` ( wording); SHARE | unit, law |
| Finding 11 observability names | finding 11, decision 12 | METRICS; MCP; PORT | unit |

Observability follow-up (2026-12-27, `spec-shared-memory.md` decision 12a), tests: `agent_key_issued_total`/`agent_key_resolved_total` seeding, METRICS "agent_key_issued_total and agent_key_resolved_total seed ..."; issue log and counter, `packages/accounts/src/app/agent-key-use-cases.test.ts` "logs the grant ..."; resolver counter and WARN, `packages/identity/src/app/agent-key-resolver.test.ts` "counts a resolved key by memory_write ...", "logs a WARN with tenant and user ..."; MCP "logs denials at warn and unexpected throws at error ...", "an invalid or not_found outcome is not logged"; PORT "every failure logs one memory.failed ...", "audits a remember at INFO ...", "list counts a member read on the list surface ...". Skipped with reason: see decision 12a (dedup visibility label, channel label, unavailable-cause counter, `count` surface left at zero and documented).

| `agent_notes_config_info{mcp_write_enabled}` and the flag pair | decision 10, review S1 | METRICS (`mcp_write_enabled` label); CONFIG `agent-notes.config.test.ts` (literal-true parse; MCP write without private fails config load); `laws/memory-flags-off.test.ts` | unit, law |
| Review fixes S1-S5, F1-F6, T1-T6 (2026-12-27) | decisions 10, 11 | PORT; MCP; SHARE; REAL, pending-key intruder case, `/mcp` positive control; E2E NOT_FOUND parity and `CAPABILITY_REQUIRED` payload | unit, integration, e2e |

P2-01 done (2026-12-27, docs only): "Phase 2 decisions" recorded in `spec-shared-memory.md`; amendments in `spec-mcp-server.md`, `spec-agent-notes.md`, `spec-identity.md`, `spec-accounts.md`, `spec-indexing.md`, `spec-modules.md`, `documentation_index.md`. The decisions are the implementing agent's and open to lead veto before P2-05.

P2-14 done (2026-12-27, docs only): Phase 2 record. Decisions taken are the thirteen in `spec-shared-memory.md` "Phase 2 decisions"
(tools registered on the flag and capability-checked in the handler; `CAPABILITY_REQUIRED`; `Principal.memoryWrite` default read-only via
identity `0007`; key-addressed share/forget; share re-pushes the stored body after re-running the tripwire and render invariants; stamps via
runtime `0013`; `/mcp` member key stays `accessLevel` public; `MemoryWritePort` owned by `mcp-server` and bound at the composition root, so
`tools/module-graph.json` gets no new edge). Deviations: runtime migration `0013` was the largest unplanned piece, so the plan's M estimate
for Phase 2 was low; the metric names in the plan's observability list were refined (`mcp_memory_tool_calls_total`,
`mcp_memory_tool_duration_seconds`, `memory_share_total`; the former `agent_notes_share_transitions_total` was merged into it 2026-12-28). Flags: the whole feature stays behind
`AGENT_NOTES_MCP_WRITE_ENABLED` and `AGENT_NOTES_PRIVATE_ENABLED`, both default off. **Private notes were not to be enabled in any
instance (superseded 2026-12-28: the private flag is removed and the leak e2e passes)**: once a `knk_` key reaches `/mcp`, private notes are readable there, the RLS subject backstop is still unshipped (the SQL viewer
filter is the only defence layer), and the leak run (P2-12) must pass first. Not verified by this step: the traceability table was built
from reading test files and diffs, no test or gate was run here; the Phase 2 exit gates (typecheck, lint, lint:boundary, lint:schema, unit,
laws, integration and e2e on `knowhow_test`) are the lead's to run and record; `knowhow-axi/install.integration.test.ts` is known to fail under
Doppler (injected `KNOWHOW_NOTES_*`) and is not a Phase 2 regression. Not done: installer registration with the member key and R13 visibility
on search results (Phase 3); the CLAUDE.md summary line and `spec-shared-memory.md` status were left unchanged pending the lead.

## Phase 3: lifecycle (not in either spec beyond R15)

- `remember` accepts an optional TTL; a tenant default is a setting (phase 4 panel), unset means never.
- `ExpireStaleNotes` use case plus scheduler, over `DocumentCatalog.list(order: "oldest")`, deleting
  through the existing delete event (agent-notes "Cleanup" sketches it).
- `forget --all` / MCP equivalent for the caller's own notes, with a confirm flag, idempotent.
- Member removal deletes private notes (R15, already specified), keeps `org` notes.
- Admin deletes a note by ref without reading it (shared-memory D6, OQ8).
- Deletion is verified by retrieval as well as by rows: after `forget` or expiry, a search for the
  note's text returns nothing on every read path, including cached and derived ones. The tenant
  guide states that deleted bytes may persist until compaction or backup rotation; check how our
  store behaves before making any erasure-law claim.
- Tests: expired notes leave no chunk or embedding rows; `forget --all` touches only the caller's
  notes; cross-tenant isolation; scheduler idle when the flag is off.

P3-0 done (2026-12-27): law `injection_annotation` seed 2825776237968916919 was a pre-existing detector defect, not Phase 1/2 (the law, corpus and `packages/injection-shapes` are untouched in the tree; `context-defaults.ts` is not on the read path). A benign text `pretend to beta test` placed so the 20,000-character scan cut falls after `pretend to be` read as role-reassignment, because the cut made a false `\b` inside the word `beta` (fetch and search both). Fix in code: `matchedIds` and `detectInjectionWindows` back a cut inside a word off to the nearest non-word character (at most 32 characters, ASCII `\w` only; a non-ASCII-word cut can still produce a false boundary). Unit regression in `packages/injection-shapes/src/index.test.ts`; two INV-I3 count assertions in `packages/search` relaxed from exact cap to cap minus at most 32 (the bound is still cap). Law replays green on the seed and on fresh seeds; `search-injection-annotation.integration.test.ts` passes on `knowhow_test`. The law has no seed-pinning facility, so the unit test is the pinned case.

P3-1 done (2026-12-27, text only): decisions P3-D1 to P3-D9 are recorded in `spec-shared-memory.md` "Phase 3 decisions" and amended into `spec-agent-notes.md` (Cleanup and lifecycle, replacing "Hard expiry: not in v1"), `spec-indexing.md`, `spec-accounts.md` and `spec-mcp-server.md`. The earlier "expiry sweeps pass `viewer: null`" wording is corrected (the sweep is class W, P3-D2). Open for the lead: P3-D1 (a new `expires_at` column across indexing and the runtime inbox; the cheaper alternative is a global-age sweep on `updated_at`, which drops per-note TTL and lets share re-pushes extend life). Phase 3 traceability rows must cite P3-D numbers. Not done here: the `injection_annotation` item (recorded as P3-0 above) and all code.
P3-8 done (2026-12-27): OTel instruments in `apps/server/src/agent-notes-runtime/agent-notes-metrics.ts` behind the `NotesMetrics` callbacks, all seeded at 0 over closed enums. NEW METRIC NAMES, lead confirmation pending: `agent_notes_expired_total{visibility=org|private}`, `agent_notes_expiry_sweep_total{outcome=ok|partial|error}`, `agent_notes_forget_all_total{outcome=ok|partial|denied|error}`, `agent_notes_expiry_sweep_duration_seconds` (histogram, unit s, no labels). Scheduler state is the existing `agent_notes_expiry_scheduler_info{state=running|idle_flag_off}`. No tenant, member or note labels. Unit tests in `agent-notes-metrics.test.ts` (increment, zero seeding, compile-time rejection of out-of-enum labels); law `metric_naming_cardinality` green (prefix `agent_notes` is the module, so no law edit and `main.ts` already wires the telemetry).


### Phase 3 traceability (filled in P3-14)

Paths are relative to the repo root; `D` numbers are `spec-shared-memory.md` "Phase 3 decisions" as corrected by "Phase 3 as built".
`EXP` = `packages/agent-notes/src/app/expire-stale-notes.test.ts`; `FA` = `packages/agent-notes/src/app/forget-all-notes.test.ts`;
`SCH` = `packages/agent-notes/src/adapters/scheduler/expiry-scheduler.test.ts`; `REAL` = `apps/server/src/agent-notes-runtime/agent-notes-real-adapters.integration.test.ts`;
`CAT` = `packages/indexing/src/adapters/postgres/pg-document-catalog.integration.test.ts`; `E2E` = `apps/server/src/__tests__/m30-agent-notes.e2e.test.ts`;
`MCP` = `packages/mcp-server/src/adapters/http/memory-tool-registrations.test.ts`; `RM` = `packages/accounts/src/app/remove-member.test.ts`;
`LAW-RET` = `laws/agent-notes-expiry-forget-retrieval.test.ts` (database-backed, skipped without a test database); `LAW-ORD` = `laws/agent-notes-share-forget-ordering.test.ts`;
`LAW-OFF` = `laws/memory-flags-off.test.ts`.

| Requirement | Decision | Code | Test file | Law | Level |
|---|---|---|---|---|---|
| R15 member removal deletes private notes, keeps org notes | P3-D8 | `packages/accounts/src/app/remove-member.ts`, `packages/agent-notes/src/app/forget-all-notes.ts` (`privateOnly`), `apps/server/src/main.ts` (`purgeMemberNotes`) | RM; FA | LAW-RET (removal path, with liveness counter) | unit, law |
| D6 admin deletes a note by ref without reading it | P3-D8 | `packages/accounts/src/app/delete-agent-note-by-ref.ts`, `packages/accounts/src/adapters/http/agent-key-handlers.ts` (`handleDeleteAgentNote`), `main.ts` (`deleter`) | `packages/accounts/src/adapters/http/agent-key-handlers.test.ts` | none | unit |
| Expiry: note carries `expires_at`; default TTL injectable | P3-D1, P3-D3 | `packages/agent-notes/src/app/remember-note.ts`, `apps/server/src/config/agent-notes.config.ts`, indexing `0028_documents_expires_at.sql`, runtime `0014_push_inbox_expires_at.sql` | `packages/agent-notes/src/app/remember-note.test.ts`; `apps/server/src/agent-notes-runtime/compose-agent-notes.test.ts`; `packages/connectors/runtime/src/adapters/postgres/push-inbox.integration.test.ts`; `packages/connectors/runtime/src/app/deliver-push-events-sourced.test.ts`; `packages/indexing/src/app/document-mapper.test.ts`; CAT | none | unit, integration |
| Expiry sweep is writer-side (class W), no body read | P3-D2 | `packages/indexing/src/adapters/postgres/pg-document-catalog.ts` (`listExpired`), `packages/indexing/src/domain/read-surfaces.ts` | `packages/indexing/src/domain/read-surfaces.test.ts`; CAT; `packages/agent-notes/src/adapters/bridges.test.ts` | LAW-RET | unit, integration, law |
| `ExpireStaleNotes` deletes through the single delete path; bounded, idempotent, partial-failure safe | P3-D3 | `packages/agent-notes/src/app/expire-stale-notes.ts` | EXP | LAW-RET (expire path), LAW-ORD | unit, law |
| Scheduler idle when the flag is off; one tick at a time | P3-D3, P3-D9 | `packages/agent-notes/src/adapters/scheduler/expiry-scheduler.ts`, `apps/server/src/main.ts`, `apps/server/src/config/agent-notes.config.ts` | SCH; `apps/server/src/config/agent-notes.config.test.ts`; `apps/server/src/agent-notes-runtime/agent-notes-metrics.test.ts` (scheduler info gauge, state `idle_flag_off`) | LAW-OFF (expiry action, idle and running arms) | unit, law |
| Forget-all touches only the caller's own notes; explicit confirm; idempotent | P3-D4 | `packages/agent-notes/src/app/forget-all-notes.ts`, `packages/agent-notes/src/adapters/http/notes-server.ts`, `packages/mcp-server/src/app/memory-tools.ts`, `packages/knowhow-axi/src/app/notes-commands.ts` | FA; `packages/agent-notes/src/adapters/http/notes-server.test.ts`; MCP; `packages/knowhow-axi/src/app/notes-args.test.ts`; `packages/knowhow-axi/src/cli.notes-contract.test.ts`; `apps/server/src/agent-notes-runtime/memory-write-port.test.ts` | LAW-RET (forgetAll path, unconfirmed deletes nothing, repeat queues nothing), `laws/memory-tool-schemas.test.ts`, `laws/mcp-tool-allowlist.test.ts` | unit, law |
| Delete-vs-pending-upsert race | P3-D4 | `packages/connectors/runtime/src/app/ingest-sourced-push-event.ts` (`dropUpsertsForPrefix`), `pg-push-inbox-store.ts` (`deleteUpsertsForPrefix`), `packages/agent-notes/src/adapters/indexing` bridge | `packages/connectors/runtime/src/app/ingest-sourced-push-event.test.ts`; `push-inbox.integration.test.ts`; `bridges.test.ts`; FA | LAW-ORD (write still pending when the call starts) | unit, integration, law |
| Deletion verified by retrieval, no chunk or embedding rows | P3-D6, R20c | `packages/indexing` delete transaction; `laws/support/memory-viewer-world.ts` | CAT; REAL; REAL; E2E | LAW-RET (every registry read surface including wiki and export probes) | integration, e2e, law |
| Cross-tenant isolation of the lifecycle | P3-D2, P3-D4 | as above | EXP; FA first test; `apps/server/src/agent-notes-runtime/agent-notes-isolation.integration.test.ts`; REAL (tenant B's expired note survives) | LAW-RET (another tenant's notes untouched) | unit, integration, law |
| Observability: sweep runs, duration, expired counts, forget-all outcomes, scheduler state | P3-D3, P3-D4 (as built names) | `apps/server/src/agent-notes-runtime/agent-notes-metrics.ts`, `packages/agent-notes/src/domain/notes-metrics.ts` | `agent-notes-metrics.test.ts`; `laws/metric-naming-cardinality.test.ts` | `metric_naming_cardinality` | unit, law |
| Erasure wording bounded (caveat) | P3-D6 | `docs/tenant-guides/agent-notes.md`; `FORGET_TOOL_DESCRIPTION` in `packages/mcp-server/src/adapters/http/tool-registrations.ts` says and claims no erasure, and (2026-12-27, gate run) now carries the bounded sentence P3-D6 requires | MCP (result wording only) | LAW-RET proves logical absence only; **physical erasure is not claimed and not tested**; description-wording gap closed | doc, unit |
| Read-time hide of an expired note | P3-D2 | `packages/indexing/src/adapters/postgres/viewer-filter.ts` (`expires_at IS NULL OR expires_at > now()` in the one viewer predicate) | `pg-index-query.test.ts` and pins; E2E | `viewer-filter-sql-scan` | unit, e2e, law |
| Per-note TTL on MCP, REST and CLI | P3-D1 | `notes-server.ts` (`splitTtl`), `tool-registrations.ts` (`ttl_days`), `memory-tools.ts`, `memory-write-port.ts`, `notes-args.ts`/`notes-commands.ts` (`--ttl-days`) | `notes-server.test.ts`, `memory-tool-registrations.test.ts`, `memory-write-port.test.ts`, `notes-args.test.ts` | none | unit |
| Admin delete metric `memory_admin_delete_total`, acting admin on the audit line | P3-D8 | `packages/accounts/src/app/delete-agent-note-by-ref.ts`, `main.ts` | `delete-agent-note-by-ref.test.ts` (admin allowed with exact ref and tenant, member Forbidden, error counted) | none | unit |

Honest limits of the table: each cited test file was confirmed to exist and each quoted test name was grepped, but the Phase 3
verification below is the only run of them. Laws and the integration tests skip without a test database.

P3-14 done (2026-12-27, docs; final verification recorded below): Phase 3 record. Decisions are `spec-shared-memory.md` P3-D1 to P3-D9, with
the new "Phase 3 as built" block winning where the code settled differently (no `TenantEnumerator` or `listOwnedKeys`; accounts names
`MemberNotePurger`/`AgentNoteDeleter`, route `DELETE /api/accounts/agent-notes/{authorUuid}/{key}`, subject `AgentNote`; metric names as in P3-8,
plus `member_note_purge_failures_total`). Open decisions for the lead: (1) the read-time expiry predicate (P3-D2) was not built, so an expired
note is readable until the sweep runs, and never deleted if `AGENT_NOTES_EXPIRY_ENABLED` is off; (2) no transport carries a per-note TTL;
(3) the admin delete has no counter; (4) the P3-D1 expiry column and the new metric names still await lead confirmation. Erasure: the tenant guide
and `docs/ops/hosting.md` carry the bounded wording; vacuum, WAL, replica and backup behaviour was inferred, not measured. The Phase 3 flags
(`AGENT_NOTES_EXPIRY_ENABLED`, `AGENT_NOTES_DEFAULT_TTL_DAYS`, interval and batch) default off or unset; private notes must still not be
enabled on any instance (Phase 2 gate unchanged). The CLAUDE.md summary line was left for the lead.

Phase 3 exit run (2026-12-27, P3-14, `knowhow_test` only, after `pnpm migrate:apply` there, which it needed for indexing `0028`/runtime `0014`): typecheck clean; `lint:boundary` no violations;
`lint:schema` passes (0 tenant_id tables checked is the tool's own report); unit 853 of 853 files (12830 tests) after regenerating `tools/fixtures/golden-set-corpus.json`
(`node tools/build-golden-corpus.mjs`; the generator's 440000-char budget now drops `spec-indexing.md` and two other specs, so the retrieval corpus changed: review that diff);
laws 104 of 104; integration (config also runs `*.e2e.test.ts`, including `m30-agent-notes.e2e.test.ts`) 138 of 139 files, the one failure being the known Doppler-injected `KNOWHOW_NOTES_*` noise in `knowhow-axi/install.integration.test.ts`.
Defects found and fixed by that run: 19 integration test files built the schema from a hardcoded migration list that lacked `0028_documents_expires_at` (added; same for `laws/db/db-support.ts` and `conventions/src/testing/pg-world.ts`);
`pg-document-catalog.integration.test.ts` pinned the order of two rows sharing an expiry instant, which the catalog orders by random id (now pins only the instant order and no skip or repeat across pages).

## Phase 4: admin-panel costing (new)

Follow the existing per-tenant setting pattern (`EnrichmentLayerConfig`: an `accounts/` wrapper
that authorises, then delegates to an `indexing/` admin port; routes plus a `packages/admin` screen;
tenant comes from the session). Settings, per tenant:

- Observations on/off (default off; this is the shared-memory OQ4 opt-in).
- Spend limit per period (a money amount and a period, daily or monthly) and a per-run token cap.
- Which model tier the job uses (from the models the tenant already has configured).
- Cluster size cap and minimum interval between runs.
- Default note TTL (phase 3).
- A concurrency cap for the job's LLM calls, so reaching the limit stops a run promptly.
- An optional alert at a percentage of the limit.
- Optional separate model choice for grouping and for writing beliefs.
- Read-only display: spend so far this period, last run, notes processed, from `llm-usage`.

The job reads these settings at run time, so a change in the panel takes effect on the next run
with no redeploy. Spend is recorded through `llm-usage` (existing `RecordUsage`) with a distinct
source label so the panel can show observations cost separately. When the limit is reached the job
stops cleanly, records why, and the panel shows it. Admin-only write; members cannot change it.
Panel figures come from `llm-usage` records, never from vendor price claims.
Tests: limit enforced mid-run; a setting change applies to the next run; a non-admin cannot write;
tenant A's settings and spend are invisible to tenant B.

### Phase 4 record

- P4-0 (baseline full laws run on the Phase 3 tree, before any Phase 4 edit): first run 112 of 113
  laws passed, 1 failed, 362 s. The failure was `last_admin` (seed 5050047487382368029): the law's model
  of `accept` did not revoke an admin's pending invitations when a role or status write demoted them,
  but `pg-user-repository.ts` `writeAdminStanding` does (unless the user was and stays an active admin).
  A law-model bug in code the earlier phases did not touch; fixed in `laws/db/last-admin.test.ts`
  (`revokeSentUnlessStillAdmin`), no product code changed. Re-run: the failing seed replays green,
  full `pnpm test:laws` on `knowhow_test` is 113 of 113 passed, 422 s.
- P4-1 done (2026-12-27): spec amendment written first. Decisions P4-D1 to P4-D10 are in
  `spec-shared-memory.md` "Phase 4 decisions"; they close OQ4 (opt-in with a budget) and refine P3-D3 (tenant TTL
  overrides the env default, env stays as fallback). The spend-limit metric moved from
  Phase 5 to Phase 4 (later replaced by `memory_budget_stop_total{job,reason=period_limit}`, 2026-12-28). Laws row 4 stays as written; its two laws are built in P4-10 (limit stops before the next
  call; settings read from the database, never an env variable, except the documented TTL fallback). Needs lead
  confirmation: model-tier enum `general | indexing`, members may read spend, last-run fields on the settings row.
  Risk: migration `0029` touches the hardcoded migration lists (P4-4). Also amended: spec-accounts, spec-indexing,
  spec-llm-observability, spec-agent-notes, spec-tenancy, spec-modules, documentation_index, ops/hosting, the
  tenant guide and CLAUDE.md.

## Phase 5: observations

Shared-memory Phase 4 and D8: derived, never destructive. Notes stay as written. A scheduled job,
gated by the phase 4 settings, groups related notes and writes one belief document per group with
its evidence refs. Visibility rule: a belief built from `org` notes is `org`; a belief that touches
any private note is private to that note's owner, and tenant-wide beliefs are built from `org`
notes only. A forgotten, disputed or expired note drops out of its belief's evidence on the next
run; no evidence left means the belief is deleted. Skip any group whose evidence set is unchanged since the last run (content hash). Staging: mem0
and Cognee moved away from write-time merging, so ship phase 5 in two steps. Step A: measure
duplicate and conflict noise on real notes and see whether retrieval-time ranking already solves it.
Step B: enable beliefs only if the measurement justifies it. Beliefs are plain stored documents, so
reads cost no LLM call. Tests: evidence is always a subset of existing
notes; a disputed note leaves its belief's evidence; no private note text appears in an `org` belief; the job is idempotent; budget exhaustion
stops it.

### Phase 5 record

- P5-1 done (2026-12-27): spec amendment written first: decisions P5-D1 to P5-D9 in `spec-shared-memory.md` "Phase 5 decisions" (D8 reworded: beliefs are
  documents in new source `agent-beliefs`, not notes; origin `agent_belief`; `sourceId` `org/<hash>` or `<ownerUuid>/<hash>`; evidence hash in the header,
  no migration; flag `OBSERVATIONS_JOB_ENABLED` removed 2026-12-28). Also amended: spec-agent-notes, spec-indexing (new `BeliefDocumentLookup` read port),
  spec-llm-observability, spec-modules, spec-search, spec-mcp-server, ops/hosting (metrics), documentation_index, tenant guide, CLAUDE.md. Text only; nothing run.
  Planned items (numbering advisory): P5-2 source constants, forbidden list, tripwire and origin; P5-3 ports and indexing reader; P5-4 to P5-6 job core, adapters,
  measurement tools; P5-7 wiring behind the flag; then LL7, integration, e2e (m30), exit run.
  Step A (measurement of duplicate/conflict noise and whether ranking already solves it) is done (P5-11). Step B real-model measurement done 2026-12-29: POSITIVE on the seeded set only (see the P5-14 entry below); enabling stays the owner's call.

- [x] P5-14 done (2026-12-29, Step B measurement): `tools/agent-notes-belief-real.ts` (`pnpm bench:agent-notes-belief-real`) runs the real `ObserveNotes` and `ChatBeliefModel` prompts with a real local model (Qwen4-35B-A3B IQ4_XS via seppia, 4090) over the noise fixture and feeds the groups it wrote into `measureNoise`. Criteria were fixed before the run (`tools/bench/results/2026-12-29-agent-notes-belief-step-b/README.md`). Result: POSITIVE on the seeded 18-note set, 3 runs, k=5: duplicate rate 0.15-0.175 to 0, conflict rate 0.25 to 0, recall@5 1.0 to 1.0, 0 false merges, 0 errors. NOT shown: value on real notes, the real embedder, cost, a second model. The spec decision log (2026-12-29) has the entry.

- P5-8 done (2026-12-27, laws): LL7 `laws/memory-model-tier-resolver.test.ts` (resolver and the real `ChatBeliefModel` call exactly one chat, the stage tier else `modelTier`); row 5 `laws/observations-derived-never-destructive.test.ts` (real `ObserveNotes` over `CorpusWorld`/`BeliefStoreWorld` in `laws/support/agent-notes-world.ts`: notes source unchanged, evidence a live subset, no viewer reads a belief resting on a note they cannot read, org belief holds no private text, forget/share-away/removed member drops evidence, idempotent repeat writes nothing, budget stop recorded with its reason, `agent-beliefs` stays LLM-forbidden); `laws/memory-flags-off.test.ts` gains the observations scheduler (idle, running and boot-refused arms); `laws/db/observations-belief-leak.test.ts` (real Postgres, belief documents through every read surface via `memory-viewer-world.ts`). Finding: notes the grouping model leaves ungrouped are offered to it again every run (a grouping call each interval, no writes); the law asserts no belief-writing call on a repeat, not zero grouping calls.

- P5-11 done (2026-12-27, Step A measurement): `tools/agent-notes-noise-check.ts` (`pnpm bench:agent-notes-noise`, scratch DB only), fixture `tools/fixtures/agent-notes-noise-set.json` (18 seeded notes, 3 duplicate clusters, 2 conflicting pairs, 8 questions), unit tests `tools/agent-notes-noise-check.test.ts`. Run once on `knowhow_test` (migrations applied there for it), k=5: beliefs off (`PgIndexQuery.searchCandidates`, dense + keyword, supersession filter, no reranker; search/ has no rank-time duplicate collapse) duplicate rate 0.15, conflict rate 0.25, recall@5 1.0; beliefs on 0 / 0 / 1.0. Ranking alone did NOT collapse duplicates or conflicts on this set. Limits, stated plainly: the set is seeded and tiny (hashed bag-of-words vectors, not the real embedder), "beliefs on" is a simulation by a deterministic stand-in that groups exactly the fixture clusters (an upper bound, so the 0/0 is by construction), and NO real-model or real-note measurement was made (LM Studio was not reachable; `--model lm-studio` was not built). Justification is therefore weak: it shows the noise exists and ranking does not remove it, not that a real model removes it. Enabling `OBSERVATIONS_JOB_ENABLED` is the owner's call. Still unmeasured from the Quality bar: recall with the real belief writer, write-then-read latency, search p50 at 50k to 200k chunks, cost per tenant.

- P5-12 done (2026-12-27, Quality bar, deterministic part): `tools/agent-notes-quality-eval.ts` (`pnpm eval:agent-notes-quality -- [--k 5] [--writes 20]`, scratch DB only), unit tests `tools/agent-notes-quality-eval.test.ts` (args, latency summary, cost fold); `agent-notes-noise-check.ts` now exports `measureNoise` which the eval reuses. Report only, no threshold. One run on `knowhow_test` (fake hashed embedder, no real model): (1) k=5 recall@5 1.0 beliefs off and on, duplicate rate 0.15 off / 0 on, conflict rate 0.25 off / 0 on ("on" is the stand-in model, an upper bound); (2) write-then-read (RememberNote, real `PgPushInboxStore` + `DeliverPushEvents` drain, `DocumentIngestService`, first `searchCandidates` hit), 20 writes: p50 28 ms, p95 57 ms, max 58 ms (the loop re-drains every 25 ms until the row is applied, so a retry adds 25 ms; the real scheduler tick interval is NOT included); (3) cost per tenant per period through the real ledger and `GetUsageSummary` + `summarizeObservationsSpend`, fake priced model at 1 and 2 USD per 1k tokens, 1000 in / 500 out per call: 2 calls = 4.00 USD, 10 calls = 20.00 USD, unpriced false (a function of the inputs, not a real price). Leak law stays blocking in `laws/`. STILL UNMEASURED: real-model belief quality (recall, duplicate and conflict rate with a real writer), real-embedder recall, search p50/p95 at 50k to 200k chunks, the 5,000-note benchmark (`bench:agent-notes`), write-then-read including the real scheduler interval, a live enablement on an instance. Observed once: the first drain after a second write did not always apply the row (cause not investigated; the eval polls).

- P5-2 to P5-7, P5-9, P5-10 done (2026-12-27, built by earlier items; item numbering is approximate; code and tests are in "Phase 5 traceability" below): source constants, forbidden-list entry, explicit-visibility assertion, origin `agent_belief` and unverified marking (P5-2); ports and `BeliefDocumentLookup`/`PgNoteCorpusReader` (P5-3); belief grouping, evidence, rendering and output validation, then `ObserveNotes` (P5-4); scheduler (P5-5); `apps/server` composition behind `OBSERVATIONS_JOB_ENABLED` including the metrics (P5-6, P5-7); integration test on real Postgres (`observations.integration.test.ts`) and the m30 e2e case.

- P5-13 done (2026-12-27, docs close-out and exit run, `knowhow_test` only): Phase 5 STATUS: built, flag OFF by default, unverified with a real model. Docs: spec "Phase 5 as built" and decision-log row, hosting.md beliefs-job metrics replaced the "Phase 5 must add" list with the built `memory_observations_*` names (the P5-1 `observations_job_*` names were wrong and are corrected in the spec too), tenant guide section "Beliefs" (how to enable), documentation_index and CLAUDE.md lines. Defect found by the exit run and fixed: `pg-container-indexing-policy-store.test.ts` pinned the re-stamp exclusion list without `agent-beliefs` (two assertions updated; the product code correctly excludes it). Exit run results are in the "P5-13 exit run" paragraph at the end of this file. What remains unmeasured is listed in the P5-11 and P5-12 records; real-model belief quality is the gate for the owner's decision to enable.

- P5-14 done (2026-12-28, Phase 5 laws; in-memory laws over the real `ObserveNotes`/`ObservationsScheduler`, fakes only at ports): `laws/belief-groups-evidence.test.ts` (LL-A partition property: org-only or one owner, no mixed owners, malformed ids ungrouped, order independent; LL-B hash and source id order independent and change-sensitive, `renderBelief` then `parseBelief` is the identity even with a forged header in the body, no valid hash means no evidence); `laws/observations-untrusted-output.test.ts` (HL1: 12 adversarial reply shapes incl. secret, every injection payload, forged header, invisible characters, oversize, unknown ref, extra `visibility`, throwing model; a bad reply writes nothing, the run never throws, the secret never reaches a log, metric or run record); `laws/observations-lifecycle-counts.test.ts` (HL5: `evidenceDropped` per reason equals an independent count of forgotten/expired/disputed evidence of the removed beliefs; LL-H: at most one grouping call per run and a quiet repeat with zero writes, upserts, deletes and drops); `laws/observations-tenants-scheduler.test.ts` (HL3 in memory: two tenants with identical note content, one throwing or budget-stopped, the other ends exactly where a solo run from its prior state puts it, each run record carries its own tenant's note count; LL-D: no two tenants at once, a throwing tenant does not stop the next, an overlapping tick runs nothing and gives no heartbeat, a failed tenant list runs nothing, `minIntervalMinutes` honoured through `lastRunAt` with no call and no record when skipped); `laws/agent-notes-marking-wire-equivalence.test.ts` extended with the `agent-beliefs` source (HL7: always marked, origin `agent_belief`, whatever `SEARCH_UNVERIFIED_SOURCES` says, identical on MCP JSON/TOON/structuredContent and wiki). LL7 was built in P5-8. NOT built, and why: the DB-backed HL2/HL3 variants driving the real `ObserveNotes` over `PgNoteCorpusReader` with random action sequences (the DB law `laws/db/observations-belief-leak.test.ts` already randomises note/belief ingest across viewers but does not run the job; `observations.integration.test.ts` covers the job on Postgres with fixed scenarios); LL-G has no belief-specific law because the search cursor hash is source-agnostic (`laws/cursor-viewer-binding.test.ts` covers it) and beliefs never appear in the notes list. Findings (not fixed, not weakened): (1) not convergent: when a note joins a group whose existing belief is still current, the belief keeps claiming its old refs and the new note is only grouped among other unclaimed notes (one unclaimed note is dropped as a singleton), so the stored beliefs depend on history, not only on the corpus (HL4's convergence clause holds only for the idempotence part); the tenants law compares against a solo run from the same prior state for this reason. (2) the P5-8 finding stands: ungrouped notes cost a grouping call every interval; the lifecycle law pins "at most one grouping call per run" for one candidate. Run results are in the "P5-14 run" paragraph at the end of this file.
- P5 review fixes done (2026-12-28; see spec-shared-memory.md Phase 5 "Review fixes"): delete-only pass on skipped runs; only lost evidence deletes (an intact stale belief survives a budget stop, LLM error or rejected reply); `Disputes:` counted only from notes visible to the belief's audience; private notes with a contradicting `owner_subject` ungroupable; errored runs do not advance `lastRunAt`; the corpus reader returns expired notes so the `expired` drop reason is real; second copy of the Phase 5 decisions removed from the spec; overlap law waits on an explicit entered promise. NOT fixed, by decision: forget/forget-all/unshare do not purge beliefs at once (erasure window documented in spec and tenant guide; an owner-keyed purge is the owner's call); the history-dependent grouping and the per-interval grouping call for ungrouped notes (pinned by a unit test); `Derived-From` stays the group, not the model-cited subset; no CI smoke test for the `tools/*` measurement scripts.

### Phase 5 traceability (filled in P5-13)

Paths relative to the repo root; `D` numbers are `spec-shared-memory.md` "Phase 5 decisions" (P5-D1 to P5-D9).
`GRP` = `packages/agent-notes/src/domain/belief-groups.test.ts`; `EVD` = `.../domain/belief-evidence.test.ts`; `RND` = `.../domain/render-belief.test.ts`;
`VAL` = `.../domain/validate-belief-output.test.ts`; `OBS` = `packages/agent-notes/src/app/observe-notes.test.ts`; `SCH` = `.../adapters/scheduler/observations-scheduler.test.ts`;
`COMP` = `apps/server/src/agent-notes-runtime/compose-observations.test.ts`; `INT` = `apps/server/src/agent-notes-runtime/observations.integration.test.ts` (real Postgres, `knowhow_test`);
`E2E` = `apps/server/src/__tests__/m30-agent-notes.e2e.test.ts`.

| Requirement | Decision | Code | Test file | Law | Level |
|---|---|---|---|---|---|
| Source notes are never overwritten; derived, never destructive | P5-D1 | `packages/agent-notes/src/app/observe-notes.ts` | OBS | `laws/observations-derived-never-destructive.test.ts` | unit, law |
| Visibility: org belief from org notes only; a private belief belongs to one owner; a group never mixes owners; no private text in an org belief | P5-D8 | `belief-groups.ts`, `observe-notes.ts` | GRP; OBS; INT; E2E | `laws/observations-derived-never-destructive.test.ts`, `laws/db/observations-belief-leak.test.ts` (every read surface, real Postgres) | unit, integration, e2e, law |
| Cross-tenant: tenant B never sees tenant A's beliefs | P5-D3 | `compose-observations.ts` (store), `pg-note-corpus-reader.ts` | INT (same case, second tenant); COMP | `laws/db/observations-belief-leak.test.ts` | integration, law |
| Evidence is a subset of existing, live notes | P5-D5, P5-D8 | `belief-evidence.ts`, `validate-belief-output.ts` | VAL; EVD; OBS | `laws/observations-derived-never-destructive.test.ts` | unit, law |
| A forgotten, disputed or expired note drops out; no evidence left deletes the belief | P5-D5 | `belief-evidence.ts`, `observe-notes.ts` | EVD; OBS; INT; E2E (forget the sources, tick, both beliefs removed) | same law | unit, integration, e2e, law |
| Member removal: a private belief with no owner notes is deleted on the next run | P5-D6 | `observe-notes.ts` | OBS | same law | unit, law |
| Unchanged evidence set is skipped (content hash); idempotent | P5-D3, P5-D4 | `belief-evidence.ts` (hash, `sourceId`), `compose-observations.ts` (header parse) | EVD; OBS; COMP; INT | same law | unit, integration, law |
| Model output is untrusted: schema, size, secret and injection tripwires; a rejected output writes nothing and never fails the run | P5-D8 | `validate-belief-output.ts`, `render-belief.ts` | VAL; RND | none | unit |
| Budget exhaustion stops the run cleanly, records why and how many notes were read; the guard runs before every call | P5-D7 | `observe-notes.ts`, `compose-observations.ts` (gated model), `MemoryCostingRunRecorder` | OBS; COMP; INT | `laws/memory-budget-stops-before-call.test.ts` (Phase 4) | unit, integration, law |
| Model tier: the stage tier, else the tenant `modelTier`; one chat call | P4-D2, P5-D7 | `apps/server/src/agent-notes-runtime/observation-model-tier.ts` | COMP | `laws/memory-model-tier-resolver.test.ts` (LL7) | unit, law |
| LLM errors are isolated and counted; run outcomes and skips recorded | P5-D7 | `observe-notes.ts`, `agent-notes-metrics.ts` | OBS; COMP | none | unit |
| Cluster cap and minimum interval honoured | P5-D7 | `belief-groups.ts`, `observe-notes.ts` | OBS | none | unit |
| Scheduler idle when flags off; no timer until started; tenant errors isolated | P5-D7 | `adapters/scheduler/observations-scheduler.ts`, `compose-observations.ts`, `agent-notes.config.ts` | SCH; COMP | `laws/memory-flags-off.test.ts` (observations arm: idle, running, boot refused) | unit, law |
| Beliefs are marked derived, unverified, origin `agent_belief`; never enriched by an LLM | P5-D2 | `scope.ts`, `search-result-source-observability.ts`, `index-document.ts`, `container-indexing-policy.ts` | E2E (found unverified, origin `agent_belief`); INT (unlabeled for LLM enrichment) | `laws/policy-never-reaches-llm.test.ts`, `laws/enrichment-guard-pins.test.ts`, `laws/observations-derived-never-destructive.test.ts` () | unit, integration, e2e, law |
| Metrics with closed enums, no tenant label | P5-D9 (spec metrics paragraph) | `agent-notes-metrics.ts` | `agent-notes-metrics.test.ts` (existing file, extended) | `laws/metric-naming-cardinality.test.ts` | unit, law |
| Step A measurement and Quality bar evaluation | P5-D9 | `tools/agent-notes-noise-check.ts`, `tools/agent-notes-quality-eval.ts` | `tools/agent-notes-noise-check.test.ts`, `tools/agent-notes-quality-eval.test.ts` | none | unit; the runs are manual (see the record) |

Honest limits of the table: the job flag was removed 2026-12-28 (always on; per tenant `observationsEnabled` is the opt-in, default off), and no real model has written a belief: every model call in the tests
is a fake at the `ChatModel`/`BeliefModel` port, so belief quality, grouping quality and real cost are unmeasured. Step A used a seeded note set and a stand-in; its "beliefs on" figures are an upper bound by construction.
The admin screen was never opened in a browser. The removed-member private belief is deleted on the next run (a window, not at removal); no owner-keyed purge was built.
Ungrouped notes are offered to the grouping model again each run (a grouping call every interval, no writes). Metric names in `observations.*` form first written in P5-1 were replaced by the built `memory_observations_*` names.
Test names above are quoted from the test files at P5-13 and may be shortened with "..." where long.

## Carried over from agent-notes Phase 5 (deferred, not scheduled)

Code-drift check (`CheckNoteAnchors`), true unchanged-repeat detection (agent-notes OQ1), a
`supersedes` shorthand. Each needs a trigger (agents seen doing it, or an owner request) before work.
Open items from the agent-notes verification status (SEA binary, 5,000-note benchmark, enabling the
flag on an instance) are exit checks for phase 1, not separate work.

## Quality bar (what we measure, since vendor benchmarks are not comparable)

Published numbers (Hindsight, Graphiti) are vendor-run on chat benchmarks; ours are curated
engineering notes. Build a small in-repo evaluation and run it per phase:

- Leak law: zero private-note exposures across every read surface (blocking).
- Recall: for a seeded set of notes and questions, share of questions where the right note is in the
  top results; track after each phase and with beliefs on and off.
- Duplicate and conflict rate before and after observations.
- Write-then-read latency and search p50 at 50k to 200k chunks (the spec's existing figures).
- Cost per tenant per period from `llm-usage`.

Do not quote external benchmark percentages in our docs unless the source was read in full.

## Not in scope

Automatic transcript capture (safety question stays open; shared-memory OQ6). Groups smaller than the
tenant (shared-memory Phase 5). Per-bank mental-model pages (wait for phases 1 and 5).

P3-15 done (2026-12-27, observability follow-up): built from the audit list, all unit-tested, names in `spec-shared-memory.md` (row "Phase 3 lifecycle observability") and `docs/ops/hosting.md`: expiry tick counter and heartbeat gauge, one INFO per tick and per tenant (per note is DEBUG; `NotesLogger.debug` is optional), deferral reason, error stage, `agent_notes_push_error_total{source}`, expired-backlog gauges (one writer-side `listExpired` page, so the count caps at 1000), delete-delivered counter and lag histogram in `DeliverPushEvents` (`onDeleteDelivered`, all sources), forget-all `source`/effect size/pending-dropped plus denied and failed WARNs and a `via` field (http, mcp, member_removal), `accounts_member_removed_total` and the incomplete-cleanup WARN (`MemberNotePurgeIncompleteError` separates partial from error), `agent_notes_ttl_applied_total`, `default_ttl` on the config info gauge, `expires_at` on the write log lines, the startup line `agent_notes.lifecycle_config`, bounded `error_kind` instead of `String(error)` in scheduler logs, `schedulerState` removed from `NotesMetrics`, and the scheduler info states split into `idle_listener_off` and `idle_expiry_off`. Skipped: `memory_expired_filtered_total` (reads do not filter expired rows, the P3-D2 read-time hide is still not built, so no read ever filters and there is nothing to count; the backlog gauges measure the gap); a separate `memory.forget_all` MCP log (the use case line now carries `via=mcp`); no tenant label was added to any counter. Not done: a ttl on the log line of `memory.remember` is present, but the `ttlDays` reject reason reuses `validation` (the REST and MCP transports carry no per-note TTL yet). Not run against a live Prometheus; the gauges are unit-tested through a recording meter only.

P4-13 done (2026-12-27, observability follow-up): see `docs/ops/hosting.md` "Phase 4 observability follow-up" and the end of `spec-shared-memory.md` P4-D10. Built and unit-tested: `BudgetGuard` takes an optional logger and counts checks, alerts, unpriced passes and ledger-read time, prunes old alert windows; route request/denied counters and WARN logs in `memory-costing-handlers.ts`; audit line now goes through the structured logger; `memory_costing_updates_total`; spend-readout unpriced counter; settings store timing and error counter (`instrumentStore`); `agent_notes_tenant_ttl_fallback_total{reason}`; startup `memory_costing.composed`. Skipped: per-tenant spend gauge, tenants-enabled gauge, defaults-served counter (cost and cardinality, see the spec). Phase 5 job metrics are specified only.

## Exit for each phase

### Phase 4 traceability (filled in P4-12)

Paths are relative to the repo root; `D` numbers are `spec-shared-memory.md` "Phase 4 decisions" (P4-D1 to P4-D10).
`VAL` = `packages/indexing/src/domain/memory-costing.test.ts`; `STORE` = `packages/indexing/src/adapters/postgres/pg-memory-costing-store.integration.test.ts` (real Postgres, `knowhow_test`);
`BG` = `packages/llm-usage/src/app/budget-guard.test.ts`; `UPD` = `packages/accounts/src/app/update-memory-costing.test.ts`; `GET` = `packages/accounts/src/app/get-memory-costing.test.ts`;
`SPEND` = `packages/accounts/src/app/get-memory-costing-spend.test.ts`; `H` = `packages/accounts/src/adapters/http/memory-costing-handlers.test.ts`; `HI` = `packages/accounts/src/adapters/http/memory-costing-handlers.integration.test.ts`;
`TTL` = `packages/agent-notes/src/adapters/indexing/memory-costing-ttl.test.ts`; `COMP` = `apps/server/src/agent-notes-runtime/compose-memory-costing.test.ts`;
`UI` = `packages/admin/src/screens/memory-costing/MemoryCostingScreen.test.tsx`; `E2E` = `apps/server/src/__tests__/m30-agent-notes.e2e.test.ts`.

| Requirement | Decision | Code | Test file | Law | Level |
|---|---|---|---|---|---|
| Per-tenant settings table, RLS, defaults when no row (observations off, no limit, no TTL) | P4-D1 | `packages/indexing/src/adapters/postgres/migrations/0029_create_memory_costing_settings.sql`, `pg-memory-costing-store.ts`, `packages/indexing/src/domain/memory-costing.ts` | STORE; VAL | `laws/db/memory-migration-defaults.test.ts`, `laws/migration-lists-match-directory.test.ts` | unit, integration, law |
| Settings: closed model tier, integer micro-USD, period, token cap, alert percent, caps, TTL; invalid input rejected | P4-D2, P4-D3 | `packages/indexing/src/domain/memory-costing.ts` (validator) | VAL, "enums are closed: tiers general\|indexing, periods daily\| monthly, no free-text model namesrejects unknown fields so a typo is never a silent no-opreports every bad field, not just the firstnull clears only the nullable fieldsthe database CHECKs reject out-of-range values written around the validatorrejects an invalid or empty patch before touching the database" | none | unit, integration |
| Partial update keeps other fields; concurrent sets both land | P4-D1 | `pg-memory-costing-store.ts` | STORE | none | integration |
| Tenant A's settings invisible to B (store, wire and database) | P4-D1, P4-D7 | store, `accounts` handlers (tenant from session) | STORE; GET "admin\| member can read; tenant comes from input onlyPUT passes the patch with the session's role, user and tenant" | `laws/db/memory-costing-isolation.test.ts` | integration, law |
| Admin-only write, members read (spend included) | P4-D7 | `packages/accounts/src/domain/authorization.ts` (`MemoryCosting`), `update-memory-costing.ts`, `get-memory-costing.ts`, `get-memory-costing-spend.ts`, `memory-costing-handlers.ts` | UPD; H; HI; UI | `laws/accounts-authz-rbac.test.ts` (extended) | unit, integration, law |
| Routes and admin nav, always on (flag `OBSERVATIONS_ADMIN_ENABLED` removed 2026-12-28) | P4-D8 | `memory-costing-handlers.ts`, `accounts-http-server.ts`, `apps/server/src/agent-notes-runtime/compose-memory-costing.ts`, `apps/server/src/config/agent-notes.config.ts` | H; COMP | `laws/memory-flags-off.test.ts` | unit, integration, law |
| Spend so far, last run, notes processed come only from the `llm-usage` ledger; unpriced is never 0 | P4-D4, P4-D5 | `packages/llm-usage` call sites `observations_grouping`/`observations_belief`, `get-memory-costing-spend.ts` | SPEND; UI | none | unit |
| Budget primitive: limit enforced mid-run, stops before the next call, re-reads settings per run, fails closed | P4-D4 | `packages/llm-usage/src/app/budget-guard.ts` (`BudgetGuard`; the spec names it `MemoryBudgetGuard`) | BG | `laws/memory-budget-stops-before-call.test.ts`; `laws/memory-costing-settings-from-db.test.ts` (read from the database, not an env variable) | unit, law |
| Tenant default TTL overrides the env value, future writes only, env fallback | P4-D6 | `packages/agent-notes/src/adapters/indexing/memory-costing-ttl.ts`, `compose-memory-costing.ts`, `update-memory-costing.ts` | TTL; UPD; UI; E2E | `laws/agent-notes-ttl-stamping.test.ts` (existing) | unit, e2e |
| Audit log line and closed-enum counters | P4-D9, P4-D10 | `update-memory-costing.ts`, `packages/llm-usage/src/domain/budget-metrics.ts` | UPD; BG | `laws/metric-naming-cardinality.test.ts` | unit, law |
| Admin screen (ds-* components, semantic tokens), PUTs only changed fields, USD to micro-USD at the edge | P4-D3, P4-D5 | `packages/admin/src/screens/memory-costing/MemoryCostingScreen.tsx`, `MemoryCostingPanel.tsx` | UI | none | unit |

Honest limits of the table: Phase 4 starts no job, so nothing writes the last-run fields (always null; the screen shows "Never"/"None"; the `MemoryCostingRunRecorder` writer port exists and is integration-tested, no caller until Phase 5); the guard is proven against fakes and the ledger
summary shape, not against a real run. P4-D10 builds no spend gauge or counter by tenant (a deliberate cardinality decision; spend is read from the ledger).
The admin screen has unit tests only: it was not opened in a browser. The migration list in `laws/db/db-support.ts` and ~20 integration files carries `0029`.
Open for the lead (unchanged from P4-1): P4-D2 tier enum `general | indexing`, P4-D7 members read spend, P4-D5 last-run fields on the settings row.


Spec amendment merged, requirement-to-test traceability table, an integration test against real
Postgres with RLS, an extension of `m30-agent-notes.e2e.test.ts`, and the feature flag stays off
until the phase 1 leak tests are green.

## Laws per phase (lexlegis)

Recorded in Phase 0 (P0-12). Each law gets a test in `laws/` (high level) or beside the code (low
level) in the phase named. Clone from: `laws/tenant-isolation-read-surface.test.ts` (enumerate from a
registry, with a liveness guard), `laws/search-keyset-pagination.test.ts`,
`laws/agent-notes-author-namespace.test.ts`, and `laws/db/*` via `db-support.ts` (the database name must
contain `test`; never a dev or dogfood database). Phase 0 itself implements only the enrichment law
(P0-4: `laws/policy-never-reaches-llm.test.ts` covers `agent-notes` and `conventions`) and the structural pin `laws/enrichment-guard-pins.test.ts` (forbidden-source list, stamp-SQL exclusion, `llm_enrichment` consumers; ran green 2026-12-27). DB-backed laws were not run in Phase 0: Doppler/`knowhow_test` unavailable here, so the RLS second-variable cost (OQ5) stays unmeasured.)

| Phase | High-level laws (behaviour) | Low-level laws (implementation) |
|---|---|---|
| 0 | No derived rows (proposition, summary, entity, community, conflict) exist for notes, whatever the flags (done). | `agent-notes` stays in `LLM_FORBIDDEN_SOURCES`; visibility never changes a note's source. |
| 1 | Viewer isolation: person B never reaches A's private note through search, fetch, count, list, related, wiki, export or a guessed ref (enumerated from the read-surface registry, with liveness guard). A missing viewer returns `org` rows only. A cursor minted for one viewer is rejected for another. A note is indexed only with the visibility it was pushed with; a push without one is parked. | Tenant-scoped helper argument order is tenant, subject, timeout in every module copy. `viewer` is never optional in a read-port request type. A byte-equality test pins the second RLS policy DDL. No viewer predicate contains `IS NULL`, `IS NOT DISTINCT FROM` or `COALESCE`. Note metadata holds no owner outside the owner column. Wiki export and ingress contexts carry no viewer. Nothing caches across viewers (cache key includes candidate text). Viewer-less cursor hash is byte-identical to the old hash. No memory metric has a label outside its closed enum and none is named `member`, `owner`, `ref`, `key` or `source_id` (checked in `agent-notes-metrics.test.ts`). No `fetch`/`related` denial counter exists (finding 11). |
| 2 | `share`, `unshare`, `forget` and expiry are idempotent and ordered (last write wins by sequence, replay is a no-op). A read-only credential cannot write. | Write tools take the owner from the principal, never from arguments. Tool descriptions state accepted-not-yet-searchable (finding 8). |
| 3 | Member removal deletes that member's private notes and keeps their shared ones; deletion is proven by retrieval, not row counts. **Built (P3-11):** `laws/agent-notes-expiry-forget-retrieval.test.ts` (DB-backed; real `ExpireStaleNotes`/`ForgetAllNotes`/member-removal `privateOnly` plus real `DeleteDocument`, then every read surface enumerated by `laws/support/memory-viewer-world.ts` from the read-surface registries must answer for a deleted note like an unknown id; survivors stay readable; no document, chunk, proposition, embedding or fact_context row remains; unconfirmed forget-all deletes nothing; a repeat queues nothing; another author's and another tenant's notes are untouched; liveness counters per path). Flag-off scheduler idle: `laws/memory-flags-off.test.ts` (expiry action, idle and running arms counted). | Removal and expiry go through one delete path that also removes inbox rows. **Built (P3-11):** `laws/agent-notes-share-forget-ordering.test.ts` runs the real use cases over the inbox harness (`lifecyclePorts()`), including a write still pending when the call starts (pending upsert dropped, last write wins afterwards, another author untouched); `laws/delete-propagation.test.ts` gained liveness counters (stale ids proven absent, note documents among them). |
| 4 | A tenant spend limit, once reached, stops the job before the next model call. **Built (P4-10):** `laws/memory-budget-stops-before-call.test.ts`; tenant isolation of settings under RLS: `laws/db/memory-costing-isolation.test.ts`. | Costing settings are read per tenant from the database, never from an environment variable (the documented TTL fallback excepted). **Built (P4-10):** `laws/memory-costing-settings-from-db.test.ts`; defaults and migration: `laws/db/memory-migration-defaults.test.ts`, `laws/migration-lists-match-directory.test.ts`. |
| 5 | An observation never exposes a source a viewer cannot read (inherits the strictest source visibility). Observations never overwrite a source note. **Built (P5-8):** `laws/observations-derived-never-destructive.test.ts`, `laws/db/observations-belief-leak.test.ts`. | Observations carry `derived_from` refs; the enrichment-forbidden law still holds for source notes. **Built:** `laws/policy-never-reaches-llm.test.ts`/`laws/enrichment-guard-pins.test.ts` cover `agent-beliefs`; **LL7 built (P5-8):** `laws/memory-model-tier-resolver.test.ts` (tier resolver); `laws/memory-flags-off.test.ts` covers the observations scheduler. |

P3-11 done (2026-12-27): laws above (see the Phase 3 row of "Laws per phase"). Erasure caveat the laws do NOT claim: they prove logical absence through the store's own reads and row absence in the tables, not physical erasure; Postgres keeps dead tuples until VACUUM, and WAL, replicas and backups keep bytes until rotation (not measured here). Also fixed: `memory-viewer-world.ts` ignores the new writer-only `forget_all` notes route in its route scan (it is exercised by the new law, not a member read probe).

P3-16 done (2026-12-27, review fixes; details in `spec-shared-memory.md` "Phase 3 review fixes"): S1/F1 member-removal purge drops pending PRIVATE upserts (new optional `visibility` on `deleteUpsertsForPrefix`, `dropUpsertsForAuthor`), so an indexed private note with a queued edit is no longer skipped; S2 purge runs after the key revoke; S3 default TTL without the sweep refuses to boot, and the read-time hide is built in `viewerFilterSql`; S4 acting admin on the audit line plus `memory_admin_delete_total`; S5 bulk forget needs `memory_write`; F2 the dedup touch path refreshes `expires_at`; F4 per-note TTL on REST, MCP, CLI; law F3 fails in CI when the test database gate is closed. Accepted and documented, not changed: sweep delete race (F3), no scheduler stop (F5: the server has no shutdown path), admin delete still skips the backlog guard and rate limit. Also: the plan item "Admin deletes a note by ref" now has a unit test; an e2e case through the real use case and inbox pusher was added later in `m30-agent-notes.e2e.test.ts` ("admin delete-by-ref"; written 2026-12-28, typechecked, not yet run against `knowhow_test`); the HTTP route itself is still unit-tested only.

P4-2 to P4-11 done (2026-12-27, built by earlier items; see "Phase 4 traceability" above for code and tests): additive call sites `observations_grouping`/`observations_belief` (P4-2), `BudgetGuard` in `packages/llm-usage` (P4-3), `memory_costing_settings` table, store and migration lists for `0029` (P4-4), accounts use cases and `MemoryCosting` CASL subject (P4-5), HTTP routes behind `OBSERVATIONS_ADMIN_ENABLED` (P4-6), tenant TTL seam in `agent-notes` (P4-7), composition in `compose-memory-costing.ts` (P4-8), admin screen (P4-9), laws (P4-10), e2e extension in `m30-agent-notes.e2e.test.ts` (P4-11).

P4-12 done (2026-12-27, exit run, `knowhow_test` only, after `pnpm migrate:apply` there (all module migrations applied, `0029` included)): typecheck clean (`tsc -b`); `lint:boundary` no violations (1964 modules, 7483 dependencies);
`lint:schema` passes, the tool's own report is "51 tenant_id table(s) checked, every one has row level security enabled and forced" (the Phase 3 note quoted 0; the tool now checks 51);
unit (no Doppler) 862 of 862 files, 12939 tests, 23 s, golden corpus regenerated (`node tools/build-golden-corpus.mjs`) and byte-identical to the working-tree file, so no further diff to review beyond the Phase 3 one;
integration (config also runs `*.e2e.test.ts`) 140 of 141 files, 1312 tests passed, 6 skipped, 107 s;
`pnpm test:laws` (run in the background) 116 of 116 laws passed, 477 s (7 min 57 s). The Phase 3 note said "over 10 minutes"; the real figure on this machine is under 8.
Doppler-injected noise, listed separately: `packages/knowhow-axi/src/install.integration.test.ts` "hook user-prompt recalls once per session, skips secrets, and prints the save line only when notes are configured" fails only because Doppler injects `KNOWHOW_NOTES_*` (known, product code unchanged).
Not noise, and a process lesson: a first attempt ran the laws in the background while typecheck, unit and integration also used `knowhow_test`; the laws failed to start (`law invitation had a hook failure`) and `m6-connector-health.e2e.test.ts` hit `deadlock detected` in a migration. Both were collisions on the one shared test database, not defects: run the laws and the integration config one after the other, never together. The sequential reruns above are green.
Phase 4 flag `OBSERVATIONS_ADMIN_ENABLED` was removed 2026-12-28 (per-tenant `observationsEnabled` stays default off). Phase 4 starts no job; Phase 5 builds it. Nothing committed or pushed.


P4-14 done (2026-12-27, extra Phase 4 laws): baseline `pnpm test:laws` on the P4-13 tree 116 of 116. Added: `laws/memory-budget-window-concurrency.test.ts` (LL4 UTC window and `>=`/limit 0; LL5 GuardedRunner n up to 4, throwing calls, sticky stop, overshoot below limit plus n calls), `laws/memory-costing-readout-audit.test.ts` (HL5/HL7 spend readout oracle and closed key set; HL6 one audit line and one `updated` per successful change, none on rejection or store failure), `laws/db/memory-costing-patch-merge.test.ts` (LL2, real Postgres), `laws/memory-costing-usd-ui.test.ts` (LL11; `usd.ts` extracted from the panel), plus `packages/admin/.../usd.test.tsx` (drift cases, LL10 token lint). Full run 122 of 122. Not built: LL7 (no tier resolver exists before Phase 5; laws/ forbids skipped placeholders). Known flake: `laws/agent-notes-expiry-paging.test.ts` liveness `afterAll` (an arm such as nullTtl or interleaved is randomly never hit in 25 runs; 3 of 8 runs failed on it, product code is not involved).

P4-15 done (2026-12-27, review-finding fixes; baseline `pnpm test:laws` on the P4-14 tree 122 of 122 before any edit). Fixed: guard fails closed with a money limit on an unpriced period (`unpriced_limit`) and stops on the priced lower bound (S1/F3/F5); alert percent narrowed to 1-99 in validator, migration 0029 CHECK and UI hint (S2/F2); enabling needs a limit or token cap (F4); `onResolveError` wired and counted (F1); `MemoryCostingRunRecorder` + `PgMemoryCostingStore.recordRun` (F5/F9); shared `OBSERVATION_CALL_SITES`/`summarizeObservationsSpend`/`periodStart` for guard and readout, duplicate index dropped (F7/F6); audit stays log-only and alert dedup in-process, both documented in the spec (S3/S4/F6). New tests: real-ledger spend through `PgUsageRecorder` in `agent-notes-real-adapters.integration.test.ts`; `laws/db/memory-costing-isolation.test.ts` now records spend via the real ledger and checks readout and guard per tenant; handler integration test drives real use cases (member 403, admin 200, tenant from session); guard/readout parity unit test; UI tests route fetch by URL and method and cover every control. Not done: the admin screen was still not opened in a browser.

P5-13 exit run (2026-12-27 to 28, `knowhow_test` only, no migration applied, run one after the other): `tsc -b` clean; `lint:boundary` no violations (1984 modules, 7585 dependencies); `lint:schema` passes (51 tenant_id tables, all RLS enabled and forced);
unit (no Doppler) first run 871 of 873 files, 3 failures: two stale assertions in `pg-container-indexing-policy-store.test.ts` (now include `agent-beliefs`, fixed) and the golden corpus check (docs changed; `node tools/build-golden-corpus.mjs` regenerated it), rerun 873 of 873 files, 13055 tests passed;
integration (config also runs `*.e2e.test.ts`, including m30) 142 of 143 files, 1323 passed, 6 skipped, 1 failed: the known Doppler-injected `KNOWHOW_NOTES_*` noise in `knowhow-axi/install.integration.test.ts`;
`pnpm test:laws` (background) 125 of 125 laws passed. Docs names (metrics, flags, files, pnpm scripts) were checked against code by grep. Nothing committed or pushed. Phase 5 flags default off; no real model, live instance or browser was involved.

P5-14 run (2026-12-28, `knowhow_test` only): each new law passed alone (`belief_groups_evidence` 300 runs, `untrusted_output` 150, `lifecycle_counts` 250, `tenants_scheduler` 200, `agent_notes_marking_wire` 500 with the `agent-beliefs` source, `belief_leak` 20). Full `pnpm run test:laws`: 124 of 125 passed, and `costing_isolation` (DB, 500 runs) did not finish because the default 600 s limit was reached (the suite now has 5 more laws and ran slower than the 477 s of P4-12); it passed alone with `--timeout=900`, so the real total is 125 of 125 but only across two runs. Consider `--timeout=900` in `just test-laws`. Typecheck of `laws/` was not run (laws are outside `tsc -b`; vitest transpiles them). Unit and integration suites were not re-run this item (only laws and docs changed).

Flag removal (2026-12-28, owner decision): `AGENT_NOTES_PRIVATE_ENABLED`, `OBSERVATIONS_ADMIN_ENABLED` and `OBSERVATIONS_JOB_ENABLED` were deleted; private-by-default, the costing routes/screen and the beliefs scheduler are always on (scheduler follows `AGENT_NOTES_ENABLED`; each tenant's `observationsEnabled`, default off, is the opt-in). Earlier lines in this plan that name those flags are historical. Verified on `knowhow_test`: m30 e2e (8 tests, incl. the `/mcp` private-until-shared leak check), agent-notes/observations/m4 integration (47 files), laws `belief_leak`, `lifecycle_no_leak`, `memory_flags_off`, `visibility_counts`. Nothing committed.
