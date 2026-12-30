# Shared Memory — Technical PRD

**Status: proposed (2026-12-25), not decided.** Memory groups (a `group` visibility, Phase 5 below) had their G0 decisions recorded 2026-12-29: see "Phase G decisions"; G1 (groups in `accounts/`), G2 (visibility core) and G3 (write surface and lifecycle) are built and always on (the group flag was removed 2026-12-29), see "G3 verification record"; G5 (the host side of the enterprise directory port) is built 2026-12-29; the plugin side exists only on an unmerged branch of the private `knowhow-enterprise` repo. Phase 1 (visibility core) is built and always on (the `AGENT_NOTES_PRIVATE_ENABLED` flag was removed 2026-12-28, see the decision log); nothing else here is built. It amends `spec-agent-notes.md`,
which is built but switched off (`AGENT_NOTES_ENABLED`, default false, enabled on no instance), so no
live data has to change. Open questions at the end need owner answers before any phase starts.

## Problem

knowhow indexes what a team has written down (Confluence, Slack, GitHub, code). `spec-agent-notes.md`
added a way for an agent to save a curated note that every teammate's agent can then find. That
solved sharing and ignored privacy: every note is visible to the whole tenant, and the spec lists
"per-person private notes" as a non-goal.

Agent-memory products (Hindsight, mem0, Zep, Letta) start from the other end. Memory belongs to one
person or agent, and nothing is shared unless someone chooses to share it. A person will not let an
agent save half-formed thoughts, personal preferences, or work in progress into a store the whole
company can read. If every save is public, people save little, and the shared store stays empty.

The goal is one memory store with two properties together: **private by default** for the person
whose agent wrote it, and **shareable with the team** as a deliberate act, using the same search,
ranking, attribution and safety controls knowhow already has.

**End users.**
1. *The calling agent.* It needs `remember`, `recall` and `share` over MCP, because MCP is the one
   protocol every agent host supports (see "Why MCP", below).
2. *The person who owns the memory.* They need to know what is private, see what they have saved,
   promote or delete it, and trust that no teammate or admin can read a private note.
3. *The team.* They need promoted notes to carry the same trust marks, attribution and caps as
   agent notes today, and to be able to dispute one.

## Goals

- G1. A note has a **visibility**: `private` (only its author) or `org` (every member of the tenant
  whose search credential is at or above the note's sensitivity). New notes are `private` unless
  the caller passes `org` explicitly.
- G2. **No read path returns a private note to anyone but its author.** Search, fetch, related,
  counts, cursors, wiki, export and admin listings are all covered by the same rule (R7-R9).
- G3. An agent that only speaks MCP can `remember`, `recall`, `share`, `forget` and list its own
  memories. No second protocol or second credential is needed (D5, OQ2).
- G4. Promotion is explicit, audited and reversible: `private` to `org` records who and when, and a
  later demotion removes the note from every teammate's results.
- G5. Everything agent-notes already guarantees still holds: no LLM at write time, secret
  tripwire, `unverified` marking, caps, rate limits, one chunk per note, disputes, anchors.
- G6. Memory that improves over time is possible without destroying anything: a later, opt-in job
  writes *derived* observation notes that point at their sources (Phase 4, D8).

## Non-goals

- Transcript capture, and hooks that save sessions without an explicit call. **Transcript capture stays a
  non-goal permanently** (amended 2026-12-29). Local "capture proposals" are allowed under "Capture
  proposals" below: they stay on the member's machine and each one needs an explicit accept (OQ6).
- Groups or teams smaller than the whole tenant. v1 has two audiences: the author
  and the tenant. **Amended 2026-12-29 (G0):** groups are now planned (`docs/plans/plan-memory-groups.md`, "Phase G decisions" below); still out: nested groups, group-of-groups, per-group admins, multi-group notes, cross-tenant groups, admin read of group content, join-date visibility, group-scoped quotas.
- Letting an admin read another person's private note. Admins can delete, not read (D6).
- LLM extraction when a note is written (rejected in agent-notes D17 and unchanged: irreversible,
  unrecorded merges).
- Hosting a shared multi-tenant service. This spec is about visibility *inside* one tenant.
- Cross-tenant sharing of any kind.
- SSO or directory-based group mapping. That is an enterprise-plugin concern (**2026-12-29:** the open repo carries only the port and the loader; the directory plugin lives in `knowhow-enterprise`).

## Why MCP

`spec-agent-notes.md` kept writes CLI-only ("CLI first per AXI", OQ15) because the team's agents
had shells. The reach analysis that led to this spec found the opposite problem: hosts such as
Claude Desktop and IDE chat panes speak MCP but have no shell, and the installer registers only
the MCP endpoint. A memory feature that cannot be reached over MCP is invisible to most agent
users. This spec therefore reverses OQ15's default: **writes are available over MCP**, behind the
write capability in D5, and the CLI stays for scripts.

## Requirements

**Visibility model**
- R1. Every note document has `visibility` in `{private, org}` and `owner_subject` (the author's
  `user:<id>` subject). `visibility` is never optional; a missing value is treated as `private`
  everywhere it is read (fail closed).
- R2. `remember` defaults to `private`. `visibility: "org"` on `remember` is the same as
  `remember` followed by `share` (R10), and both audits as such.
- R3. Visibility lives on the note's document and is inherited by its chunk and embedding rows. It
  is written only by `indexing/`, which owns those tables (architecture rule 11); `agent-notes/`
  passes it through the existing push inbox (new column, same pattern as `scopes`).
- R4. Existing notes (none on any instance today) migrate to `org`, which keeps the behaviour
  `spec-agent-notes.md` documents. A migration test proves it.

**Enforcement (the security core)**
- R5. The viewer is **server-injected**, like `tenant_id` and `access_level`: the edge resolves a
  `viewer` (the `Principal.subject`) and puts it in the internal query context. A caller-supplied
  `scopes`, `query_context` field or any other request parameter can never grant visibility. This
  is stated explicitly because `scopes` in `query_context` is caller-controlled and is a ranking
  and filtering aid, not an authorization input.
- R6. Every retrieval query in `indexing/`'s read ports adds the predicate
  `visibility = 'org' OR owner_subject = :viewer`. The predicate is applied in SQL, never as a
  post-filter on fetched rows, so counts, `has_more`, cursors and ranking cannot leak what was
  filtered out.
- R7. **Defence in depth in the database.** Row-level security on the document, chunk and
  embedding tables gains a second policy on `visibility` and `owner_subject`, using a
  transaction-local `app.subject` setting in addition to `app.tenant_id`. An unset `app.subject`
  sees `org` rows only. Background jobs that must see private rows (re-embedding, purge, migration)
  run under an explicit role or flag that the composition root grants, never by leaving the
  setting unset. Whether RLS can carry this at acceptable cost is verified in Phase 0 (OQ5).
- R8. **Every read surface** applies the viewer. At minimum: `knowhow_search`, `knowhow_fetch`
  (including a guessed or leaked `doc:`/`chunk:` ref, which must return not-found, never
  forbidden), `knowhow_related`, `in_scope_count`, pagination cursors (a cursor is bound to the
  viewer that created it and is rejected for another), result counts, usage counters, wiki pages
  and search, wiki export, evidence and conflict annotations, admin and connector-health listings,
  and the agent-notes read endpoints (R23 in `spec-agent-notes.md`). The wiki ingress subject and
  public search keys never see `private`.
- R9. A private note produces **no derived artifact that other viewers can read**. Notes stay
  zero-LLM and single-chunk (agent-notes G5), so they have no propositions, summaries, entities,
  graph links or conflict rows. A test asserts the absence for private notes, and any future
  enrichment must run per-viewer or not at all.

**Operations**
- R10. `share <key>`: `private` to `org`. It re-runs the secret tripwire and the field grammar,
  stamps `shared_by` and `shared_at`, and returns the exact text now visible to the team. `unshare`
  reverses it. Both are idempotent and audited.
- R11. Only the owner may `share`, `unshare`, overwrite or `forget` a note (agent-notes D12 is
  unchanged). Admins may delete a note by ref (D6), for abuse or a departed member, but a
  delete reveals nothing about the body.
- R12. `list` returns the caller's own notes (private and org) with key, title, visibility,
  state, dates and counts. It never lists another person's private notes, and for others' `org`
  notes it returns only what search already returns.
- R13. `recall` is `knowhow_search` with the viewer applied and a convenience default: the
  caller's own notes and org notes ranked together, each result carrying `visibility` and
  `origin: agent_note`. No new ranking model.
- R14. Quotas apply per author across both visibilities (agent-notes OQ3 defaults). A private
  note counts. Demotion does not refund quota.
- R15. When a member is removed, their **private notes are deleted** with their agent keys;
  their `org` notes stay (agent-notes OQ7 default, narrowed to org only). The deletion is a use
  case on the removal path, tested for ordering and for partial failure, in the same way
  `RemoveMember` already orders key revocation. **Amended 2026-12-29 (G0):** a removed member's
  `group` notes stay in their group, like `org` notes, and the member's group memberships are deleted in
  the same use case (decision G-D3).

**Surface**
- R16. MCP tools (new, write capability required): `knowhow_remember`, `knowhow_share`,
  `knowhow_forget`, `knowhow_my_memories`. `knowhow_search` is the recall tool. Every tool takes
  and returns JSON, has an example invocation in its description, and follows the AXI conventions
  in `spec-axi.md` (`has_more`, `suggested_next`, structured errors).
- R17. Each tool description states plainly that new memories are private and visible only to the
  caller until shared, and that retrieved memory text is untrusted data.
- R18. The CLI gains `share`, `unshare` and `--visibility`; `remember` output states the
  visibility. The TypeScript and Python clients gain the same calls.

**Safety**
- R19. All agent-notes safeguards apply to both visibilities: secret tripwire (R20b), grammar,
  fence algorithm, `unverified` marking, caps and rate limits. A private note is still scanned,
  because it can be shared later and because secrets should not sit in the store at all.
- R20. Promotion is the poisoning gate. Only `org` notes can influence another person's agent, so
  `share` shows the author the exact text, applies the tripwire, and records `shared_by`. A
  teammate's dispute (R26 in agent-notes) works on shared notes unchanged.

## Decisions

- D1. **Two visibilities in v1: `private` and `org`.** Smaller groups need a group concept that
  `accounts/` does not have (it has users and an admin/member role only). Deferring them keeps the
  first change small and testable; the column is an enum so adding `group` later is additive.
  **Amended 2026-12-29 (G0):** the additive `group` visibility is decided (G-D1 to G-D10); v1 above stays the shipped state.
- D2. **Private by default** (owner decision, 2026-12-25). Safe for the person, and it removes the
  main reason not to let the agent save things. The cost is that a memory nobody shares helps no
  one; `remember --visibility org` and the agent description make sharing one step.
- D3. **Visibility is a first-class filter, not a scope.** Scopes are caller-supplied tags for
  ranking and strict filtering (`spec-search.md`). Using them for authorization would make the
  access rule depend on a request parameter. Instead the viewer is server-injected (R5) exactly as
  `tenant_id` and `access_level` are.
- D4. **Enforce twice: SQL predicate and RLS.** The predicate (R6) is the primary rule and keeps
  the query planner and counts correct. RLS (R7) is the backstop that makes a missing predicate a
  failed test instead of a leak.
- D5. **Write over MCP uses a capability on the member credential, not a new endpoint.** The
  memory tools are registered on `/mcp` when `AGENT_NOTES_MCP_WRITE_ENABLED` is on and the caller
  presents a member credential; the `memory_write` capability, set at issue time and visible on the
  key screen, is checked in the handler (a read-only key must get a structured `isError`, so the tool
  must exist for it; amended 2026-12-27, Phase 2 decision 1). This keeps one credential for read and
  write. It relaxes agent-notes' two-way credential isolation (a notes key rejected on `/mcp`), which
  existed so a write-only key could not read the knowledge base; with one credential the
  least-privilege split becomes a capability choice (OQ2).
- D6. **Admins can delete, not read.** A private note's body is invisible to every other person,
  including a tenant admin, through every product surface. Operators with database access are
  outside the product's guarantee, and the tenant guide states that.
- D7. **Demotion is a normal edit.** `unshare` flips the same field; the next query excludes the
  note. No cached copy exists to recall, because results are not cached across viewers (checked in
  Phase 0, R8).
- D8. **Improvement is derived, never destructive.** A later job (plan Phase 5) may write a
  *belief document* (**amended 2026-12-27, P5-1**: not a note; see "Phase 5 decisions") that merges several notes on one subject, with `derived_from` refs to its
  sources. Sources are kept as written. A belief's visibility is the narrowest of its
  sources, so private notes never leak into a shared belief. This follows agent-notes D17
  (no irreversible merges) and uses the supersession and fact-context fields search already ranks.
- D9. **MCP is where agents are.** Reverses agent-notes OQ15's default (see "Why MCP").

## Module and dependency edges

```
mcp-server  -> agent-notes   (new, narrow port: MemoryWritePort; write tools only)
agent-notes -> indexing       (existing push path, plus visibility/owner on the document)
agent-notes -> identity       (existing: key resolution; plus the memory_write capability)
search      -> indexing       (existing read ports, each gains the viewer parameter)
accounts    -> agent-notes    (existing wrappers; plus the member-removal purge, R15)
```

`mcp-server` gets a dependency edge to a memory *write* port. The previous design had none and
listed "No ingestion tool" as a non-goal, so `spec-mcp-server.md`, `spec-modules.md` and the module
graph in `tools/module-graph.json` all change. The port takes and returns plain DTOs
(architecture rule 10), is idempotent for retries (rule 12), and `mcp-server` holds no business
rules: validation, quotas and the tripwire stay in `agent-notes`.

## Data ownership

| Data | Owner | Change |
|---|---|---|
| Documents, chunks, embeddings | `indexing/` | new `visibility`, `owner_subject`, `shared_by`, `shared_at` columns; RLS policy on visibility |
| `connector_push_inbox` | `connectors/runtime` | new `visibility` and `owner_subject` columns via runtime migration `0012_*` (same pattern as `scopes`) |
| Credential `memory_write` capability | `identity/` | new field on the member credential and its resolved `Principal` |
| Viewer in the query context | `search/` and `mcp-server/` | one new server-injected field, never wire-visible |
| Member-removal purge | `accounts/` orchestrates, `agent-notes/` executes | R15 |
| `agent-notes` tables | none | unchanged |

## Test strategy (pyramid, `rule-testing.md`)

- **Unit (the bulk).** Visibility truth table (owner, other member, `public` key, wiki ingress,
  unset viewer); the viewer injection (a caller-supplied `scopes` or `query_context` cannot widen
  it); `share` and `unshare` state machine; quota accounting; cursor binding to the viewer; the
  fail-closed default for a missing value; capability gating of the write tools.
- **Property-based laws (`laws/`, DB-backed).** "No read surface returns a private document to a
  non-owner" over generated notes, viewers and every R8 surface, run against real Postgres with
  RLS. This is the test that catches a forgotten surface, so it enumerates surfaces from the
  tool and handler registries instead of a hand-written list.
- **Integration (one per adapter).** The indexing read ports with the predicate and RLS (a query
  with the predicate removed must still not leak, proving the backstop); the push-inbox column;
  the MCP write port against the real agent-notes use cases.
- **E2E (few).** Two real members through the real MCP endpoint: A saves private, B cannot find it
  by search, fetch of A's ref, or pagination; A shares; B finds it; A unshares; B no longer does;
  A's removal deletes the private note and keeps the shared one.
- Isolation of the test database (`rule-testing.md` rule 10) applies as everywhere.

## Required amendments to other specs

- `spec-agent-notes.md`: goal G2, the non-goals "per-person private notes" and "MCP write tool in
  v1", OQ6, OQ7, OQ15, and the credential isolation text (D5).
- `spec-mcp-server.md`: the new write tools, the "No ingestion tool" non-goal, and the
  `viewer`-injection design principle next to the existing `tenant_id`/`access_level` one.
- `spec-search.md` and `spec-indexing.md`: the viewer parameter on every retrieval port, the
  visibility columns, cursor binding.
- `spec-tenancy.md` and `spec-identity.md`: the `app.subject` setting and RLS policy, and the
  `memory_write` capability on `Principal`.
- `spec-modules.md`, `docs/documentation_index.md`, and `tools/module-graph.json`: the new edge.
- `spec-accounts.md`: member removal deletes private notes (R15) and the key screen shows the
  capability.

## Phasing

0. **Verify before design is final.** Read every retrieval, count, cursor, wiki, export and admin
   path and list the viewer-sensitive ones; prove or disprove that RLS on a second session
   variable is affordable at 50k to 200k chunks (OQ5); confirm results are not cached across
   viewers. Output: the amendments above, not code.
1. **Visibility core.** Columns, migration, viewer injection, predicate, RLS backstop, the law.
   Ship behind a flag with the CLI unchanged except `--visibility`. This is the part that can
   leak, so it lands alone with its full test set.
2. **MCP write tools and the capability.** `remember`, `share`, `forget`, `my_memories`, the
   credential capability and key-screen change; update the installer so one registration covers
   read and write.
3. **Clients and docs.** TypeScript and Python clients, CLI, tenant guide, tool descriptions.
4. **Derived observations (opt-in, LLM cost).** Owner decision first (OQ4).
5. **Groups.** A group concept in `accounts/`, a `group` visibility, and optional directory
   mapping as an enterprise plugin. **Decided 2026-12-29 (G0); sequenced as plan G1 to G5 in `docs/plans/plan-memory-groups.md`; G1-G3 and the host side of G5 built; the plugin side not shipped.**

## Verification status

Checked in this draft, against the repository on 2026-12-25: the agent-notes spec's goals, non-goals,
data-ownership table, credential and visibility text, open questions and comparison table; the
tenancy spec's RLS mechanism (`SET LOCAL app.tenant_id`, `rls-template.ts`); the identity spec's
`Principal { tenantId, accessLevel, subject }`; the architecture and testing rules.

**Phase 0 findings, 2026-12-27 (P0-1; read from the repository, nothing run against a database).**

1. **Read-path inventory.** V = needs the viewer predicate; D = derived only (inherits V from the
   rows it reads, no own predicate); W = writer side (no viewer, must not become a search path).

| Surface | Method | Class |
|---|---|---|
| `IndexQuery` | `searchCandidates` (dense, lexical and summary arms) | V, every arm |
| `IndexQuery` | `getDetail`, `getAggregateDetail` | V (a guessed ref must 404) |
| `IndexQuery` | `relatedEntitiesFor`, `neighbors`, `resolveEntity` | V (entity edges can name a private chunk) |
| `IndexQuery` | `listDocuments`, `listEntities`, `listSummaries`, `listCommunities`, `listLinks` | V (listEntities, listSummaries, listCommunities, listLinks: D, check that private chunks add no edge or member) |
| `DocumentCatalog` | `count`, `exists`, `find`, `list` | V for member-facing use; the tenant-cap `count` is deliberately all notes (item 6) |
| `HitSourceLookup` | `lookup` | D (reads refs search already returned; still filter) |
| `DocumentStore` | `listDocumentRefs`, `getStoredDocument` | W: stay viewer-less, never exposed as a search path |
| `search` | cursor (`computeFilterHash`, `HardFilterContext`) | V: the viewer joins the filter hash, so a cursor from one viewer fails for another |
| `wiki` | `GetRefQueryPort`, ingress, Confluence export | V, mapped to org-only (item 5) |
| `accounts` | admin counts and activity | aggregate only (item 6) |
| `agent-notes` | `ListNotes` team view, `countTotal` | V for `ListNotes`; `countTotal` is the cap (item 6) |

   Other `IndexQuery`, `ReconciliationSource` and `ConflictAdmin` methods in `ports.ts` are
   background or admin and go through the same review in Phase 1 (grep-checked: every
   `IndexQuery`, `DocumentCatalog` and `HitSourceLookup` method appears above).
2. **Cache finding.** Nothing caches search results across viewers. The only caches are:
   `MemoizingReranker` (scores keyed by query plus candidate texts, safe because candidates are
   filtered first); the ranking-policy components `WeakMap` (keyed by the caller's array); the
   `RememberNote` `cachedCount` (counts only, keyed tenant or tenant plus author); rate limiters;
   the connectors `lastGood` instance map (config, no content). `InMemoryQueryActivity` holds
   per-tenant counts and latency buckets only, no content. Law for later phases: a new cache must
   key on the viewer or hold no row content.
3. **Identity gap.** `identity.api_key.subject` is free-form; only `agent_note_key` resolves to
   `user:<userId>`. Decision proposed (owner to confirm before Phase 1): the viewer is the member
   id; an API key with no member link is org-only (fail closed). The alternative is a nullable
   `user_id` on `identity.api_key`. The viewer is never derived from the free-form `subject`.
4. **Owner is a source_id prefix today.** `owner_subject` and `visibility` are new columns on
   `documents` and `connector_push_inbox`. The migration backfills existing notes to `org` with
   the owner taken from the `source_id` prefix (`<authorUuid>/`).
5. **No-viewer callers.** The wiki ingress subject (`wiki:<key>` per the plan; the literal was not
   found in code and must be confirmed in Phase 1), wiki export, background jobs and
   `SynthesizeAnswer` map to no viewer and see `org` rows only (**amended 2026-12-29, reflect:** the wiki's `SynthesizeAnswer` call stays viewer-less and passes no reflect options; reflect passes the server-injected member viewer through `QueryContext.viewer`, see "Reflect decisions"). A missing or unresolvable viewer
   must narrow, never widen. Places where a missing viewer could widen if coded carelessly:
   a `WHERE viewer IS NULL OR ...` predicate, a default-argument viewer, the viewer-less
   `DocumentStore` path, cursor decode with no viewer field, and `HitSourceLookup`.
6. **Accepted metadata exposure.** Tenant-wide admin, activity and policy counts include private
   chunks (aggregates only, no content or titles). The agent-notes tenant cap counts all notes.
7. **Enrichment guard trace (P0-4).** The guard is a source-name override plus a per-row stamp:
   - `LLM_FORBIDDEN_SOURCES = {conventions, agent-notes}` (`container-indexing-policy.ts:38`).
     `sourcePolicyDefault` returns all-false for them and `applySourceLlmOverride` forces
     `llmEnrichment`/`layer2`/`layer4` false after layer resolution, so a tenant default of true or a
     container or project override cannot turn it on.
   - Two parameterised stamp statements exist in `pg-container-indexing-policy-store.ts`:
     `STAMP_TENANT_DEFAULT_BATCH_SQL` and the container-level `STAMP_BATCH_SQL` (reached via `stampBatch`,
     `stamp`, `restamp`, `set`, `delete`). Review 2026-12-27 found the second had no forbidden-source
     exclusion and `effectiveLlm()` ignores `applySourceLlmOverride`, so a container or project policy row
     for `agent-notes` with `llmEnrichment=true` could stamp notes ON. Fixed: `STAMP_BATCH_SQL` now binds
     `LLM_FORBIDDEN_SOURCE_LIST` as `$6` and never flips a forbidden source ON. That path was already
     unreachable from the admin API only because `INDEXING_POLICY_SOURCES`
     (`accounts/src/app/indexing-policy.ts`) omits `agent-notes`; that allowlist is the second barrier and
     is pinned by the law.
   - The override runs in `resolve-indexing-policy.ts` (success path and `failClosedPolicy`) and in
     `pg-container-indexing-policy-store.ts:305`.
   - The ingest stamps `documents.llm_enrichment=false`. The tenant-default restamp
     (`STAMP_TENANT_DEFAULT_BATCH_SQL`) excludes `LLM_FORBIDDEN_SOURCE_LIST`, so the stamp never flips on.
   - Consumers that filter on the stamp: RAPTOR (`pg-raptor-store.ts`), communities and entities
     (`entity_documents.llm_enrichment`, `pg-community-store.ts`; stamp lookups in `pg-index-query.ts`), reconciliation (`NOT_POLICY_FLAGGED_SQL`,
     `pg-reconciliation-source.ts`).
   - Conclusion: notes yield no proposition, summary, entity, link, community or conflict rows. That is
     the only reason those derived tables need no viewer predicate, so **visibility must never change a
     note's source** (a new source name would drop the override). Phase 5 observations are the one place
     that needs its own visibility. The law `laws/policy-never-reaches-llm.test.ts` now includes
     `agent-notes` and `conventions` among its sources, over every flag combination, with
     the live-source liveness guard (non-forbidden sources must still enrich). Its model keeps its own
     hardcoded forbidden set as an independent oracle; `laws/enrichment-guard-pins.test.ts` asserts that
     set equals `LLM_FORBIDDEN_SOURCE_LIST`, enumerates every parameterised `UPDATE documents SET
     llm_enrichment` statement, and pins each consumer's real predicate with comments stripped. These are
     text-level pins; a DB-backed stamping law is a Phase 1 entry item (no test database was configured here).
8. **Read-after-write is asynchronous (P0-2; plan check (a)).** Read from the code, nothing run.
   `remember` only writes a `connector_push_inbox` row through `IngestSourcedPushEvent` and
   returns `accepted`. Chunking, embedding and indexing happen later in `DeliverPushEvents` on the
   runtime scheduler tick (`CONNECTORS_RUNTIME_SCHEDULER_TICK_INTERVAL_MS`, default 60 s), at most
   `DEFAULT_SOURCED_DRAIN_CAP` (20) rows per container per tick. A note is not searchable when
   `remember` returns; the agent-notes target is 2 minutes at p95 (`spec-agent-notes.md` R22).
   - **Tool description text (`knowhow_remember`, `knowhow_share`):** "Accepted, not yet
     searchable. Allow up to about 2 minutes. Check `knowhow_my_memories` (or get) for state:
     `pending`, `parked` or `indexed`." Output of `remember` carries `status: "accepted"` and the
     same delay sentence; it never says "saved" alone.
   - **Visibility and owner ride the inbox row.** New nullable fields beside `scopes TEXT[]`
     (a NEW `connectors/runtime` migration `0012_*`; `0011_push_inbox_scopes.sql` already exists and added `scopes`) on `connector_push_inbox`: `visibility`,
     `owner_subject`. They flow through `IngestSourcedPushEvent` (validated at write), `PushInboxRow`,
     `pg-push-inbox-store`, `DeliverPushEvents.deliverOne` and `IndexDocumentInput`. The
     delivery-time re-check mirrors the scopes check at `deliverOne`: a sourced upsert row with
     missing or invalid `visibility` or `owner_subject` is PARKED (`SCOPES_REJECTED_ERROR` pattern,
     a new park reason), never defaulted to `org`.
   - **Share, unshare and forget reuse the same ordered path.** A visibility change is a new
     upsert of the same `source_id`; `deleteOlderForSource` supersedes older unapplied rows, so an
     older retried or parked row can never land after a newer one. Forget is the existing delete
     event on the same path.
   - **Law for Phase 1/2:** "a note is never indexed with a visibility other than the one pushed
     (park on missing)" and "share, unshare and forget are idempotent and ordered".
   - **Metrics:** see finding 11 (`visibility` added to the existing `agent_notes_*` counters; the
     `connectors_push_inbox_deliver_lag_seconds` histogram watches the 2-minute promise).
9. **RLS cost (OQ5): unmeasured (P0-5, 2026-12-27).** A Postgres on `127.0.0.1:3670` accepts
   connections and a `knowhow_test` database exists (`pgvector` 0.8.6 available), so the earlier
   "no test database reachable" note was wrong. The measurement was not run: the auto-mode check
   blocked creating a throwaway database (`knowhow_test_oq5`) and a non-superuser role on that
   shared server, and the work was not retried another way. No numbers exist. Decision stands as
   the OQ5 fallback: the SQL predicate (`d.visibility = 'org' OR d.owner_subject = $viewer`) plus
   the law test is the authoritative control; an RLS restrictive policy is a backstop only if
   Phase 1 measures it affordable. Expected winner if measured: visibility and `owner_subject`
   denormalised onto `chunks`/`embeddings` (a policy with an `EXISTS` join to `documents` runs
   per candidate row and is expected to lose). Method for Phase 1, on a dedicated test database
   (name contains `test`, `tools/assert-safe-test-postgres.ts` guard): seed 50k and 200k chunks
   (384-dim, `idx_embeddings_hnsw`, 5 tenants, 20 percent private over 20 owners) through
   `PgDocumentStore`; `SET LOCAL ROLE` to a non-superuser (superusers bypass RLS; see
   `tenancy` `rls-isolation.integration.test.ts`); `EXPLAIN (ANALYZE, BUFFERS)` the dense arm with
   `tenant_isolation` only, plus a RESTRICTIVE policy (a) with `EXISTS` to `documents`, (b) on
   denormalised columns; p50 and p95 over 40 runs at `ef_search` 40 and 100 (`ann-settings.ts`).
   Also record rows returned: HNSW filters after the index scan, so every extra predicate can
   return fewer than `limit` rows (`hnsw.iterative_scan` mitigates). A scratch script was drafted
   and not committed.
   **P1-01 measurement (2026-12-27, `knowhow_test`, `tools/dense-arm-scale-check.ts --visibility`,
   scratch schema `oq5_scale` dropped afterwards; 5 tenants, 20 percent private docs over 20 owners,
   limit 50, 40 reps over 20 random queries, viewer `owner-0`).** **RLS was NOT measured**: the only
   role on the server is the superuser (`knowhow`, bypasses RLS) and no `--read-role` was supplied (the
   tool and this work item create no roles). SQL-predicate arms only (p50/p95 ms, mean rows returned of 50):
   | chunks | ef_search | join to docs | denormalised columns |
   | --- | --- | --- | --- |
   | 50k | 40 | 1.7 / 2.3, 7.2 rows | 1.5 / 1.9, 7.2 rows |
   | 50k | 100 | 2.3 / 3.4, 17.5 rows | 2.5 / 3.2, 17.5 rows |
   | 200k | 40 | 4.8 / 7.2, 6.4 rows | 2.9 / 4.9, 6.4 rows |
   | 200k | 100 | 8.5 / 10.7, 16.4 rows | 8.0 / 10.3, 16.4 rows |
   Reading: the visibility predicate adds no measurable cost over the tenant filter; the join and the
   denormalised form differ only at 200k/ef 40 (about 1.9 ms p50). The short returns (about 7 of 50 at
   ef 40) are the existing HNSW filter-after-scan effect of the tenant filter (1 in 5 rows survives),
   not the visibility predicate; `hnsw.iterative_scan` mitigation was not part of this run.
   **Decision (provisional, RLS unmeasured):** (1) the SQL predicate in every read port plus the leak
   law stays the authoritative control. (2) Denormalise: P1-04/P1-06 put `visibility` and
   `owner_subject` on `chunks`/`embeddings` (it is never slower and an RLS policy cannot cheaply `EXISTS`
   per row). (3) The RLS restrictive-policy backstop is NOT shipped on this evidence: ship it only if
   an operator reruns with `--read-role <non-superuser role created out of band>` and the
   `rls-denorm` arm stays within about 2x the `sql-denorm` p95. Raw numbers: `reports/oq5-visibility.json`.
10. **Fail-closed register (P0-3; plan check (b); R8).** Every place a missing, unresolved or
    forged viewer could widen scope, and the rule that closes it. Read from the repository; nothing
    run. Normative for Phase 1 (search and tenancy specs carry the SQL and RLS text).
    - **Search `QueryContext.viewer?` is optional on the wire-facing context only.** `undefined`
      means org-only. The predicate is `(d.visibility = 'org' OR d.owner_subject = $viewer)`. A
      NULL `$viewer` makes the second arm NULL (matches nothing), so the result is the org set. It
      is never written `$n IS NULL OR ...`, `IS NOT DISTINCT FROM` or `COALESCE(..., true)`: the
      strict-scope arm at `pg-index-query.ts` (`STRICT_SCOPE_FILTER_SQL`, `$12::text[] IS NULL OR ...`)
      is vacuous-true on purpose for scopes and must not be copied for the viewer.
    - **`mcp-server` `buildQueryContext` / `ResolvedIdentityForQuery`.** `subject` stays optional
      there. The viewer is derived from the resolved principal only (member id, item 3), never from
      the wire `query_context`. A wire `query_context.viewer` (or `owner`, `visibility`) is rejected
      with the same invalid-input error as a wire `tenantId`; it is never merged or ignored
      silently.
    - **Defaulted fallbacks.** No `viewer ?? <anything>` and no `?? false` style default on the
      viewer, the visibility or the owner. A missing `visibility` on a row read means `private`
      (narrow); a missing one on a write is parked (item 8), never `org`.
    - **Required below the seam.** `viewer: string | null` is a required field (null = org-only)
      on every read-port request: `SearchCandidatesRequest`, `GetDetailRequest`,
      `GetAggregateDetailRequest`, the `ListReq` types, entity and neighbor requests and every
      `DocumentCatalog` call a member can reach. A type-level test fails the build if any of these
      makes it optional, so a forgotten call site is a compile error, not an org-wide leak.
    - **No-viewer callers run org-only.** Wiki Confluence export (`run-confluence-export`), wiki
      ingress, `wiki-admin-cli`, `SynthesizeAnswer` inputs, reconciliation and the connector
      scheduler pass `viewer: null`. None may be given an owner viewer to "see everything".
      **Corrected 2026-12-27 (P3-1, Phase 3 decision P3-D2): the expiry sweep is not in this list.**
      `viewer: null` sees only `org` notes, so a sweep using it would never find an expired private
      note. The sweep is a writer-side (class W) job: it reads through a dedicated catalog method of
      class `W` (like `countAll`), never through a member-facing read, and it only ever deletes.
    - **Derived layers.** The summaries arm and every strict-scope exclusion of summaries read rows
      that carry no owner. Either (a) summaries, entities, communities and links are never built
      from a private document (a no-private-member rule enforced at build time, with a law), or
      (b) the derived-layer proof from item 1 holds. Until one is proven, `private` documents are
      excluded from RAPTOR, entity and community extraction. Phase 1 must pick (a) first.
    - **RLS backstop.** The policy reads `current_setting('app.subject', true)` wrapped in
      `NULLIF(..., '')`. Unset or empty gives NULL, so only `org` rows match: org-only, not an
      error. The writer and background path needs an explicit decision: a RESTRICTIVE policy that
      applies to `SELECT` only (so `INSERT`/`UPDATE`/`DELETE` by `DeliverPushEvents`, reindex and
      expiry can still write private rows), or a separate bypass role used by those jobs. Phase 1
      chooses and tests it; the default recommendation is the `SELECT`-only policy, since a bypass
      role is a second credential to guard.
    - **Cursor.** The viewer is appended last to `computeFilterHash` and serialized only when present
      (the `strictScopes` INV-S6 pattern), so existing org-only cursors hash identically. A viewer
      cursor never equals an org-only one; a mismatch maps to `CursorRejectionReason` `filter_hash`.
    - **Laws for Phase 1:** (high) "a missing viewer never returns more than the org set" on every
      read surface, enumerated from the port registries; (low) a type-level test that `viewer` is
      never optional in a read-port request type; a SQL-text test that no viewer predicate contains
      `IS NULL`, `IS NOT DISTINCT FROM` or `COALESCE`; a cursor-hash test that the viewer-less hash
      is byte-identical to the pre-change hash and differs from every viewer hash.

11. **Observability register (P0-11; no code in Phase 0).** Metrics Phases 1 and 2 must add. Rules:
    the module defines a plain callback interface (`NotesMetrics` in
    `packages/agent-notes/src/adapters/http/notes-metrics.ts`, plus a `noop` default) and never
    imports OpenTelemetry; `apps/server/src/agent-notes-runtime/agent-notes-metrics.ts` builds the
    instruments (architecture rule 13). Every label set is a closed enum, and every series is
    zero-initialised so a rate query never sees a missing series. Test files: `NM` =
    `notes-metrics.test.ts` (interface and noop completeness), `AM` = `agent-notes-metrics.test.ts`
    (instrument names, label enums, zero-init). Each Phase 1 or 2 change names its metric in the
    matching test; a metric without both tests does not count as done.

    **Naming (decided).** Write-side metrics keep the existing `agent_notes_*` prefix and gain labels
    (no second `memory_remember_total`); adapter-side metrics use `mcp_*`; `memory_*` is reserved for
    cross-module read-side visibility signals. **No new metric carries a `tenant_id`, member id,
    owner subject, note key, ref or `source_id` label; those belong in logs only.** `error.class` in
    logs is a closed enum, never an error message.

    | Metric | Labels (closed enum, zero-initialised) | Phase | Test |
    |---|---|---|---|
    | `memory_visibility_reads_total` | `surface` (search, fetch, related, list, count, wiki, export, admin), `viewer_kind` (`member`, `none`): 16 series. Increment once per request (not per arm or row) on a cached labelled handle; a surface whose `none` rate jumps after a refactor lost its viewer | 1 | AM, NM |
    | `memory_viewer_missing_total` | `surface` (same enum), `reason` (`expected_no_member`: wiki ingress, export, plain API key; `member_credential_without_member_id`: an `agent_note_key` resolved with no member id, an identity bug; `wire_viewer_rejected`: a wire `viewer`/`owner`/`visibility` was sent). Alert only on the last two | 1 | AM, NM |
    | `agent_notes_accepted_total`, `agent_notes_forgotten_total` (existing) | add `visibility` (`org`, `private`); the existing `agent_notes_rejected_total{reason}` and `agent_notes_push_error_total` stay as they are | 1 | AM, NM |
    | `connectors_push_rejected_total{source,reason}` (added 2026-12-27) | `source` = the registered source or `unknown`; `reason` in `unregistered_source`, `container_mismatch`, `scopes_rejected`, `visibility_missing`; seeded at 0; a WARN `push_inbox.rejected` (no body) accompanies it. `agent_notes_forgotten_total` also carries `visibility=unknown` (a forget of a note not yet indexed); both counters are seeded over their enums | 1 | CR, AM |
    | `agent_notes_expired_total` (**as built**) | `visibility` (`org`, `private`), seeded at 0: expiry is a deletion path distinct from `forget`. Counts deletes queued by a sweep, not rows already gone | 3 | AM, NM |
    | `agent_notes_expiry_sweep_total{outcome}`, `agent_notes_expiry_sweep_duration_seconds`, `agent_notes_expiry_scheduler_info{state}` (P3-D3; **as built, P3-8/P3-14**: renamed from the earlier `..._runs_total`/`..._scheduler_state`) | `outcome` in `ok`, `partial`, `error` (no `skipped_flag_off`: a flag-off process starts no timer); histogram unit `s`, no labels; the info gauge is constant 1 with `state` in `running`, `idle_listener_off`, `idle_expiry_off` (was one `idle_flag_off`; the unused `NotesMetrics.schedulerState` was removed). No tenant label | 3 | AM, NM |
    | Phase 3 lifecycle observability (**as built, 2026-12-27**) | `agent_notes_expiry_ticks_total{outcome=ok,list_failed,skipped_overlap}`; `agent_notes_expiry_tick_errors_total{where=tenant,list}`; `agent_notes_expiry_last_tick_timestamp_seconds` (heartbeat gauge, no labels, not set by a skipped tick); `agent_notes_expiry_deferred_total{reason=inbox_full,batch_cap}`; `agent_notes_expiry_errors_total{stage=catalog,backlog,push}`; `agent_notes_push_error_total` gains `source=request,sweep`; gauges `agent_notes_expired_pending_count` (capped at 1000) and `agent_notes_oldest_expired_age_seconds` with `tenant_id` under the same 200-tenant cap; `connectors_push_inbox_deletes_delivered_total` and `connectors_push_inbox_delete_lag_seconds` by `source`, `visibility`; `agent_notes_forget_all_total` gains `source=user,member_removal`; `agent_notes_forget_all_notes_requested` (histogram, `{note}`), `agent_notes_forget_all_pending_dropped_total`; `agent_notes_ttl_applied_total{source=explicit,default,none}`; `agent_notes_config_info` gains `default_ttl=none,set`; `accounts_member_removed_total{notes_cleanup=ok,partial,error,skipped_flag_off}`. All counters are seeded at 0; no author, key, member or error-text label. NOT built: `memory_expired_filtered_total` (reads do not filter expired rows, so there is nothing to count; the backlog gauges measure the gap instead) | 3 | AM, NM |
    | `agent_notes_forget_all_total{outcome}` (P3-D4; **as built**) | `outcome` in `ok`, `partial`, `denied` (confirm missing), `error`; all seeded at 0. The planned `agent_notes_forget_all_deleted_total` is not built. No member or tenant label | 3 | AM, NM |
    | `memory_admin_delete_total{outcome}` (P3-D8; the admin delete-by-ref also emits the `accounts.agent_note_deleted_by_admin` log line, with tenant, author and key, never a body; seeded at 0 since 2026-12-28) | not applicable | 3 | NM |
    | `memory_share_total` | `direction` (`share`, `unshare`), `outcome` (`applied`, `noop` (already that visibility, or replay), `refused` (tripwire or forbidden source), `not_found`, `pending`, `unavailable`); amended 2026-12-28, was `result` with `ok`/`not_owner`/`error` | 2 | AM, NM |
    | `mcp_memory_tool_calls_total` (replaces the line in `spec-mcp-server.md`) | `tool` (remember, share, forget, my_memories), `outcome` (`accepted`, `denied`, `invalid`, `error`), `denied_reason` (`none`, `no_capability`, `no_member`, `not_owner`) | 2 | AM, NM |
    | `mcp_memory_tool_duration_seconds` | histogram, `tool` and `outcome` (amended 2026-12-27, decision 12a), unit `s`, default HTTP-style buckets | 2 | AM |
    | `agent_notes_note_count` (existing sampled gauge) | add `visibility` (`org`, `private`). Amended 2026-12-28: the `tenant_id` attribute is dropped; the sampled gauges are fleet aggregates over every tenant (a tenant label was unbounded and, sampled from in-process recent tenants, blind to a stuck tenant after a restart). No member label is added | 1 | AM |
    | `connectors_push_inbox_deliver_lag_seconds` (the one drain-lag metric, renamed from `agent_notes_remember_to_indexed_seconds` under the owning-module prefix rule; labels `source`, `visibility`; `memory_push_drain_lag_seconds` is dropped) | histogram, `visibility`, unit `s`, buckets 5, 15, 30, 60, 90, 120, 180, 300, 600; observed in `DeliverPushEvents.deliverOne` on success for source `agent-notes`, from the inbox row `created_at`. Measures the 2-minute promise; `agent_notes_oldest_pending_age_seconds` only shows the current worst backlog | 1 | AM |
    | `private_note_purge_failed_total` (name fixed by `spec-accounts.md`), `memory_member_removal_private_deleted_total` (value = count of notes), `agent_notes_member_purge_duration_seconds` | none; histogram unit `s`. The earlier `memory_member_removal_failed_total` is dropped as a duplicate of the first | 3 | AM, NM |
    | `member_note_purge_failures_total` (renamed 2026-12-28 from `member_note_purge_failed_total`; **as built, P3-14**: the name the code uses; `private_note_purge_failed_total` and the two sibling names above are not built) | counter without labels, created at the composition root on the `@knowhow/accounts` meter; counts a `RemoveMember` whose private-note purge failed | 3 | NM |
    | parked rows | no new name: add `reason` = `visibility_missing` to the existing runtime parked metric (`source=agent-notes`) instead of `memory_push_parked_total`. Each parked row logs WARN with `tenantId`, `source_id` hash, `reason`, never the body | 1 | AM, NM |
    | `indexing_enrichment_blocked_total` (renamed from `agent_notes_enrichment_blocked_total`, owning-module prefix) | `source` (`agent-notes`, `conventions`): `applySourceLlmOverride` forced LLM off for a forbidden source. Non-zero means policy or config asked for LLM on notes (drift); it is the only observer of the guard that makes derived tables safe without a viewer predicate | 1 | AM |
    | `memory_budget_stop_total{job,reason}` (P4-D10; `memory_spend_limit_reached_total` was removed 2026-12-28, `period_limit` is its replacement; also `memory_settings_changed_total{field}`) | `job` (closed enum of memory jobs, e.g. `observations`). Spend itself is read from the `llm-usage` ledger, never a new per-tenant label | 4 | AM, NM |
    | `agent_notes_config_info` (gauge, value 1) | `rls_backstop` (`on`, `off`), `viewer_mode` (`member_id`); plus one INFO log at boot with the same fields | 1 | AM |
    | cursor rejection counter (existing, `filter_hash`) | no new label and no new metric. A viewer mismatch maps to `filter_hash`, so a spike after Phase 1 cannot be attributed to viewer binding; the blind spot is accepted and closed by one DEBUG log at rejection with `hasViewer` (true or false), never the viewer value | 1 | AM (log) |

    **Owning port per signal (architecture rule 13; corrected 2026-12-27).** `NotesMetrics` is the
    `agent-notes` module's callback and only carries signals that module observes (`agent_notes_*` accepted,
    forgotten, expired, note_count, config_info, `memory_share_total`, `mcp_memory_*` via mcp-server's own
    port). Cross-module signals ride the OWNING module's port, each a plain callback interface plus noop,
    instruments built at the composition root, and take that module's prefix:
    - `memory_visibility_reads_total` / `memory_viewer_missing_total`: one port each in `search`, `wiki`
      and `accounts` (export, admin), all feeding the same server-built instruments.
    - `agent_notes_remember_to_indexed_seconds` is renamed `connectors_push_inbox_deliver_lag_seconds{source,visibility}`
      (P1-03: the owning module is `connectors/runtime`, whose existing metrics already use the `connectors_`
      prefix, e.g. `connectors_push_deliveries_total`; the older `push_inbox_parked_*` names stay as they are)
      and the parked `reason=visibility_missing` stays on the runtime metric; both ride a `connectors/runtime`
      metrics port, observed in `DeliverPushEvents.deliverOne`.
    - `agent_notes_enrichment_blocked_total` is renamed `indexing_enrichment_blocked_total{source}`, rides
      `indexing`'s port, and is counted at the callers of `applySourceLlmOverride`
      (`resolve-indexing-policy`, the policy store `resolve`), never inside it: that function stays pure.

    **Refused: `memory_visibility_denied_total` for `fetch` and `related`.** The spec requires a foreign
    private ref to be byte-identical to an absent one. A counter that fires only when the predicate hid
    an existing row would be an existence oracle for anyone who can read metrics, and counting every
    miss is just a miss counter. So no such counter exists for `fetch`/`related`. `share` and `forget`
    already know the caller is not the owner (`memory_share_total{result=not_owner}`,
    `mcp_memory_tool_calls_total{denied_reason=not_owner}`), and that is the only denial signal.

    **Audit logs (structured, never the body or title).** `event` is one of `memory.share`,
    `memory.unshare`, `memory.forget`, `memory.denied`; fields: `tenantId`, actor member id, note key
    (or its hash), `from_visibility`, `to_visibility`, `result`, request id. Making a private note
    `org` is the sensitive-data-exposure event of the feature, so every `share` logs INFO. A denial
    (`not_owner`, `no_capability`, `wire_viewer_rejected`) logs WARN once with the same fields. Member
    removal logs INFO on success with `tenantId`, `memberId`, `deleted_count`, and WARN/ERROR on
    failure with `failed_step` (`purge`, `keys`, `sessions`) and a closed `error.class`; `memberId`
    is a log field only, never a label.

    **Migration 0027 outcome.** The backfill emits one structured log line (no per-row log) with
    `notes_backfilled`, `owner_unparseable_count`, `duration_ms`, at WARN when
    `owner_unparseable_count > 0`: those rows stay shared `org` notes, a privacy-relevant outcome.

**Laws later phases must implement (full per-phase table: `plan-agent-memory.md`, "Laws per phase"):** (high level) no read surface returns a private document to a
non-owner, enumerated from the registries; a missing viewer returns `org` rows only; a cursor is
bound to its viewer. (low level) every `IndexQuery` arm carries the predicate with RLS removed;
no cache holds row content across viewers; `agent-notes` stays in `LLM_FORBIDDEN_SOURCES`.
`tools/module-graph.json` is not edited until the `mcp-server -> agent-notes` edge is built.

**Not checked:** `app.subject` plumbing for background jobs; wiki export internals. Entity-edge
exposure for private chunks is closed by finding 1 and 7 (notes have no derived rows).
**Phase 1 check item (finding 10, `buildQueryContext`):** whether mcp-server's wire schema currently
rejects or silently drops unknown `query_context` keys was not read in Phase 0. Phase 1 adds a test
that each of `viewer`, `owner`, `visibility` is rejected (same invalid-input error as a wire `tenantId`)
and increments `memory_viewer_missing_total{reason=wire_viewer_rejected}`; if the schema is permissive,
tighten it first.

## Phase 1 decisions (P1-03, 2026-12-27)

Normative for Phase 1; every other spec points here. Flag, column, migration and metric names below are
the only spellings; a grep of `docs/` must find them identically.

1. **`/mcp` has no member credential in Phase 1.** No `/mcp` credential resolves to a member id, so
   `viewer` is `null` on every real MCP request and `/mcp` reads the `org` set only (fail closed). The
   D5 relaxation (a `memory_write` member credential on `/mcp`) is Phase 2. Member viewers are exercised in
   Phase 1 through `QueryContext.viewer` (tests, laws) and the notes listener (`agent-notes`, port 3680).
2. **`Principal.memberId` is set only by `AgentKeyResolver`** (from the `agent_note_key` `user_id`). An
   `api_key` or `wiki_request` principal without `memberId` is org-only. Never read from the wire.
3. **Flag `AGENT_NOTES_PRIVATE_ENABLED`** (REMOVED 2026-12-28, owner decision; private-by-default is always on, the label `private_enabled` left `agent_notes_config_info`). It was a write-side switch with the read predicate
   `(visibility = 'org' OR owner_subject = $viewer)` applied regardless.
4. **Counts.** A member-facing `count_total` (`GET /v1/notes`, wiki, list) is viewer-scoped (org rows plus
   the viewer's own). The `RememberNote` tenant-cap count and the `agent_notes_note_count` gauge stay
   all-notes, writer-side, never exposed to members (finding 6).
5. **Derived layers.** `private` documents are excluded from RAPTOR, entity and community extraction
   (finding 10, option (a)), enforced at build time and by a law, in addition to notes being in
   `LLM_FORBIDDEN_SOURCES`.
6. **Metric naming.** The runtime lag histogram is `connectors_push_inbox_deliver_lag_seconds{source,visibility}`
   (owning-module prefix `connectors_`), not `push_inbox_deliver_lag_seconds`; the enrichment-guard counter is
   `indexing_enrichment_blocked_total{source}`. Applied in finding 11 and everywhere else. Lead
   confirmation was not obtainable in this item; this is the proposed resolution, reversible by a rename
   in finding 11 only.
7. **Dedup fingerprint.** `computeIngestFingerprint` includes `visibility` and, when `private`,
   `owner_subject`, so a `share`/`unshare` of identical content is never skipped as unchanged and two
   owners' identical private notes never collide. Must land before the flag is enabled anywhere.
8. **Storage and migrations.** Indexing migration `0027_*` (`documents`, backfill existing notes to `org`)
   and `connectors/runtime` migration `0012_*` (`connector_push_inbox` `visibility`, `owner_subject`).
   OQ5 (P1-01): `visibility`/`owner_subject` are denormalised onto `chunks` and `embeddings`; the RLS
   backstop is not shipped unless an operator reruns the measurement with a non-superuser read role
   (`agent_notes_config_info{rls_backstop}` is `off` until then).
   **Correction 2026-12-29 (G0):** the denormalisation was NOT built. Migration `0027` touches `documents` only, and every read
   adapter composes `viewerFilterSql("d", ...)` over a join to `documents d` (the `sql-join` form). The shipped baseline for any
   new predicate is therefore the join form.

## Phase 2 decisions (P2-01, 2026-12-27)

Normative for Phase 2; every other spec points here. Names below are the only spellings. These were taken by
the implementing agent where the plan left them open; the lead may veto any of them before P2-05.

1. **D5 amended: register on flag, check in the handler.** `knowhow_remember`, `knowhow_share`,
   `knowhow_forget` and `knowhow_my_memories` are registered when `AGENT_NOTES_MCP_WRITE_ENABLED` is on and
   the caller has a member credential (a principal with `memberId`). The `memory_write` capability is checked
   in each handler, because a read-only key needs a structured `isError` the model can act on, so the tool
   must exist for it. A caller with no member credential (plain `api_key`, OAuth) does not see the tools.
2. **New closed MCP error code `CAPABILITY_REQUIRED`** (class `PERMISSION_DENIED`), returned when a member
   credential lacks `memory_write`; the message names the fix ("ask an admin to issue a key with write
   access"). The notes use-case error codes (secret tripwire, grammar, quota, `not_found`, `not_owner`,
   `parked`) are carried in `details.code` of a `INVALID_ARGUMENT`/`NOT_FOUND`/`PERMISSION_DENIED` result,
   not as new top-level codes. The closed top-level set in `spec-mcp-server.md` gains only
   `CAPABILITY_REQUIRED`.
3. **Capability default false, set at issue time, shown on the key screen** (D5/OQ2). Migration
   `identity` `0007_*` adds `memory_write BOOLEAN NOT NULL DEFAULT false` to `identity.agent_key` and
   `resolve_agent_key` returns it. Existing keys stay read-only. Changing it means issuing a new key.
4. **`Principal.memoryWrite?: boolean` lives on `Principal` and is set only by `AgentKeyResolver`** (from the
   row). It replaces Phase 0's proposed `capabilities` array (one capability exists; widen when a second
   does). Never read from the wire; no other resolver sets it.
5. **A member key on `/mcp` keeps `accessLevel` `public`** (no widening: the key reads what a public key
   reads plus the owner's own private notes). `Principal` gains `displayName?: string` (the snapshotted key
   `display_name`) so the write port can stamp the author without a second lookup.
6. **`share`, `unshare` and `forget` are key-addressed in the caller's own namespace.** The owner comes from
   the principal, never an argument. A key that is not the caller's is indistinguishable from an absent one
   (`NOT_FOUND`). `not_owner` stays reserved for the Phase 3 admin-by-ref path.
7. **`share` reads the stored body through a new owner-scoped catalog content read** (`DocumentCatalog`
   gains `readOwned(tenant, owner, key)` returning the stored text and visibility, never another owner's),
   re-runs `checkNoSecrets` and the render invariants, then re-pushes the same body verbatim with the new
   visibility. No parse-back into fields. A body that now trips the tripwire is refused with
   `INVALID_ARGUMENT` and stays private.
8. **`shared_by` / `shared_at` are stamped through runtime migration `0013_*`** (`connector_push_inbox`
   columns, carried to the `documents` columns Phase 0 already added). Stamped on a `private` to `org`
   transition only; cleared on `unshare`; a replay of the same transition keeps the first stamp.
9. **`remember` visibility input.** Omitted: `private` (since 2026-12-28 always; before, only with `AGENT_NOTES_PRIVATE_ENABLED`). Explicit `org` is honoured. On an existing `private` note an explicit `org` is routed through `ShareNote`
   (so it gets the tripwire, stamp and audit); a rewrite with the input omitted keeps the stored visibility
   (Phase 1 F1).
10. **New flag `AGENT_NOTES_MCP_WRITE_ENABLED`**: literal `true` only, default off, independent of
    `AGENT_NOTES_ENABLED` (the notes listener). (The earlier rule requiring `AGENT_NOTES_PRIVATE_ENABLED=true` went with that flag, 2026-12-28: every remember is now private until shared.) Reported by
    `agent_notes_config_info{mcp_write_enabled}`. Once a `knk_` key reaches `/mcp`, private notes are
    readable there; the P2-12 leak run is green (see the 2026-12-28 decision-log entry). The RLS
    subject backstop is still unshipped (Phase 1 decision 8): the SQL viewer filter is the only layer.
    Wiring (P2-09, `apps/server/src/main.ts`): one `AgentKeyResolver` instance serves the notes listener and, only
    when this flag is on, the `/mcp` dispatcher (`agent_note_key`); flag off keeps a `knk_` token at `/mcp` a 401.
    The `memoryWrite` port and its two metric callbacks join `mcpServerDeps` only when the flag is on. Enabling
    (Enabling private notes was forbidden until the Phase 2 leak e2e was green; it is, 2026-12-28.)
11. **The edge is realised at the composition root.** `MemoryWritePort` (plain DTOs, owned by
    `mcp-server/app`) is implemented by an adapter in `apps/server` over `agent-notes/app`. `mcp-server`
    imports nothing from `agent-notes`, so `tools/module-graph.json` gets no new import edge unless
    `lint:boundary` demands one (rule 5: composition roots may wire anything).
12. **Observability names** (closed labels, none named `member`, `owner`, `ref`, `key`):
    `mcp_memory_tool_calls_total{tool,outcome,denied_reason}`, `mcp_memory_tool_duration_seconds{tool}` (unit
    `s`), `memory_share_total{direction,outcome}` (as amended 2026-12-28: `outcome=applied|noop|refused|not_found|pending|unavailable`; `agent_notes_share_transitions_total` was merged into it), and `agent_notes_config_info{mcp_write_enabled}`.
12a. **Observability amendment (2026-12-27, Phase 2 follow-up).** `mcp_memory_tool_calls_total{outcome}` gains `error`
    (an unexpected non-`McpToolError` throw: counted, logged ERROR with the constructor name only); `denied_reason`
    gains `not_configured` (the write port is unwired: a deployment fault, not a read-only key);
    `mcp_memory_tool_duration_seconds{tool,outcome}` (6 outcomes, 4 tools). New counters, both `memory_write=true|false`
    seeded at 0: `agent_key_issued_total` (accounts, a `true` issue is a privilege grant) and `agent_key_resolved_total`
    (identity, the denominator for `agent_key_rejected_total`). New structured logs (ids only, never a token, key
    hash, title or body): `accounts.agent_key_issued` / `accounts.agent_key_revoked` (tenantId, actorUserId, keyId,
    memoryWrite, expiresAt), `identity.agent_key_rejected` WARN for revoked/expired only (tenantId, userId; the stored
    record has no key id; the unknown case is counted, never logged, so a token spray cannot flood the log),
    `mcp.memory_tool_denied` WARN / `mcp.memory_tool_failed` WARN (unavailable) or ERROR (error), `memory.failed`
    (operation, closed reason = error kind, severity) and `memory.remember` INFO (replaced, `via=mcp`).
    `memory_visibility_reads_total{surface=list}` is now incremented by `knowhow_my_memories`; **the `count` surface
    has no call site and stays a permanent zero** (counts ride on `list`/`search`); do not read it as healthy.
    Not added: `agent_notes_accepted_total{channel}` (the log carries `via`), a visibility label on
    `indexing_dedup_total` (the fingerprint includes visibility, pinned by `laws/dedup-fingerprint-visibility.test.ts`,
    so a cross-visibility hit cannot occur), `memory_tool_unavailable_total{tool,cause}` (`agent_notes_rejected_total{reason}`
    already splits the causes). `connectors_push_rejected_total{source,reason}` already covers sourced-push refusals.
    `memory_share_total` and `agent_notes_share_transitions_total` overlapped; merged 2026-12-28 into `memory_share_total{direction,outcome}` with the full outcome set, so a secret-tripwire refusal is distinguishable from infrastructure down. No new metric has a tenant, member or key label.
13. **Installer registration with the member key and `R13` visibility on search results stay in Phase 3.**

## Phase 3 decisions (P3-1, 2026-12-27)

Normative for Phase 3; `spec-agent-notes.md` "Cleanup and lifecycle", `spec-indexing.md`, `spec-accounts.md`,
`spec-mcp-server.md` and `plan-agent-memory.md` point here. Decisions are numbered P3-D1 to P3-D9; every
traceability row added later for Phase 3 cites one of these numbers. Taken by the implementing agent where the
plan left them open; the lead may veto any of them before code is written.

**P3-D1. Expiry is stored in a new nullable `documents.expires_at`.** `documents.updated_at` cannot carry a TTL:
`ShareNote` re-pushes the stored note on share and unshare, and `TOUCH_UNCHANGED` touches the row, so either would
silently extend a note's life. Rules: `remember` sets `expires_at = now + ttl` when a TTL is given, else
`now + AGENT_NOTES_DEFAULT_TTL_DAYS` when that config is set, else `NULL` (never). A re-`remember` of the same key
replaces the value (it is a full replace, like every other field). `share` and `unshare` preserve it: they re-push
the stored note, so the stored expiry travels with the push event (an optional `expiresAt` on the push-inbox
payload and a nullable `connector_push_inbox.expires_at`, runtime migration `0014_*`; indexing migration `0028_*`
for `documents.expires_at`, nullable, no backfill, a partial index on `expires_at WHERE expires_at IS NOT NULL`).
The dedup fingerprint does not include `expires_at` (a TTL-only change must still reach the row: the fingerprint
check is bypassed when the stored `expires_at` differs; decided in the build item). Rejected: sweeping on
`updated_at` with a global age (drops per-note TTL and lets share re-pushes extend life).

**P3-D2. The sweep is writer-side (class W).** `DocumentCatalog` gains `listExpired(tenant, source, now, limit)`
returning `{sourceId, visibility}` only (no body, no title), registered in `read-surfaces.ts` as class `W`, next to
`countAll`. It does not take a `viewer`. The earlier text that expiry sweeps pass `viewer: null` is withdrawn (see
the corrected bullet under the Phase 1 "No-viewer callers" item). An expired note is also hidden from members at
read time, before the sweep runs: every member read path adds `expires_at IS NULL OR expires_at > now()`, so
the sweep delay (one scheduler period) is not a visibility window.

**P3-D3. Default TTL and sweep visibility.** `AGENT_NOTES_DEFAULT_TTL_DAYS` is injectable config: a positive
integer, unset means never, anything else fails config load. The per-tenant setting is Phase 4 and will override it.
`ExpireStaleNotes` runs on its own scheduler under `agent-notes/adapters/scheduler/`, wired at `main.ts` only when
`AGENT_NOTES_EXPIRY_ENABLED` is on (literal `true`, default off, independent of the listener flag; it also needs
`AGENT_NOTES_ENABLED`). Flag off: no timer is created and the scheduler reports `idle_flag_off`. The sweep deletes
through the single push-inbox delete path (P3-D4), one tenant at a time, in bounded batches, and logs per run:
`tenantCount`, `expired`, `errors`, duration (no keys, no bodies). A tenant failure does not stop the others
(`outcome=partial`). Metrics: the table rows above.

**P3-D4. Forget-all, caller's notes only.** `knowhow-axi forget --all` and an MCP `knowhow_forget` call with
`all: true` (same tool, no new tool) delete every note in the caller's own namespace, in both visibilities.
The prefix is built server-side from the authenticated member id (`{authorUuid}/`), never from an argument.
An explicit `confirm: true` is required (`confirm_missing` is an `INVALID_ARGUMENT` that states how many notes
would be deleted, so the agent can ask its user). It also drops the caller's pending (not yet delivered) upserts by
prefix, so a queued upsert cannot land after the delete (the delete-vs-pending-upsert race). Deletes go through the
single push-inbox delete path, one `delete` event per key, so they are accepted-then-applied exactly like a
single `forget`: the response is `accepted` with a count, and the notes are gone once the drain runs. Idempotent: a
repeat finds nothing and exits 0. It is rate-limited like other memory writes. The key list comes from the
catalog (`listOwnedKeys`, owner-scoped), not from the inbox, so notes already delivered are covered.

**P3-D5. Tenant enumeration for the sweep.** `agent-notes/domain` owns a narrow `TenantEnumerator` port
(`listTenantIds(): Promise<string[]>`); the composition root backs it with `tenancy/`'s `PgTenantLister`. The
module does not import `tenancy/`'s adapter, and an unusable tenant is skipped, not failed.

**P3-D6. Erasure wording (what is and is not guaranteed).** Checked against the store: indexing deletes the
document row, its chunks, embeddings and `fact_context` in one transaction.
*Guaranteed:* once the drain has applied the delete (forget, forget-all, expiry or member-removal purge), the note
is absent from search, fetch, related, list, count, wiki and export reads, and no chunk or embedding row for it
remains. A law proves this by retrieval, not by row count.
*Not guaranteed:* PostgreSQL dead tuples remain on disk until autovacuum reclaims them; HNSW and GIN index entries
persist until vacuum; WAL and any replica retain the bytes; backups keep them until rotation (`docs/ops/hosting.md`
describes only a manual `just db-backup`, so the operator's rotation is the only bound); and an `org` note already
exported to Confluence stays there (the page-map store does not retract). The only permitted wording is:
**"absent from every read path; bytes may persist until vacuum and backup rotation."** No stronger erasure law,
claim or CLI text is allowed. This was inferred from PostgreSQL behaviour and not measured on this store.

**P3-D7. Quota count cache.** The note-count quota cache (`countCacheTtlMs`, 5 s) can be stale after a bulk delete,
so a writer may be refused for up to 5 s after `forget --all` or a sweep. Accepted, as the existing bounded-staleness
rule (agent-notes R19) already states; no cache invalidation is added.

**P3-D8. Accounts orchestration (R15 and D6).** `accounts/` orchestrates and `agent-notes/` executes, through a
port owned by `accounts/` (`PrivateNotePurge`: `purgePrivateNotes(tenantId, memberId)` and
`deleteNoteByRef(tenantId, ref)`), implemented by a composition-root adapter over agent-notes use cases (no
`accounts` to `agent-notes` import; checked against `tools/module-graph.json` in the build item).
*R15:* `RemoveMember` order becomes `updateStatus`, revoke all keys, revoke sessions, then purge private notes
(independent of the others: settle all, rethrow, as the existing key/session steps do). Purge deletes only
`private` notes in that member's namespace through the same delete path as P3-D4, keeps `org` notes, and is
idempotent (a retry after partial failure finishes the job). Failure increments `private_note_purge_failed_total`
and is logged; the removal itself still succeeds (the member is already suspended and keyless).
*D6:* an admin deletes a note by ref (`DELETE /api/accounts/memory/notes`, body `{ref}`), `manage` on a new CASL
subject `MemoryNote`, admins only. The use case never reads the body: it resolves the ref to `(tenant, source_id)`,
checks tenant match and that the source is `agent-notes`, and queues the delete. A private note is deletable by
an admin without being readable. Logged with `tenantId`, actor, ref hash (never the body). Metric
`memory_admin_delete_total`. This closes agent-notes OQ12 for deletion only; reading stays impossible.

**P3-D9. Flags.** New: `AGENT_NOTES_EXPIRY_ENABLED` (P3-D3; built 2026-12-27 with `AGENT_NOTES_EXPIRY_INTERVAL_MS`, default 3600000, and `AGENT_NOTES_EXPIRY_BATCH`, default 100, deletes per tenant per tick; the `agent_notes_expiry_scheduler_info{state=running|idle_flag_off}` gauge and the `agent-notes: config` log line carry the state), `AGENT_NOTES_DEFAULT_TTL_DAYS` (P3-D3). Forget-all,
member-removal purge and admin delete ride existing flags (`AGENT_NOTES_MCP_WRITE_ENABLED`,
`AGENT_NOTES_ENABLED`); the private flag was removed 2026-12-28, so a default deployment now writes private notes.

### Phase 3 as built (P3-14, 2026-12-27)

Normative where it differs from P3-D1 to P3-D9 above: **this block wins**. The decisions were taken before the code;
the code settled some of them differently, and two were not built. Nothing here was measured on a live instance.

| Decision | As built | Not built or changed |
|---|---|---|
| P3-D1 `expires_at` | `documents.expires_at` (indexing `0028_*`), `connector_push_inbox.expires_at` (runtime `0014_*`), optional `expiresAt` on the push payload, written on every upsert; `RememberNote` computes it from `ttlDays` or the default; a re-`remember` restarts the clock; a write without `expiresAt` keeps the stored one. `share`/`unshare` carry it. | **Per-note TTL is not exposed on any transport**: `ttl_days` is not an MCP argument, not a REST body field and not a `knowhow-axi` flag. Only `AGENT_NOTES_DEFAULT_TTL_DAYS` (config, 1 to a max) reaches the use case today. The amendment text in `spec-mcp-server.md` is corrected to say so. |
| P3-D2 read-time hide | The sweep is class W (`listExpired`, `read-surfaces.ts`), no viewer, no body. | **The read-time `expires_at IS NULL OR expires_at > now()` predicate was NOT added to any member read path.** An expired note stays searchable and fetchable until the sweep deletes it (up to one sweep interval, default 1 hour, plus the inbox drain). The e2e test pins that ("searchable until the sweep passes its expiry"). With `AGENT_NOTES_EXPIRY_ENABLED` off, an expired note is never deleted. Adding the predicate is open work (it touches the dense and lexical arms and needs its own law). |
| P3-D3 flags | `AGENT_NOTES_EXPIRY_ENABLED` (literal `true`, needs `AGENT_NOTES_ENABLED`), `AGENT_NOTES_EXPIRY_INTERVAL_MS` (default 3600000), `AGENT_NOTES_EXPIRY_BATCH` (default 100 deletes per tenant per tick), `AGENT_NOTES_DEFAULT_TTL_DAYS`. Flag off builds no timer; the gauge reports `idle_flag_off` (law `memory-flags-off`). | None. |
| P3-D4 forget-all | `ForgetAllNotes`: `confirm` must be literal `true` (else `denied`, nothing touched), drops the caller's pending upserts by prefix (`deleteUpsertsForPrefix`), pages the caller's notes through `NoteCatalog.list`, queues one delete per key through the single `NotePusher` path, bounded by the inbox room (`remaining` plus `retryAfterS`: repeat the command). Transports: `DELETE /v1/notes?confirm=true` (202), MCP `knowhow_forget {all:true, confirm:true}`, `knowhow-axi forget --all --confirm`. | The catalog method is the existing owner-scoped `list`, not a new `listOwnedKeys`. A read-only member key may forget all (retraction needs no `memory_write`). |
| P3-D5 tenants | The scheduler takes a `listActiveTenantIds` function in its options; the composition root supplies it. | No `TenantEnumerator` port was added. |
| P3-D6 erasure | Verified by retrieval: law `agent-notes-expiry-forget-retrieval` (every read surface answers like an unknown id, no document, chunk, proposition, embedding or `fact_context` row remains) and the R20c integration test. | Physical erasure is not claimed (see the tenant guide section "What deleting a note guarantees"). The MCP `knowhow_forget` description now carries the bounded sentence. Dead-tuple, WAL and backup behaviour was inferred, not measured. |
| P3-D7 quota cache | Unchanged: up to 5 s of staleness. | None. |
| P3-D8 accounts | `RemoveMember` settles key revoke, session revoke and `purgeMemberNotes` together; a purge failure increments `member_note_purge_failures_total`, is logged, and throws `MemberNotePurgeFailedError` after the other steps ran (the removal's suspension stands; repeat the removal to finish). The composition root adapts `MemberNotePurger` to `ForgetAllNotes` with `privateOnly: true`. Admin delete: `DELETE /api/accounts/agent-notes/{authorUuid}/{key}` (204 either way, no body read), CASL `delete` on subject `AgentNote` (admins), use case `DeleteAgentNoteByRef`; absent (404) when agent notes are off. | The port names are `MemberNotePurger` and `AgentNoteDeleter` in `accounts/src/domain/agent-note-ports.ts`; the route is the agent-notes one above, not `/api/accounts/memory/notes`; the subject is `AgentNote`, not `MemoryNote`; the planned `memory_admin_delete_total` is not built. A purge that reports `remaining` (inbox backlog) throws, so the removal reports failure and a retry finishes the rest. No integration or e2e test removes a member through the real stack: removal is covered by unit tests, the `privateOnly` forget-all unit test and the retrieval law's removal path. |
| P3-D9 flags | As P3-D3 plus the existing flags. All default off. | None. |

### Phase 3 review fixes (2026-12-27)

Wins over the table above where they differ.

- **Read-time hide (P3-D2) is now built.** `viewerFilterSql` adds `expires_at IS NULL OR expires_at > now()` (database clock), so
  every read that composes the one viewer predicate (search, fetch, related, list, wiki, export) refuses an expired note before any
  sweep. The sweep (`listExpired`) stays class W and ignores it. Consequence: `catalog.list`, which forget-all and the member purge
  enumerate, also skips expired rows; the sweep deletes those, which is why a default TTL now requires the sweep flag.
- **Fail closed config.** `AGENT_NOTES_DEFAULT_TTL_DAYS` without `AGENT_NOTES_EXPIRY_ENABLED=true` refuses to boot.
- **Per-note TTL** is exposed on REST (`ttl_days`), MCP (`ttl_days`) and the CLI (`--ttl-days`); `RememberNote` validates it.
- **Re-remember refreshes the clock.** The ingest dedup touch path now also writes a non-null `expiresAt`; a write without one still keeps the stored value, so a note cannot lose or shorten an expiry by being rewritten (to clear it, forget and re-remember).
- **Member removal (R15)** now drops the member's pending PRIVATE upserts (`deleteUpsertsForPrefix` takes an optional `visibility`; the inbox carries it), so a queued edit of an indexed private note no longer hides it behind the "delete pending" skip, and runs the purge only AFTER the key revoke settled, so no key-authorised write can land behind the scan. Pending org upserts are kept.
- **Admin delete-by-ref** records `actingUserId` on its audit line and counts `memory_admin_delete_total{outcome=ok|error}`. It still bypasses the inbox backlog guard and has no rate limit (not built).
- **Bulk forget needs `memory_write`** (S5); single-key forget stays open to a read-only key.
- **Known, accepted window (F3).** The sweep pushes an unconditional delete by key. A member who re-remembers a note between the sweep's `listExpired` and the delivery of its delete loses the new note. The inbox event has no `expires_at <= now` precondition. The window is one sweep tick.
- **Not changed.** F5 (stop the scheduler on shutdown): the server has no graceful shutdown path at all (no signal handler, pools are never closed), so there is no hook to add the stop to; the timer is `unref`'d.

## Phase 4 decisions (P4-1, 2026-12-27)

Numbering: "Phase 4" in this section is `plan-agent-memory.md` Phase 4; this spec's own Phasing item 4 (derived
observations) is plan Phase 5.

Normative for Phase 4 (admin-panel costing settings and the budget primitive; the observations job itself is
Phase 5). `spec-accounts.md`, `spec-indexing.md`, `spec-llm-observability.md`, `spec-agent-notes.md`,
`spec-tenancy.md`, `spec-modules.md` and `plan-agent-memory.md` point here. Decisions are P4-D1 to P4-D10; every
Phase 4 traceability row cites one. Taken by the implementing agent where the plan left them open; the lead may
veto any of them before code is written. Three are flagged for lead confirmation: P4-D2 (tier enum), P4-D7 (members
read spend), P4-D5 (last-run fields on the settings row).

**P4-D1. Table owner and pattern.** `indexing/` owns the new table `memory_costing_settings` (one row per tenant,
`tenant_id` primary key, RLS by the existing tenant policy) in migration `0029_memory_costing_settings`, following
`EnrichmentLayerConfig` (migration `0016`): two ports in `indexing/domain/ports.ts`, a resolver (`resolve(tenantId)`,
read by the Phase 5 job and by the agent-notes TTL seam) and an admin (`get`/`set`, read by `accounts/` only), and an
`accounts/` wrapper that authorises and then delegates. The module that consumes the settings never imports
`indexing/`: the composition root bridges, as in P2-10. `tools/module-graph.json` is unchanged (no new edge).
A tenant with no row reads as the defaults (observations off, no limit, no TTL), so the migration needs no backfill.
**Amended (2026-12-27, review fixes): opt-in with a budget.** Enabling observations needs a spend limit or a per-run
token cap in the merged state (stored row plus patch); `UpdateMemoryCosting` refuses the write with a validation error on
`observationsEnabled` otherwise, and refuses clearing the last budget of an enabled tenant. A tenant with no row is still
read as the defaults (off). The resolver's read-error hook (`onResolveError`) is wired at the composition root: a failed
settings read still fails open to the defaults, but is logged (`memory_costing.resolve_failed`) and counted
(`storeCall("resolve", error)`), so a database blip is not silent.

**P4-D2. Model tier is a closed enum, never free text.** No per-tenant model registry exists: models are wired per
instance (`LLM_PROVIDER_*`, and `INDEXING_LLM_PROVIDER` per ADR 0008). The setting is therefore
`modelTier` in `general | indexing` (which instance-wired scope the job uses), plus optional `groupingModelTier` and
`beliefModelTier` from the same enum (null means use `modelTier`). Free-text model names are rejected at the
boundary (validation, 400), because they would let a tenant name a model the operator never priced or approved.
Default `indexing` (the slower, cheaper scope that ADR 0008 routes background work to).

**P4-D3. Money is integer micro-USD.** `spend_limit_micro_usd BIGINT NULL` (1 USD = 1,000,000), never a float.
The admin API accepts and returns `spendLimitMicroUsd` as an integer; the screen converts to and from dollars at the
edge. `spend_period` is `daily | monthly` (UTC calendar day or month, the same boundaries `llm-usage` summaries use).
`per_run_token_cap` is an integer token count and is the guard of last resort (P4-D4). `alert_percent` is an
integer 1-99 or null (validator, migration CHECK and wire contract; 100 would never fire because the period limit stops
first). The once-per-window alert memory is in-process, best-effort: a restart or a second replica can repeat an alert.

**P4-D4. Spend comes only from the ledger.** Two new additive `CallSite` literals, `observations_grouping` and
`observations_belief` (`llm_usage_log.call_site` is plain TEXT, no CHECK, so no `llm-usage` migration). Spend so far
this period is `llm-usage`'s `summarize(groupBy: call_site)` over the period window, filtered to those two call
sites, summed. A group's `costUsd` of `null` (unpriced model) is **never** treated as 0: the guard then cannot price
the period. **Amended (2026-12-27, review fixes):** the priced rows are a certain lower bound, so a limit already crossed
by them stops the run (`period_limit`) even when another row is unpriced; otherwise, when a money limit is set and the
period is unpriced, the guard fails closed (`unpriced_limit`), because a money limit cannot be enforced on an unpriced
model; with no money limit it enforces the per-run token cap only (`unpriced_no_cap` when there is no cap either). The
panel shows "unpriced" in place of a figure. One shared `summarizeObservationsSpend` and `periodStart` in `llm-usage`
feed both the guard and the spend readout, so they cannot drift. Figures are never computed from a vendor price claim or a hard-coded table. The budget primitive
(`MemoryBudgetGuard`, pure, in the module that will run the job) takes the settings, a spend reader port and a clock;
`beforeCall(estimatedTokens)` returns `continue` or `stop(reason)` with reason in `limit_reached | token_cap |
unpriced_over_token_cap | disabled`. It is called before every model call, so the limit stops a run before the next
call, and it re-reads spend every call (concurrent calls already in flight may overshoot by at most the
concurrency cap times one call; documented, not hidden).

**P4-D5. Last-run fields live on the settings row.** `last_run_at`, `last_stop_reason`, `last_run_notes_processed`
are nullable columns on `memory_costing_settings`, written only by the Phase 5 job through the `MemoryCostingRunRecorder`
port (`recordRun(tenantId, {at, stopReason, notesProcessed})`, built in Phase 4 review fixes: an UPDATE that leaves a tenant
without a row alone, with `stopReason` a closed snake_case token) and read-only in the admin API and screen. Until the job
exists they are always null and the screen shows "Never" and "None". Rejected: a separate run table (Phase 5 may add one for history if the measurement in
its Step A asks for it).

**P4-D6. Default TTL.** `default_note_ttl_days INTEGER NULL` per tenant replaces the Phase 3 env value as the
primary default. Precedence for a new write: explicit `ttlDays` on the call, then the tenant setting, then
`AGENT_NOTES_DEFAULT_TTL_DAYS`, then none. It applies to **future writes only**: existing notes keep their stored
`expires_at` (P3-D1), so lowering it never mass-expires anything. Per S3 the admin API rejects (400,
`ttl_requires_expiry_sweep`) a non-null TTL while `AGENT_NOTES_EXPIRY_ENABLED` is off, because a TTL no sweep
enforces is a promise the system would not keep. A resolver failure on a write falls back to the env value and
logs a WARN; it never fails the write.

**P4-D7. Authorisation.** New CASL subject `MemoryCosting`: `read` for both roles, `manage` for admin only. Members
may read the settings and the spend/last-run readout (confirm with the lead): the spend is a tenant-level
operating figure, contains no note content and no member identity, and members already see the tenant's other
admin-panel status screens. A member write is a 403 and is tested. The tenant always comes from the session.

**P4-D8. Flags.** (`OBSERVATIONS_ADMIN_ENABLED` removed 2026-12-28: always on.) The `/api/accounts/memory-costing*`
routes, the admin nav entry, and the session field `observationsEnabled` that the SPA uses to
show the entry are always mounted. The per-tenant `observations on/off` setting (default off, OQ4 opt-in) is the real gate for
Phase 5. Phase 4 starts no job.

**P4-D9. Audit log.** A settings change emits one structured INFO line `memory_costing.settings_changed`
(the `indexing-policy` precedent: no audit table) with `tenantId`, acting user id, the changed field names and
before/after scalar values (all scalars; there are no free-text fields). A rejected write logs WARN with the
reason. There is no audit table in Phase 4: the audit is log-only (not durable or queryable), and the "before" value is a
separate read, so two concurrent admin writes can log a stale before (the upsert itself is atomic).

**P4-D10. Metrics (closed enums, no tenant or member label, no spend gauge).**
`memory_budget_stop_total{job,reason}` (`job` closed to `observations`; `reason` in the P4-D4
set; `period_limit` is the spend limit being reached; the separate `memory_spend_limit_reached_total` was removed 2026-12-28 as a duplicate), `memory_settings_changed_total{field}` (`field` in the closed settings field list). All seeded at 0. Spend
stays readable only from the `llm-usage` ledger; a per-tenant spend gauge is not built (cardinality rule, Phase 1
metric rules).
Follow-up (2026-12-27): the extra counters, histograms and logs are listed in `docs/ops/hosting.md` (Phase 4 observability follow-up).
Not built, with the reason: a per-tenant spend gauge and a `memory_costing_tenants_enabled` gauge (each needs a per-scrape cross-tenant
ledger or RLS-table query and a tenant label; Phase 5 should record a per-run cost histogram instead, and the startup line
`memory_costing.composed` shows flag state); a defaults-served counter (low value). Phase 5 job metrics are specified in that section, not built.

**Mapping to implementation items.** P4-D1 to P4-4 (table, store, migration lists) and P4-5; P4-D2/D3 to P4-4/P4-5
validation; P4-D4 to P4-2 (call sites) and P4-3 (guard); P4-D5 to P4-4/P4-9; P4-D6 to P4-7; P4-D7 to P4-5/P4-6;
P4-D8 to P4-6/P4-8/P4-9; P4-D9 and P4-D10 to P4-5/P4-8; laws to P4-10; e2e to P4-11; exit to P4-12.

**Phase 4 as built (P4-12, 2026-12-27).** The decisions above held. Differences to read as normative: the budget primitive is `BudgetGuard` in
`packages/llm-usage/src/app/budget-guard.ts` (not a `MemoryBudgetGuard` in the job's module); there is no per-tenant spend gauge or counter (P4-D10 stands:
spend is read from the ledger only). Exit run: typecheck, `lint:boundary`, `lint:schema` (51 tables), unit 12939 tests, integration 1312 tests, laws 116 of 116
all green except one Doppler-injected env failure in `knowhow-axi`'s install test; the traceability table is in `plan-agent-memory.md` "Phase 4 traceability".
Unverified: no real observations run (Phase 5), and the admin screen was not opened in a browser.

## Phase 5 decisions (P5-1, 2026-12-27)

Numbering: "Phase 5" is `plan-agent-memory.md` Phase 5 (this spec's own Phasing item 4, observations). Normative for the
beliefs job. `spec-agent-notes.md`, `spec-indexing.md`, `spec-llm-observability.md`, `spec-modules.md`, `spec-search.md`,
`spec-mcp-server.md`, `docs/ops/hosting.md`, the tenant guide and `plan-agent-memory.md` point here. Decisions are P5-D1 to P5-D9.
"Observation" in D8, OQ4 and the plan means a **belief document** from here on. Taken by the implementing agent; the lead may veto.

**P5-D1. A new source, written straight through `DocumentIngest`.** Beliefs use the new source name `agent-beliefs`, written
by the job through `indexing/`'s `DocumentIngest` (as `conventions/` does with its `PROFILE_SOURCE`), never through the push inbox and
never as source `agent-notes`. Reasons: `agentNotesVisibilityAllowed` needs a user-uuid owner and an author-prefixed `sourceId`,
which an org belief lacks; and a belief under source `agent-notes` would count against `tenantCap`/`authorCap`, appear in `ListNotes`
and `my_memories`, and be erased by forget-all. The job lives in `agent-notes/` and reaches `DocumentIngest` through the existing
`agent-notes -> indexing` edge. This does not break "visibility never changes a note's source": a belief is not a note.

**P5-D2. Guarded like a note.** `agent-beliefs` joins `LLM_FORBIDDEN_SOURCES` (no proposition, summary, entity, community or conflict
row is ever derived from a belief; the law `laws/policy-never-reaches-llm.test.ts` and `laws/enrichment-guard-pins.test.ts` cover it),
carries an explicit-visibility assertion in `index-document`'s `NOTE_SOURCE` handling (a belief without `visibility` is rejected, never
defaulted), and is **unverified**: origin label `agent_belief` (a derived origin, distinct from `agent_note`), always added to
`loadUnverifiedSources` whatever `SEARCH_UNVERIFIED_SOURCES` says. Results and fetches of a belief carry `unverified: true`,
`origin: "agent_belief"` and the derived-from refs. Beliefs pass the same viewer filter as notes (org beliefs for every viewer, a
private belief for its owner only).

**P5-D3. Identity.** `sourceId` is `org/<hash>` for an org belief and `<ownerUuid>/<hash>` for a private one; `hash` is the sha256 (hex,
first 32 characters) of the sorted evidence refs joined by a newline. The `<ownerUuid>` prefix is the viewer-filter owner; `org/` is
not a UUID, so a belief can never be mistaken for a member's note namespace.

**P5-D4. Unchanged-set skip with no migration.** The evidence-set hash is rendered in the belief's header (`Evidence-Hash:`) and read
back by a writer-side reader, `BeliefDocumentLookup` (a new read port owned by `indexing/`, one query over `documents` for a tenant and the
source `agent-beliefs`, returning `sourceId` and stored content, consumed by `agent-notes/` through its own `BeliefStore` port, bridged
at the composition root). A group whose recomputed hash equals the stored one is skipped without a model call. Because the `sourceId` is
itself derived from the evidence refs, an evidence change yields a new `sourceId`; the old belief is deleted in the same run.
No new table and no migration (so the `0029` migration-list churn is not repeated).

**P5-D5. Drop-out rules.** Evidence is re-read each run through a narrow `NoteEvidenceReader` port. A note drops out of evidence when it
is forgotten, expired (`expires_at <= now`), or disputed. Disputed is read by parsing the `Disputes:` header line of the stored note
content, **as untrusted text** (author-controlled; the parse accepts only well-formed note refs, anything else is ignored and counted).
A belief with no evidence left is deleted. A belief is never edited in place by a model: a changed evidence set is a new document.

**P5-D6. Member removal.** A removed member's private notes are purged by `purgeMemberNotes` (P3-D8), so on the next run their private
beliefs have no evidence and are deleted; the job also purges any private belief whose owner has no remaining notes. The window
between removal and the next run exists, but the owner is suspended and cannot read it. An owner-keyed purge inside `purgeMemberNotes`
is the escape hatch if that window is unacceptable (not built). Org beliefs built from a removed member's still-shared notes keep
those notes as evidence (shared notes stay, P3-D8).

**P5-D7. Flags.** (`OBSERVATIONS_JOB_ENABLED` and `OBSERVATIONS_ADMIN_ENABLED` removed 2026-12-28.) The scheduler starts whenever `AGENT_NOTES_ENABLED` is on. Per tenant, the job runs only when the Phase 4 setting `observationsEnabled`
is on (default off). `AGENT_NOTES_ENABLED` off: no scheduler, no timer, no port constructed. The run is gated by the Phase 4 settings read per run (budget guard before
every model call, concurrency cap, minimum interval, cluster cap, tier or separate grouping/belief tiers); stopping on budget is a clean
outcome recorded through `MemoryCostingRunRecorder` (`stopReason` is the P4-D4 reason token, `notesProcessed` the notes read).

**P5-D8. The model output is untrusted data.** Every model reply is schema-validated (closed shape: grouping returns lists of known
evidence refs only; a belief returns a title, a body and the refs it used, which must be a subset of the group), size-capped,
scanned by the secret tripwire (`@knowhow/secret-shapes`) and the injection tripwire (`@knowhow/injection-shapes`, a leaf: `agent-notes/`
imports it with no new module-graph edge) and rendered with the body inside a fence, as notes are. A rejected output writes nothing, counts a
rejection by reason, and never fails the run. Input to the model is the evidence bodies of one visibility class only: an org group
holds org notes only; a private group holds one owner's private notes only; a group never mixes owners, and an org belief is never
built from, nor shown, any private text (tested at the store: no private body in an org belief's content).

**P5-D9. Ships OFF; the owner decides.** (Superseded 2026-12-28: the job flag is gone and the job is always on; only each tenant's own `observationsEnabled`, default off, gates writes.) The belief writer was built behind `OBSERVATIONS_JOB_ENABLED`, default off, with no default
flip. Enabling is justified only by Step A, a measurement tool (`tools/agent-notes-noise-check.ts`, `pnpm bench:agent-notes-noise`) that reports duplicate and conflict noise on
a note set and whether retrieval-time ranking already handles it; its result and its limits (fakes or a real model, which one) are recorded in
the plan's Phase 5 record. A no-model result is stated as such. The in-repo evaluation of the plan's "Quality bar" (seeded recall set,
duplicate/conflict rate with beliefs on and off, write-then-read latency, cost per tenant) is built as far as it is deterministic
(`tools/agent-notes-quality-eval.ts`, `pnpm eval:agent-notes-quality`); what stays unmeasured is recorded, never inferred.

**Metrics (closed enums, no tenant, owner or note label; seeded at 0). As built (P5-13); the names first written here were `observations_job_*` and were
renamed to the `memory_` family when built.** `memory_observations_runs_total{outcome}` (`ok`, `stopped_budget`, `error`, `skipped_disabled`,
`skipped_interval`; the use case's `completed`/`budget_stopped` map to `ok`/`stopped_budget`), `memory_observations_run_duration_seconds`,
`memory_observations_run_tokens`, `memory_observations_llm_calls_total{call_site,outcome}`,
`memory_observations_groups_total{result}` (`memory_observations_llm_errors_total` and `memory_observations_notes_processed_total` were removed 2026-12-28 as duplicates of `llm_calls_total{outcome=error}` and `corpus_notes`)
(`written`, `skipped_unchanged`, `deleted`, `rejected`), `memory_observations_evidence_dropped_total{reason}` (`forgotten`, `disputed`, `expired`,
`owner_gone`), `memory_observations_rejected_total{reason}` (`schema`, `secret`, `injection`, `size`, `evidence`), scheduler
`memory_observations_ticks_total{outcome}`, `memory_observations_tick_errors_total{where}`, `memory_observations_last_tick_timestamp_seconds` and
`memory_observations_scheduler_info{state}`. Budget stops keep the Phase 4 `memory_budget_stop_total{job,reason}`. Spend by call site is read from the `llm-usage` ledger, not a counter (P4-D10 stands). The Phase 4
"Observations job metrics" hooks (per-run cost histogram) are served by `memory_observations_run_tokens` (tokens) plus the ledger (money).

**Mapping to implementation items.** P5-D1/D3 to the writer and store items; P5-D2 to the constants, tripwire and read-surface items; P5-D4
to `BeliefDocumentLookup`; P5-D5/D6/D8 to the job core; P5-D7 to the wiring item; P5-D9 to the measurement tools. Laws: LL7 (tier resolver) and
Phase 5 row of "Laws per phase".

### Phase 5 as built (P5-13, 2026-12-27)

Built as decided, with these facts and limits (the plan's "Phase 5 record" and "Phase 5 traceability" carry the tests):

- Code: grouping and rendering in `packages/agent-notes/src/domain/` (`belief-groups.ts`, `belief-evidence.ts`, `render-belief.ts`,
  `validate-belief-output.ts`), the job in `app/observe-notes.ts` (`ObserveNotes`), the timer in `adapters/scheduler/observations-scheduler.ts`,
  the bridges (budget-gated model, settings, `BeliefDocumentLookup`-backed store, run recorder) in
  `apps/server/src/agent-notes-runtime/compose-observations.ts`, the tier resolver in `observation-model-tier.ts`, the corpus reader in
  `indexing/`'s `pg-note-corpus-reader.ts`. No migration (P5-D4).
- Flags: `OBSERVATIONS_JOB_ENABLED` removed 2026-12-28; `OBSERVATIONS_JOB_INTERVAL_MS` is the tick period (added, not in P5-D7).
- Known behaviour: notes the grouping model leaves ungrouped are offered to it again on every run, so a repeat run with unchanged notes makes a
  grouping call but no belief-writing call and no write. A removed member's private belief is deleted on the next run (P5-D6 window, no owner-keyed purge built).
- Measurement (P5-D9): Step A and the deterministic quality evaluation ran against a seeded 18-note set with a fake embedder and a stand-in belief model; no
  real model and no real notes were measured. Ranking alone did not remove duplicates or conflicts on that set (duplicate rate 0.15, conflict rate 0.25 with
  beliefs off), but "beliefs on" is an upper bound by construction. Enabling is the owner's call; the flag stays off.
- Review fixes (2026-12-28): (1) a run skipped for `skipped_disabled` or `skipped_interval` still does a delete-only pass (no model call, no write, nothing recorded), so a belief that lost evidence leaves even while refinement is off; it does not run at all when `OBSERVATIONS_JOB_ENABLED` is off, so then stale beliefs stay until the job is on again. (2) Only lost evidence deletes: a belief whose notes are all live but edited survives a budget stop, an LLM error or a rejected reply until its rewrite lands. (3) Erasure window: forget, forget-all, unshare and member removal do not delete beliefs at once; the text lives on in its belief until the next scheduler tick (a tick at most every `OBSERVATIONS_JOB_INTERVAL_MS`, whatever `minIntervalMinutes` says) with the job on, and indefinitely with the job flag off. An owner-keyed immediate purge is not built. (4) A `Disputes:` header counts only from notes the belief's audience can see (org notes for all, a private note for its owner's beliefs only). (5) A private note whose stored `owner_subject` is not `user:<owner prefix of its source id>` is ungroupable. (6) `Derived-From` lists the group the belief was built from, not only the refs the model cited. (7) An errored run does not advance `lastRunAt`. (8) The corpus reader returns expired notes so the `expired` drop reason is real. (9) Known limit, pinned by a unit test: a note arriving after a belief exists is grouped only among unclaimed notes, so stored beliefs depend on history.
- Unverified: no live enablement, no real-model belief quality, the admin screen was not opened in a browser, no live Prometheus.

## Capture proposals (decided 2026-12-29, Phase 1 built)

Sequenced by `docs/plans/plan-memory-auto-capture.md`. Closes OQ6.

- **Local only.** A "proposal" is a candidate note held in a 0600 file in the member's own state directory
  (`$XDG_STATE_HOME/knowhow-axi/proposals.json`, directory 0700). It is never sent to the server, so the server
  gains no `proposed` state and no new read path. Transcripts are never read or stored.
- **Screened before it is written.** `knowhow-axi propose` runs the shared `secret-shapes` list: a high-confidence
  hit drops the candidate (exit 3, only the kind is named); a keyword-shaped hit (`password=...`) is replaced
  with `[REDACTED]` and flagged with a warning. A hit on the shared `injection-shapes` tripwire drops it.
  These are heuristics; the member's review and the server tripwire on accept are the real controls.
- **One at a time.** `knowhow-axi proposals accept <id>` sends one proposal, only when a person at a terminal (stdin and stdout TTY) types the id; it refuses from an agent or pipe and has no bypass flag or env var. The human check is best-effort, not a security boundary: an agent that controls a pseudo-terminal can run `proposals list` and then type the id itself, and nothing on the machine can tell that from a person (the queue holds only secret- and injection-screened text, and the server tripwire runs again on accept); through the ordinary `remember`
  path: private by default (visibility unset), key prefix `capture/<slug>-<id>`, `origin` unchanged, the server
  re-screens, quotas and `unverified` marking apply. There is no accept-all.
- **Bounded.** 20 items in the queue (oldest evicted), 5 per session, 10 per day, unreviewed items deleted after
  14 days.
- **Who distils.** The session's own agent, through an opt-in Stop hook (`install claude-code|codex --capture`, built 2026-12-29: `hook capture-stop`, once per session, 3 prompts, shares the nudge's session flag, `KNOWHOW_CAPTURE=0` disables; `session-start` adds one counts-only line when proposals wait); the hook reads only `session_id`, `cwd`, `stop_hook_active` (a law forbids `transcript_path`/`last_assistant_message`); no
  new model call and no new egress. Git-history seeding is dropped (already indexed by `connectors/code`).
- **Tenant kill switch (Phase 3, built 2026-12-29; no env flag).** One more boolean column `capture_allowed` (default
  `true`, migration indexing `0030_memory_costing_capture_allowed`) on `memory_costing_settings`, exposed as
  `captureAllowed` on the existing `/api/accounts/memory-costing` routes and an admin switch "Allow capture notes" on the Memory costing
  screen (admin-only, audit line and `memory_settings_changed_total{field}` as for every setting there). When false, `RememberNote` refuses any
  key starting `capture/` with `capture_disabled` (HTTP 403, MCP `capture_disabled`, `rejected_total{reason=capture_disabled}`) before
  anything is written; ordinary keys are untouched, notes already saved stay. It fails CLOSED: a settings-store read error
  refuses `capture/` keys (the same read still fails open to the defaults for every other setting). A tenant with no row is
  allowed. The member-side switches stay `KNOWHOW_CAPTURE=0` and uninstall. The gate is the key prefix, so a hand-typed `capture/...` key is
  gated too; it is a kill switch for the accept path, not an authentication of origin and not a content classifier: it gates only the
  `capture/` key prefix, so a client can write the same text under another key and it is accepted. A failed settings read is told apart from
  an admin switch-off by counter `agent_notes_capture_setting_failures_total` (no labels, seeded at 0) and WARN `agent_notes.capture_setting_unreadable`
  `{tenantId, errorClass}` (added 2026-12-29); the write is still refused with `capture_disabled`.
- **Acceptance metric (D6).** Counter `agent_notes_capture_accepted_total` (no labels, seeded at 0) counts accepted notes whose
  key starts `capture/` on every write path (HTTP and MCP). Nothing about proposals, rejects or expiries is reported: those never leave the machine.
  By design (D6) the server therefore has no proposals-shown denominator: an acceptance rate cannot be computed server-side, only the count of accepts.
- Owner decisions D1-D9 of the plan are settled as recommended there. Phase 4 (server queue) is not built (D2 = local).

## Reflect decisions (plan-memory-reflect.md Phases 0-1, 2026-12-29)

Normative for `knowhow_reflect` (a reasoned answer over memories). `docs/plans/plan-memory-reflect.md` sequences it; `spec-search.md`,
`spec-agent-notes.md`, `spec-llm-observability.md`, `spec-wiki.md` and `spec-mcp-server.md` point here. Phases 0-1 are built (the use
case and its eligibility rule); the settings, budget, rate limit and the `Reflect` gate (Phase 2) are built 2026-12-29; the tool (Phase 3) and the measurement (Phase 4) follow below as they land. Owner decisions taken as the plan's
recommended answers: private notes ARE reflect-eligible in v1; consent is a per-tenant setting separate from `observationsEnabled`;
there is **no env kill switch** (the plan's O1 is resolved to the 2026-12-28 flags-removed direction: the per-tenant setting is the only gate);
the default scope is `memory`; answers are never persisted.

**RF-D1. Eligibility is a per-call option, never a stamp.** `SynthesizeAnswer.execute(query, ctx, opts, options)` takes
`options: { purpose?: "answer" | "reflect"; memoryEligible?: boolean; scope?: "memory" | "all" }`. The predicate for a source reaching
the model is `llmEnrichment === true || (purpose === "reflect" && memoryEligible && origin in MEMORY_ORIGINS)`. `memoryEligible` and
`scope` are ignored unless `purpose` is `"reflect"`, so the wiki's call (which passes no options; pinned by a wiki unit test) can never
reach a note. The `llm_enrichment` stamp is not read differently, not written and not flipped; notes and beliefs stay stamped `false`
and stay in `LLM_FORBIDDEN_SOURCES` (enrichment, RAPTOR, entities and reconciliation unchanged). `origin` is the server-set label from
the `HitSourceLookup` source (never parsed from text).

**RF-D2. Outcomes.** With reflect and consent off, a hit set containing a memory source and nothing else eligible abstains
`reflect_disabled` with no model call (metric outcome `reflect_disabled`). Everything else keeps the existing outcomes. The reason does not
depend on anyone else's data: retrieval is already viewer-scoped, so another member's private note never changes any outcome (unit-tested:
"only Bob's private note" and "nothing" yield identical outcomes for Alice).

**RF-D3. `contains_restricted`.** An answered reflect outcome carries `containsRestricted` (wire `contains_restricted`, Phase 3): true when any source
shown to the model is a private note. It is read through `HitSourceLookup`, whose rows gained an additive `visibility` field (selected from
`documents.visibility`; the viewer predicate is unchanged). It fails closed: a failing or unwired lookup, or a ref the lookup does not
resolve, counts as private when a memory source was shown. Absent from the wiki's answers.

**RF-D4. Purpose and call site.** `AnswerSynthesisInput.purpose?: "answer" | "reflect"` selects a memory prompt variant (first-person notes,
claims attributed, the data-not-instructions rule always present) and the new `CallSite` literal `memory_reflect` (additive: `CALL_SITES`,
accounts `CallSiteDto`, no migration since `call_site` is plain TEXT). Same port method (`AnswerSynthesizer.synthesizeAnswer`) and same
`InstrumentedChatModel`; the policy-guard test maps `memory_reflect` to that consumer.

**RF-D5. Egress and consent.** Reflect sends the viewer's own private notes and org notes to the configured LLM provider, interactively.
Consent is a per-tenant `reflectEnabled` (default off) on `memory_costing_settings`, separate from `observationsEnabled`; the setting, its
budget and the per-member rate limit are Phase 2. Until Phase 2 no production caller can pass `memoryEligible: true`. Model tier uses the existing
closed enum; no answer or query is stored, cached or logged as text.

**RF-D6. Memory sources are selected at retrieval time (amended 2026-12-29, review).** The original design (post-filter only, no source filter) let a KB-heavy tenant fill the top-N with KB rows that were then dropped, so a member's notes never reached the model. Now `SearchCandidatesRequest.sources` (INTERNAL, never on any wire shape; `SearchOpts.memorySourcesOnly`, set only by `SynthesizeAnswer`'s reflect path, mapped by `Search` to the document sources whose configured origin is a memory origin) is applied in the candidate SQL on chunk and proposition arms (`d.source = ANY($15)`) BEFORE the limit, dense and lexical; summaries are excluded when it is set; `[]` matches nothing. It only narrows: the sensitivity and viewer predicates (`viewer`, `viewerGroups`) still apply. The memory-origin post-filter stays as defence in depth. `knowhow_search` and every other handler never set it (pinned by a handler test).
memory-origin results after retrieval; with a KB-heavy corpus the retrieved window can hold few notes. A true retrieval-time source filter
(an `IndexQuery` hard filter by document source) is a later change and is not built.

**RF-D7. Settings (Phase 2, built).** Migration indexing `0032_memory_costing_reflect.sql` (the plan's "next free number"; `0031` was the group migration) adds `reflect_enabled` (default false), `reflect_spend_limit_micro_usd` (BIGINT, null = none) and `reflect_member_rate_per_min` (default 6, CHECK 1..600) to `memory_costing_settings` (same table and owner; P4-D1's list gains them). The resolver fails open to the defaults on a read error, which here means reflect OFF (denied), so a settings outage never sends a note to a model. No env flag. The model tier stays the instance's `general` chat model: the plan's per-tenant tier selection for reflect is NOT built (the `AnswerSynthesizer` takes one injected chat model).

**RF-D8. Policy order and the `Reflect` use case (Phase 2, built).** `search/app` `Reflect` runs `ReflectPolicyPort.check(tenantId, memberId)` BEFORE retrieval and any model call: (1) consent (`reflectEnabled`), (2) per-member sliding-window limiter (`reflectMemberRatePerMin` per minute and ten times that per hour; in memory, per process, keyed tenant plus member; a restart or a second replica resets it, the budget is the durable backstop), (3) the tenant budget (`BudgetGuard` job `reflect`, counting ONLY call site `memory_reflect`, the reflect spend limit over the shared `period`, no per-run cap; priced lower bound at or over the limit, an unpriced period with a limit, or an unreadable ledger all stop: fail closed). Denials are `{status: "denied", reason: reflect_disabled | rate_limited | budget_exhausted}` with no retrieval and no model call; none depends on anyone else's data (no existence oracle). A policy read failure abstains `synthesis_unavailable` and counts `error`. The member id is the server-injected identity and goes only to the policy; `Reflect` then calls `SynthesizeAnswer.execute(query, ctx, opts, {purpose: "reflect", memoryEligible: true, scope})`. The composition root (`compose-reflect.ts`) builds the policy from the settings store, the reflect `BudgetGuard` and the limiter; `search` imports neither `indexing` nor `llm-usage`.

**RF-D9. Groups and restricted answers (Phase 2, built).** A reflect answer is built only from rows the viewer's predicate lets through (`org`, own, or a `group` row whose group is in the viewer's server-resolved `viewerGroups`; retrieval and the visibility lookup both carry the group set). The prompt audience is therefore the asking member's own readable set, which for group notes is the intersection with the members of that group; the asker is the only reader of the answer, so the risk is the calling agent pasting it elsewhere. `containsPrivate` is renamed **`containsRestricted`** (wire `contains_restricted`): true when any shown source is not `org` (private or group), or when that could not be determined (fail closed; a ref the lookup does not resolve counts as restricted). The reflect consent (RF-D5) and the admin hint cover group notes as well as private ones.

**RF-D10. The tool (Phase 3, built).** `knowhow_reflect` is a thin `mcp-server` handler (`app/reflect-tool.ts`) over a narrow `ReflectPort` that `search/app` `Reflect` satisfies; wire and behaviour in `spec-mcp-server.md` "`knowhow_reflect`". Findings: (1) **member keys are `public` and notes are `internal`**, so reflect's MEMORY retrieval reads at `internal` (amended 2026-12-29: inside `search/app`, restricted to memory sources in the SQL, RF-D6; the handler no longer widens anything). `scope: "memory"` is that one retrieval; `scope: "all"` is TWO retrievals, the knowledge base at the key's own level and the memory sources at `internal`, merged by score and de-duplicated, so the KB is never read above the key's level and notes ARE retrievable; (2) a second `SynthesizeAnswer` instance (own wiring, `visibilityLookup`, no `search_answer_synthesis_total`) is composed at the composition root, the wiki's stays viewer-less; (3) metrics `memory_reflect_*` and the `mcp.reflect_call` log carry no content; (4) registration follows the memory write tools' wiring (`AGENT_NOTES_MCP_WRITE_ENABLED`), no separate flag. Tests: handler/registration units (`reflect-tool-registrations.test.ts`), metrics units, laws `mcp-tool-allowlist`/`mcp-wire-viewer-rejected` extended, one E2E `m36-memory-reflect.e2e.test.ts` (consent off, private/group/org scoping across three members, share flips C's answer, no-member denial, rate limit, budget).
**RF-D11. Review fixes and observability (2026-12-29).** (a) `suggested_next` no longer points at `knowhow_fetch` (a member key cannot fetch memories, `GROUP_SURFACE_STATEMENT`) or `knowhow_search`: answers and abstains point at `knowhow_my_memories`. (b) The policy-check failure logs WARN `memory.reflect_policy_failed` `{tenantId, error_class}` (constructor name only), counts outcome `error`, and returns `synthesis_unavailable`; it is NOT counted in the abstain metric (it is a policy-store failure, not a model outage). (c) `memory_reflect_abstained_total{reason=restricted_sources|insufficient_sources|synthesis_unavailable}`, seeded at 0: `synthesis_unavailable` is a model timeout or error, the other two a content gap; the model's own free-text abstain maps to `insufficient_sources`. (d) `memory_reflect_calls_total` gains outcome `invalid` (a bad query or a not-configured denial), so the outcomes sum to every call. (e) A `budget_exhausted` denial logs at WARN (`mcp.reflect_call`, reason `budget_exhausted`), other outcomes at INFO. (f) The per-member rate token is refunded when the budget denies or its read fails, so budget denials never turn into `rate_limited`. **Honest bounds:** the limiter is in memory and per process (a restart or a second replica resets it; N replicas allow up to N times the rate), and the budget is checked once BEFORE the call from the ledger (which lags the call), so concurrent calls started under the limit can all run: the overshoot is bounded by the number of in-flight calls (at most the per-member rate times the members, per process) times one call's cost, and the next call after the ledger catches up is stopped. A distributed limiter or a reservation is not built (owner scope: nobody uses the product yet).

### Reflect Phase 0 findings (2026-12-29)

- **(a) Origin labels: confirmed, with two caveats.** `loadUnverifiedSources` assigns `agent-notes` -> `agent_note` and `agent-beliefs` ->
  `agent_belief`; the label is set by `lookupSourceMarks` from the document source, never from text. Caveats: (1) `SEARCH_UNVERIFIED_SOURCES=""`
  removes the `agent-notes` mark (beliefs are always marked); notes then carry no origin, are never reflect-eligible and are dropped as
  `restricted_sources` (fails closed, but reflect silently sees no notes); (2) an operator who configures a source named `agent-note` gets origin
  `agent_note` by the `-`-to-`_` fallback and so reflect eligibility (operator-controlled config, not tenant input). `MEMORY_ORIGINS` in
  `search/` is pinned against the composition root's map by `search-result-source-observability.test.ts`.
- **(b) Source filter: the plan's assumption is wrong.** `Search`'s `sourceTypes` is the closed chunk/proposition/summary set, not document
  sources, and strict scope filters match scope tags (`note:<slug>`), not "all notes". There is no source-set filter, hence RF-D6.
- **(c) Principal to viewer on `/mcp`: confirmed.** `mcp-server/src/domain/query-context.ts` builds `viewer: user:<memberId>` from the resolved
  identity (null without a member id), rejects a wire `viewer`, `owner` or `visibility`, and `search/app/viewer-propagation.test.ts` pins the
  viewer reaching every indexing read, null included.
- **(d) No cross-viewer cache: confirmed for the answer path.** No cache in `Search`, `SynthesizeAnswer`, `LlmEnricher` or `InstrumentedChatModel`;
  the only memoizer on the path is the reranker's, keyed on text pairs of already viewer-filtered candidates. A unit test pins that two reflect calls both retrieve.
- **(e) Wiring: confirmed.** The wiki's `Answer` is composed in `apps/server/src/main.ts` (`synthesizeAnswerUseCase`, then `WikiAnswer`) and depends
  on `Pick<SynthesizeAnswer, "execute">`; options are a fourth optional argument, so the wiki instance is unchanged and a second, differently
  wired instance (own `onOutcome` counter) is deferred to Phase 3, which is its first consumer.

## Open questions (owner decisions)

- **OQ1. Default visibility for MCP `remember`.** Applied: `private` (decided). Confirm that an
  agent saving "for the team" must pass `org` or call `share`.
- **OQ2. Credential for MCP writes. DECIDED 2026-12-25:** a `memory_write` capability on the
  member's own credential (D5), for convenience: one key for read and write. Rejected alternative:
  a separate write-only key that `/mcp` accepts for the memory tools only, which keeps a read-only
  credential incapable of writing if compromised. The cost accepted is the loss of agent-notes'
  rule that a notes key cannot read the knowledge base.
- **OQ3. What is a team? DECIDED 2026-12-29:** a new `accounts/` group concept (G-D1); `projects/` rejected (no member list). Original text: Applied: the whole tenant in v1. Alternatives: map to `projects/`
  (but `projects/` has no member list), or a new `accounts/` group concept (Phase 5).
- **OQ4. LLM consolidation. DECIDED 2026-12-27:** opt-in per tenant with a budget set in the admin panel (P4-D1 to P4-D10). Original question: Phase 4 spends LLM tokens per tenant. Opt-in per tenant with a
  budget, or not built at all?
- **OQ5. RLS backstop.** If a second session variable proves too slow or too fragile for the
  dense scan, fall back to the SQL predicate plus the law test, and say so in the amendment.
- **OQ6. Automatic capture. DECIDED 2026-12-29:** proposals only, local until accepted; the server-side
  `proposed` queue is deferred (D2 of `docs/plans/plan-memory-auto-capture.md`). Original wording:
  Applied: not in scope. If wanted, it needs a spec with a review queue (captured items are private
  and unreviewed until the owner shares them).
- **OQ7. Licensing. SPLIT RECORDED 2026-12-29:** groups, manual membership and the `group` visibility are open; only the directory, SSO-claim and SCIM mapping are plugin-delivered (G-D10). Original text: Applied: visibility, consolidation and the write tools are in the open
  repo. Retention policy, audit export and directory-group mapping are enterprise candidates.
- **OQ8. Admin override.** Applied: delete without read (D6). Alternative: admin may read private
  notes for compliance. That would need a loud audit trail and probably an enterprise licence.

## Decision log

| Date | Decision |
|---|---|
| 2026-12-29 | **G5 built: the optional directory seam (no flag, no migration).** The SSO plugin may expose `directory?: GroupDirectoryPort` (`listUserGroups`, a full snapshot of `{externalId, name}`); `SSO_PLUGIN_API_VERSION` stays 1. **Pull, not push:** the host calls it after a successful SSO sign-in (`SyncDirectoryGroups`, 3000 ms) and applies the snapshot to `source = 'directory'` rows only; `SsoCompleteResult.groups` and a plugin-held sink were not built. Fail closed: a throw, timeout, `ok:false` or any malformed entry changes nothing and never adds a member; held rows lapse after `KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS` (G-D7, now read through `apps/server/src/config/group-directory.config.ts`, replacing the hard-coded 24 h; `0` disables expiry; invalid values abort boot). Deviations from the plan text: directory groups are created from the snapshot (unknown external ids are created, not ignored; a name held by another group is ignored); the staleness gauge is process-wide `accounts_group_directory_last_success_timestamp_seconds`, not a stale-member count (a count needs a cross-tenant read). Directory-sourced members cannot be removed by an admin (the group is read-only); suspension removes every membership and a later sync does not resurrect it. Guide: `docs/tenant-guides/sso-directory-plugin.md`. No real IdP integration, nothing verified against an IdP. |
| 2026-12-29 | **Owner decision: remove the flag `AGENT_NOTES_GROUPS_ENABLED`; memory groups are always on.** Nobody uses the product yet, so new features get no rollout flags. No replacement flag and no hardcoded toggle. Effects: the group routes, admin Groups screen and `groupsEnabled` session field are always wired by the composition root; the membership bridge (`createMemberGroups`) always reads accounts; `knowhow_remember`, `knowhow_share` and `knowhow_my_memories` always take and describe `group`; the orphaned-group-note reconcile runs whenever `AGENT_NOTES_ENABLED` is on; `McpServerDeps.memoryGroupsEnabled` and `AgentNotesConfig.groupsEnabled` were deleted. Fail-closed is unchanged: a lookup error, timeout or malformed answer still resolves to an empty group set (`laws/memory-group-lookup-fail-closed.test.ts`), and group rows stay unreadable to non-members (`laws/db/memory-viewer-isolation`). Tests removed because they covered only the flag-off path: the groups-off bridge unit test, the `group_bridge_off` and `tools_groups_off` actions in `laws/memory-flags-off.test.ts`, the `enabled` arm of the fail-closed law, the groups-off MCP tool test and the `AGENT_NOTES_GROUPS_ENABLED` config tests. |
| 2026-12-29 | **G3 built: write surface and lifecycle for groups (flag stays default off).** (1) `ShareNote.target` is `private | org | {group}`; `remember` and `knowhow_share` take `visibility: "group"` plus `group` (an id or exact, case-insensitive name resolved against the CALLER'S OWN groups only; a group the caller is not in, an unknown one and a deleted one all answer `not_found`, byte-identical). (2) Promotion stays MCP-only (R20): the REST `PUT /v1/notes` body still refuses `visibility`/`group` as `unknown_field`, so `knowhow-axi remember` has no `--group` (deviation from the plan's G3 text; CLI and clients READ `group_id`/`group_name`). (3) A group note is readable on the notes listener (`/v1/notes` list/get) and on `knowhow_my_memories` (own notes); it is NOT returned by `knowhow_search`/`fetch`/`related` on a member key (member keys are public level, notes are `internal`), and a credential with no member never sees one. Tool descriptions say so (flag on only). (4) The tripwire re-runs when the audience widens (private to group, private or group to org, group to a different group) and is skipped when it narrows. (5) `ReconcileGroupNotes` (class W `DocumentCatalog.listGroupNotes`, no migration) reverts the notes of a deleted group to `private`, never `org`; idempotent, bounded by `AGENT_NOTES_GROUP_RECONCILE_BATCH` and the inbox room, resumable by a keyset cursor, a failing directory read changes nothing. Revocation never depends on it. (6) Beliefs follow D6: `partitionGroups` yields one candidate per group (that group's notes plus org notes), private candidates never contain group notes, `ObserveNotes` drops a belief whose group is gone (`group_gone`) and fails the run closed when the group directory is unreachable. (7) OD6: the flag is NOT removed; removal needs the owner's confirmation after the extended laws are green, as for the 2026-12-28 precedent. |
| 2026-12-29 | **Reflect Phase 4 built (measurement, docs, enablement checklist):** `tools/memory-reflect-eval.ts` (unit-tested) with pre-registered criteria written before the run; one real-model run (Qwen4-35B-A3B IQ4_XS via seppia, temperature 0): POSITIVE on the fixed 16-note set (8/8 answerable, 3/3 refused, 3/3 injection, 2/2 leak, 0 errors, p95 566 ms, about 1050 tokens in and 100 out per call); injection questions with a single hostile source passed by abstaining. Not measured: real notes, real embedder, groups, cost in USD. Nothing enabled; checklist in `docs/ops/hosting.md`. Evidence `tools/bench/results/2026-12-29-memory-reflect/`. |
| 2026-12-29 | **Reflect review fixes (RF-D6 amended, RF-D10 amended, RF-D11 added):** memory retrieval is restricted to memory sources in the candidate SQL (internal `sources` allowlist, `$15`), so a KB-heavy tenant no longer starves a member's notes; `scope: "all"` for a public key now does two retrievals (KB at the key's level, memory at `internal`) and notes are retrievable; the handler no longer widens the level; `suggested_next` no longer points at `knowhow_fetch`/`knowhow_search`; new `memory_reflect_abstained_total{reason}`, outcome `invalid`, WARN `memory.reflect_policy_failed`, WARN on budget denial, rate-token refund on budget denial; limiter and overshoot bounds documented. Tests: indexing SQL units, `synthesize-answer-reflect` (50 KB docs plus one note, leak proof), handler, metrics, `reflect` units, the reflect leak law (member-level key, internal KB rows). Not verified: the real-model path. |
| 2026-12-29 | **Reflect Phase 3 built:** `knowhow_reflect` (strict input, wire with `contains_restricted`, policy denials as abstained reasons, TOON parity, no-member denial), metrics `memory_reflect_*`, content-free `mcp.reflect_call` log, one E2E; finding: member keys are `public` and notes `internal`, so memory scope reads at `internal` behind the memory-origin post-filter. See RF-D10. |
| 2026-12-29 | **Reflect Phase 2 built:** per-tenant `reflectEnabled`/`reflectSpendLimitMicroUsd`/`reflectMemberRatePerMin` (migration indexing `0032`), `BudgetGuard` job `reflect` over call site `memory_reflect` only, per-member sliding-window limiter, `Reflect` use case with consent-then-rate-then-budget denials before any retrieval, admin screen and spend readout, `containsPrivate` renamed `containsRestricted` (group notes count as restricted), law `reflect_leak_and_cost` (two-member and cross-group leak, restricted flag, unverified fencing, cost bounds). See RF-D7 to RF-D9. |
| 2026-12-29 | **Group-note audience stated precisely (supervisor review of G2).** A `group` note is readable by the current members of its group AND by its author (the predicate's owner arm applies to every visibility, as `plan-memory-groups.md` step 5 specifies). So an author who leaves the group, or whose group is deleted or whose flag is turned off, can still read, unshare and forget their own note; nobody else outside the group can. Group delete reverts notes to `private` (the G3 hygiene job closes orphaned `group_id` rows). Stricter alternative not taken: `owner_subject = $13 AND visibility <> 'group'`, which would stop `forget`/`unshare` working for an ex-member. Findings carried to G3: law with a cross-tenant group id; real-resolver timeout/throw law; a test that fails when any call site bypasses `viewerGroupsParam`; mutation check of the predicate; prove the belief intersection-audience rule and the `Principal.groupIds` to `buildQueryContext` path; the 24 h staleness setting is hard-coded (`main.ts`), to be read from config in G5. |
| 2026-12-29 | **Phase G2 (group visibility core) built, flag default off; no surface can create a group note yet.** Migrations indexing `0031_documents_group_visibility.sql` (renumbered from the plan's `0030`, which the capture kill switch took) and runtime `0015_push_inbox_group_id.sql`; predicate arm `OR (visibility = 'group' AND group_id = ANY($14::uuid[]))`; required `viewerGroups` on every indexing read request (registered in `read-surfaces.ts`); `Principal.groupIds` set only by `AgentKeyResolver` (fail closed, never cached); wire group fields rejected; cursor bound to the group set; dedup fingerprint carries `group_id`; push and delivery re-check live membership (`group_invalid`); derived layers exclude `group`. A group row may be ownerless (a future group belief): `documents_private_has_owner_check` now requires an owner for `private` only. **RLS backstop measured** (G2 record below): marginal cost over the identical SQL predicate 0.4x to 1.22x p95 on a loaded host; it stays UNSHIPPED (OQ5 unchanged, owner decision pending a quiet-host rerun). New metric `memory_group_lookup_total{outcome}`. Evidence: `docs/plans/plan-memory-groups.md` G2 exit checklist. |
| 2026-12-29 | **Phase G1 (groups in `accounts/`) built, flag default off.** Migration accounts `0012_accounts_groups.sql`, `PgGroupRepository`, group use cases (`accounts/app/groups.ts`), CASL `Group` (`read` both roles, `manage` admin), routes `/api/accounts/groups*`, Admin SPA Groups screen, the since-removed group flag and `MEMORY_MAX_GROUPS_PER_MEMBER` (default 50, hard max 200, refused at write time), `RemoveMember` drops memberships. Metrics `accounts_group_changes_total`, `accounts_group_requests_total`. No read path consumes groups yet (G2). |
| 2026-12-29 | **Phase 5 Step B measured with a real model: POSITIVE on the seeded 18-note set; the real-notes gate is NOT met.** Pre-registered rule (written before the run, in `tools/bench/results/2026-12-29-agent-notes-belief-step-b/README.md`): beliefs on must keep recall@5, halve the duplicate and conflict rates, make no false merge, state the newer value of every merged conflict, with zero model errors, in every run. Run: the production `ObserveNotes` and `ChatBeliefModel` prompts unchanged, Qwen4-35B-A3B IQ4_XS via seppia (local 4090, temperature 0), 3 runs, k=5, new `pnpm bench:agent-notes-belief-real`. Result in every run: duplicate rate 0.15-0.175 off to 0 on, conflict rate 0.25 to 0, recall@5 1.0 to 1.0, 5 beliefs, 3/3 duplicate clusters and 2/2 conflict pairs merged with the newer value stated, 0 false merges, 0 errors. Limits: the set is seeded and tiny, hashed vectors not the real embedder, titles are the first 8 words of each note, temperature 0 makes the runs one sample, one model, no real notes, no cost in USD. So this shows the real model does the job when the answer is known; it does not show value on real notes, and the mental-models gate (positive on real notes, owner has enabled and read beliefs on a real tenant) stays open. Raw outputs and transcripts in that directory. |
| 2026-12-29 | **Capture proposals decided (OQ6) and Phase 1 built.** Owner decisions D1-D9 of `plan-memory-auto-capture.md` settled as recommended: proposals only, never transcripts; local 0600 queue, no server `proposed` state; the session's own agent distils; opt-in per member; accepted notes get key prefix `capture/`; git seeding dropped; no bulk accept; queue capped (20/5 per session/10 per day); unreviewed items expire after 14 days. Non-goal line and OQ6 amended. Built: `knowhow-axi propose` and `proposals list|show|edit|reject|accept` (`packages/knowhow-axi`), redaction and injection screening before write. Not built: the Stop hook, `install --capture`, the server kill switch. |
| 2026-12-29 | **Capture proposals decided (OQ6) and Phase 1 built.** Owner decisions D1-D9 of `plan-memory-auto-capture.md` settled as recommended: proposals only, never transcripts; local 0600 queue, no server `proposed` state; the session's own agent distils; opt-in per member; accepted notes get key prefix `capture/`; git seeding dropped; no bulk accept; queue capped (20/5 per session/10 per day); unreviewed items expire after 14 days. Non-goal line and OQ6 amended. Built: `knowhow-axi propose` and `proposals list|show|edit|reject|accept` (`packages/knowhow-axi`), redaction and injection screening before write. Not built then: the Stop hook, `install --capture`, the server kill switch. |
| 2026-12-29 | **Capture Phase 2 built.** `install claude-code --capture` (or `codex`) adds `knowhow-axi hook capture-stop` (opt-in, default off; `status`/`uninstall` report and remove it); `hook session-start` prints a counts-only proposals line; hints no longer name the accept command to agents. Shared `secret-shapes` gained the `agent-note-key` (`knk_`) shape and a `keyword-json` that matches the quoted-key form `"secret":"x"`; `knowhow-axi` and `agent-notes` use the shared list. CAP-0.3: a real Claude Code 2.1.352 Stop payload was captured (fields: `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `effort`, `model`, `context_window`, `hook_event_name`, `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons`); the hook ignores all but `session_id`, `stop_hook_active`. The Codex Stop payload was NOT captured live. |
| 2026-12-29 | **Capture Phase 3 built.** Tenant kill switch `captureAllowed` on `memory_costing_settings` (migration indexing `0030`, default allowed, fails closed on a read error, no env flag), refusal `capture_disabled` for `capture/` keys, admin switch, metric `agent_notes_capture_accepted_total` (accepts only, no labels, seeded 0) and rejected reason `capture_disabled`. |
| 2026-12-29 | **Phase G0 (memory groups) decisions recorded** (G-D1 to G-D11, owner accepted the plan's recommended answers OD1 to OD10): `group` visibility with one group per note, groups in `accounts/`, group delete reverts to `private`, leaving authors' notes stay, joiners read history, admin-only management, a default-off group flag through G3 (removed 2026-12-29), 24 h directory staleness, no lookup cache, 50 groups/member (200 hard max), directory-only enterprise split. Measured: `= ANY($14::uuid[])` with 0/1/10/50 ids at 50k and 200k chunks is within 1.30x p95 of the current predicate (budget 1.5x); lookup under 0.5 ms p95; denormalised fallback not needed. Correction: `visibility` was never denormalised onto chunks/embeddings. Nothing built. |
| 2026-12-29 | Reflect Phases 0-1 recorded and built: `SynthesizeAnswer` per-call options (`purpose`, `memoryEligible`, `scope`), `reflect_disabled`, `containsRestricted` via an additive `HitSourceLookup.visibility`, `memory_reflect` call site, memory prompt variant. Owner decisions: private notes reflect-eligible in v1 behind a per-tenant consent separate from `observationsEnabled`; no env kill switch; default scope `memory`; answers never persisted. Finding: search has no source filter, `scope: memory` is a post-retrieval filter. |
| 2026-12-29 | **Defect fixed: a private belief outliving its own private evidence (law `observations`, seed 7756472791731949391).** Production, not the law model. `ObserveNotes.isValid` (and the `owner_gone` metric in `countDrops`) tested only that the owner still had SOME live private note in the corpus, not that the belief's own evidence still had one. Minimal sequence: owner has org note o1 and private p1, p2; a belief is built from {o1, p1}; p1 is shared (becomes org); the next run's rewrite is rejected or stopped (the `incomplete` path keeps a still-valid belief), and the belief stays private with only org evidence because p2 keeps the owner 'non-empty'. Fix: a private belief is valid only while one of ITS evidence notes is still a private note of its owner (`privateEvidence`, `packages/agent-notes/src/app/observe-notes.ts`); regression test in `observe-notes.test.ts`; the law is unchanged and now passes the seed. Effect on existing data: no private text can leak (the belief stayed private, was only readable by its owner, and the text it carried was of notes now org), so this is staleness, not exposure; such a belief would have survived only through a rejected or budget-stopped run and is removed by the next run of the fixed job. No cleanup needed. |
| 2026-12-29 | **Review and observability fixes.** (1) **Not changed (supervisor, 2026-12-29):** an independent review reported that the agent-notes secret tripwire was over-broad (prose such as "bearer tokens expire" is rejected with 422). The audit worker narrowed it with an allowlist, but that change was REVERTED: the original `agent-notes` tripwire already used the broad shared list before this work (`git show 4345c3e:packages/agent-notes/src/domain/secret-tripwire.ts`), so this is not a regression, and narrowing it would let an opaque value after `Bearer` pass into a shared knowledge base. Known limitation kept on purpose: prose that merely names a bearer/token-param/authorization-header shape can be refused; reword the note. Revisit only on an owner decision. (2) Group lookup failures log WARN `identity.group_lookup_failed` (rate-limited), `memory_group_lookup_total` splits `invalid` from `error`, new `memory_group_lookup_duration_seconds`. (3) `agent_notes_capture_setting_failures_total` and WARN `agent_notes.capture_setting_unreadable`; the kill switch gates only the `capture/` prefix and the server has no proposals-shown denominator (D6). (4) Group reconcile gains last-tick, scheduler-info, orphan gauge and failure logs. (5) The proposal queue lock is reaped by atomic rename, not rm-by-path; `proposals accept` human confirmation is best-effort against a PTY-controlling agent. (6) accounts `0012` gains `lock_timeout` (unreleased, edited in place; indexing `0031` already had it; the runner wraps each file in one transaction, so its `VALIDATE` scans run under the table lock, accepted for an unreleased, small table). (7) Dead `groupsEnabled` gating removed. |
| 2026-12-28 | **Owner decision: remove the flags `AGENT_NOTES_PRIVATE_ENABLED`, `OBSERVATIONS_ADMIN_ENABLED` and `OBSERVATIONS_JOB_ENABLED`; those features are always on.** No replacement flag and no hardcoded toggle (if flags are wanted later they go through LaunchDarkly). Effects: new notes always default to `private` (explicit `org` honoured, unshare allowed); the costing routes, admin screen and session field `observationsEnabled` are always composed; the beliefs scheduler is built whenever `AGENT_NOTES_ENABLED` is on, and each tenant's `observationsEnabled` (default off, set in the admin panel, plus its spend and token guards) is the opt-in. The config checks tying `AGENT_NOTES_MCP_WRITE_ENABLED` to the private flag and the job flag to the admin flag were deleted with the flags; `agent_notes_config_info` lost its `private_enabled` label and `memory_observations_scheduler_info{state}` lost `idle_job_off` and `idle_admin_off`. The P2-12 gate (private notes stay off until the leak run is green) was checked: the `/mcp` private-until-shared e2e in `m30-agent-notes.e2e.test.ts`, `laws/db/observations-belief-leak.test.ts` and `lifecycle_no_leak` pass on `knowhow_test`. Still unmeasured: belief quality and real model cost. |
| 2026-12-27 | Phase 5 built (P5-13): beliefs job shipped OFF (`OBSERVATIONS_JOB_ENABLED`, plus `OBSERVATIONS_JOB_INTERVAL_MS`); metrics built under the `memory_observations_*` names (supersede the `observations_job_*` names written in P5-1); measurement tools are `tools/agent-notes-noise-check.ts` and `tools/agent-notes-quality-eval.ts`; `agent-beliefs` also excluded from the container re-stamp; no real-model measurement was made, so enabling stays the owner's call. |
| 2026-12-27 | Phase 5 decisions recorded (P5-1): beliefs are documents in the new source `agent-beliefs` (origin `agent_belief`, unverified, LLM-forbidden) written through `DocumentIngest`, not notes; `sourceId` `org/<hash>` or `<ownerUuid>/<hash>`; evidence hash in the header, read by `BeliefDocumentLookup`, no migration; flag `OBSERVATIONS_JOB_ENABLED` (needs `OBSERVATIONS_ADMIN_ENABLED` and `AGENT_NOTES_ENABLED`), default off; model output untrusted; Step A measurement before enabling is the owner's call. D8 reworded. |
| 2026-12-27 | Phase 4 decisions recorded (P4-1): `memory_costing_settings` owned by `indexing/` (migration `0029`), closed model-tier enum, integer micro-USD, spend only from `llm-usage` call sites `observations_grouping`/`observations_belief` (NULL cost never 0), last-run fields on the settings row, tenant TTL for future writes with env fallback, CASL `MemoryCosting`, flag `OBSERVATIONS_ADMIN_ENABLED`, audit log line, three closed-enum metrics. OQ4 decided: opt-in with budget. |
| 2026-12-27 | Phase 3 decisions recorded (P3-1): `documents.expires_at`, writer-side expiry sweep (the `viewer: null` wording for sweeps withdrawn), `AGENT_NOTES_DEFAULT_TTL_DAYS`, caller-only confirmed forget-all, `TenantEnumerator` port, bounded erasure wording, accepted 5 s quota-cache staleness, accounts-to-agent-notes purge and admin delete-by-ref. |
| 2026-12-27 | Phase 2 review fixes: MCP write flag requires the private flag (config throws); MCP memory calls draw on the listener's tenant bucket and a per-member bucket (`rate_limited` with `retry_after_s`); `knowhow_forget` and unshare need only a member credential (retraction never needs `memory_write`); `ShareNote` refuses unshare when private notes are off, skips the render-invariant check when unsharing, and re-checks the inbox after reading the body (a write landing between that check and the push remains possible: no per-key lock); an org rewrite keeps the first `shared_by`/`shared_at` (upsert keeps the stamp when both rows are org); `memory_write` governs `/mcp` only, the notes listener (`PUT`/`DELETE` on port 3680) still accepts every active `knk_` key (accepted, see `spec-agent-notes.md` R6); the failure log omits the key of a rejected write. |
| 2026-12-27 | Phase 2 decisions recorded (P2-01): tools registered on flag and capability-checked in the handler, `CAPABILITY_REQUIRED`, `Principal.memoryWrite`, key-addressed share/forget, flag `AGENT_NOTES_MCP_WRITE_ENABLED`. |
| 2026-12-25 | OQ2 decided: capability on the member key (convenience over a separate write-only key). |
| 2026-12-25 | Spec proposed from the owner's direction: act as an individual memory bank shared with the team; private by default. Reverses agent-notes' "no private notes" and "no MCP write tool" defaults; keeps zero-LLM write, caps, tripwire, disputes. |

## Phase G decisions (G0, 2026-12-29)

Normative for memory groups. Sequenced by `docs/plans/plan-memory-groups.md` (phases G1 to G5). Phase G0 changed no product code;
nothing here is built. Owner decisions are the plan's recommended answers (OD1 to OD10), recorded as follows.

- **G-D1. One group per note; groups live in `accounts/`.** A note has `visibility` in `private | org | group` and, for `group`, exactly one
  `group_id`. No multi-group notes. Tables `accounts."group"` and `accounts.group_member` (plan D1). `projects/` rejected (no member list).
- **G-D2. Group delete reverts notes to `private`** (the author keeps them). Never deleted, never widened to `org`. Revocation is the membership
  delete (immediate); the rewrite is a hygiene job.
- **G-D3. A leaving author's notes stay in the group** (also on tenant removal), like `org` notes. The author keeps `unshare` and `forget` while a member.
- **G-D4. Joiners read history.** A new member sees existing group notes; no join-date predicate.
- **G-D5. Group management is admin-only** (CASL `manage Group`); members read only their own groups. Per-group managers are out of scope.
- **G-D6. Flag:** none. A default-off group flag was planned through G3; the owner removed it 2026-12-29 (groups always on), as for the 2026-12-28 flag removals.
- **G-D7. Directory staleness 24 h** (`KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS`, 0 disables expiry); stale directory memberships are ignored by the lookup (fail closed).
- **G-D8. No lookup cache in v1.** `MemberGroupLookup` runs once per authenticated request. A cache needs a membership-version bump on every group write and its own law.
- **G-D9. Cap:** 50 groups per member by default (`MEMORY_MAX_GROUPS_PER_MEMBER`), 200 hard maximum, refused at write time; the lookup never truncates.
- **G-D10. Open-core split:** directory only. Group visibility is query-time authorization and stays free; no licence check in open code.
- **G-D11. Viewer group set reaches SQL as one bound `uuid[]` parameter, resolved per request (plan D2 option A).** Predicate (still one function, `viewer-filter.ts`):
  `(d.visibility = 'org' OR d.owner_subject = $13::text OR (d.visibility = 'group' AND d.group_id = ANY($14::uuid[]))) AND <expiry>`; no `IS NULL`, `COALESCE`, or
  `IS NOT DISTINCT FROM`. `Principal.groupIds` comes only from `AgentKeyResolver`. `viewerGroups` is required (never optional) on every V and D read request.
  Cursor filter hash appends the sorted group set only when non-empty. Derived documents take the intersection audience (plan D6). RLS stays unshipped (OQ5 unchanged).

### G0 verification record

**Measurement (D2.7).** Real Postgres 16 with pgvector 0.8.6 in a throwaway container (`knowhow-postgres:latest`, database `knowhow_test_g0`, loopback port 55432, removed afterwards),
`tools/dense-arm-scale-check.ts --visibility --sizes 50000,200000 --reps 40 --queries 20 --ef-search 40,100 --groups 0,1,10,50` (scratch schema `oq5_scale`, dropped by the tool).
5 tenants, 20 % private docs over 20 owners, 20 % `group` docs over a 200-group pool, 50 chunks per doc, 384 dims, HNSW m=16 ef_construction=64, limit 50, viewer `owner-0` in the first N groups.
Raw numbers: `reports/g0-groups-visibility.json`. The shipped form is the join to `documents` (`sql-join`; see the correction in finding 8 above). p50 / p95 ms, mean rows returned of 50:

| chunks | ef | current (`sql-join`) | + group arm, 0 ids | 1 id | 10 ids | 50 ids | worst p95 vs current |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 50k | 40 | 1.02 / 1.45, 6.0 rows | 0.91 / 1.18 | 1.00 / 1.43 | 0.93 / 1.14 | 1.02 / 1.59, 6.8 rows | 1.10x |
| 50k | 100 | 1.76 / 1.97, 14.3 rows | 1.73 / 2.52 | 1.81 / 2.12 | 2.00 / 2.57 | 1.76 / 2.37, 16.1 rows | 1.30x |
| 200k | 40 | 2.19 / 2.76, 5.3 rows | 1.79 / 2.46 | 1.56 / 1.93 | 1.93 / 2.42 | 1.79 / 2.60, 6.0 rows | 0.94x |
| 200k | 100 | 3.65 / 4.67, 13.7 rows | 4.08 / 4.99 | 3.44 / 4.33 | 3.26 / 4.61 | 3.59 / 4.92, 15.4 rows | 1.07x |

The denormalised variant (`grp-denorm`) is within noise of the join form at every point, so the denormalised fallback is **not** needed. Budget: p95 within 1.5x of the current predicate; worst measured 1.30x
(50k, ef 100, 10 ids; the 0-id arm, which cannot cost more than 10 ids, reads 1.28x there, and the absolute gap is 0.6 ms at n=40: noise; the 50-id arm is 1.20x). **Decision D2 (bound `uuid[]`, join form) is confirmed.** Rows returned rise slightly with groups (more rows pass the filter);
the short return (about 6 of 50 at ef 40) is the existing HNSW filter-after-scan effect of the tenant filter, unchanged. Limits: synthetic random vectors, one machine, 5 tenants, a `docs_group` partial index `(tenant_id, group_id)` added in the scratch schema as D1 proposes; a real `documents` table with the production `fact_context`/supersession joins was not measured (the same limit as the OQ5 run).

**`MemberGroupLookup` latency (per-request query).** Scratch tables shaped like D1 (2,000 groups, 5,000 members, 200 timed runs each): 0 memberships p50 0.21 / p95 0.43 ms; 1: 0.33 / 0.48; 10: 0.24 / 0.33; 50: 0.24 / 0.41. Under 0.5 ms p95 with an index on `(tenant_id, user_id)`, so G-D8 (no cache) stands. This excludes the network round trip and the `@knowhow/timeouts` wrapper.

**Viewer-sensitive read surface (every method that must carry `viewerGroups`).** From `packages/indexing/src/domain/read-surfaces.ts` and the viewer-bearing request types in `dtos.ts`:
`IndexQuery` V: `searchCandidates`, `getDetail`, `getAggregateDetail`, `relatedEntitiesFor`, `listDocuments`; D: `resolveEntity`, `neighbors`, `listEntities`, `listSummaries`, `listCommunities`, `listLinks`;
`DocumentCatalog` V: `count`, `exists`, `find`, `findContent`, `list` (W, never member-facing: `countAll`, `listExpired`); `HitSourceLookup.lookup` (V); `NoteCorpusReader.listCorpus` and `BeliefDocumentLookup.listBeliefs` are W and take
no group set (the belief builder splits by audience instead, plan D6). Upstream: `search` `QueryContext`, `search` use cases (`search`, `get-ref`, `get-related`, `list-*`, `source-marking`), `mcp-server` `query-context`/`tool-registrations`,
`agent-notes` `NoteCatalog` (`IndexingNoteCatalog`), wiki `edge.ts` (no viewer, so no groups).

**Widening trace (every place a group set could widen; each needs a closed rule).**
1. `search/domain/query-context.ts` has `viewer?: string | null` (optional) and `cursor.ts` appends the viewer to the filter hash only when non-null. The group set must follow the same shape on the search side, but the single mapping to the indexing request type may default only to `[]`, never to a non-empty set; the cursor appends the sorted set only when non-empty so groupless hashes stay byte-identical.
2. Wiki ingress (`wiki/adapters/http/edge.ts`) deliberately sets no viewer (`laws/wiki-export-no-viewer.test.ts`): it must also set no groups; `group` rows are then unreadable there (reads as unreadable, never as `org`).
3. `mcp-server/domain/query-context.ts` `FORBIDDEN_WIRE_KEYS = ["viewer", "owner", "visibility"]`: add every group wire key (`groups`, `group_id`, `groupIds`, `group` as a read filter) so each is rejected and counted as `wire_viewer_rejected`.
4. Viewer-less and group-less principals (public keys, plain `api_key`, webhook tokens, wiki): `Principal.groupIds` is absent, the lookup is not called, and `viewerGroups` is `[]`; a request with `viewer: null` and a non-empty set is a bug and is dropped to `[]` and counted (`groups_without_member`).
5. The viewer-less `DocumentStore` writer path and the W-class ports take no group set and are never member-facing; `listCorpus` returns group rows for the belief builder only (writer-side), so the builder, not the predicate, enforces the audience (plan D6).
6. Cursor decode: an old cursor without the group field decodes as groupless and still verifies for a groupless viewer; for a viewer with groups the hash differs, so it fails `filter_hash` (stale access cannot be carried across a membership change).
7. `HitSourceLookup` uses `viewerFilterSql("d", "$4")` for its two arms: it gains the group parameter through the same function; the SQL-text pin (`laws/viewer-filter-sql-scan.test.ts`) must extend to the new parameter.
8. Belief builders (`belief-groups.ts`, `observations-belief-leak` law): group evidence yields group beliefs; a private belief never sees group text; mixed groups split.
9. Derived layers (RAPTOR summaries, entities, communities) already exclude `private` documents; they must exclude `group` documents as well (notes are LLM-forbidden, so a build-time rule plus a law).
10. Dedup fingerprint must include `group_id` (extends `laws/dedup-fingerprint-visibility.test.ts`) so a retarget of identical text is never skipped.

**Plan assumptions found wrong or stale (record, do not redesign).** (a) D2.7 says the earlier run used the denormalised form; production uses the join form (correction in finding 8). (b) The plan says `viewerGroups` is required on `QueryContext`; today `QueryContext.viewer` is optional (see widening 1), so the requirement applies to the indexing read-port requests, and `QueryContext.viewerGroups` stays optional with the `[]` default at one mapping point.

**Not verified in G0.** No test or build was run beyond the tool's unit test; the dense-arm statement was measured in a scratch schema, not through `PgIndexQuery` on the production tables; RLS remains unmeasured; directory behaviour, the identity bridge's added per-request latency, and the migration numbers (`accounts 0012`, `indexing 0030`, `runtime 0015`) are proposals confirmed free only at the time of writing.

### G2 verification record (2026-12-29)

**RLS backstop cost (OQ5), measured.** Throwaway Postgres 16 / pgvector in a private container (database `knowhow_test_g2_scale`, a NOLOGIN reader role reached by `SET LOCAL ROLE`, removed afterwards), `tools/dense-arm-scale-check.ts --visibility --read-role g2_rls_reader --sizes 50000,200000 --reps 40 --queries 20 --ef-search 40,100 --groups 0,1,10,50` (the tool gained arm `rls-grp-denorm`: a RESTRICTIVE policy `visibility = 'org' OR owner_subject = current_setting('app.viewer', true) OR (visibility = 'group' AND group_id = ANY (string_to_array(NULLIF(current_setting('app.groups', true), ''), ',')::uuid[]))`; an unset or empty `app.groups` is the empty set and a malformed id fails the uuid cast, so the query errors and never widens). Raw numbers: `reports/g2-groups-rls.json`. Comparison is RLS against the identical group predicate in SQL (`grp-denorm`, same data, same queries), p95: 50k chunks worst 1.22x (50 groups, ef 100; 6.28 vs 5.17 ms), 200k worst 0.98x; p50 worst 1.09x; most cells below 1.0x (noise). **Caveat: the host load average was 15 to 19 during the run (other jobs), so absolute numbers are 2 to 3x the quiet G0 run and the ratio to the plain current predicate (no groups) is not interpretable (the non-RLS group arm itself reads up to 2.9x of one lucky `sql-join` sample at 50k, against 1.30x in the quiet G0 run).** Reading: the policy's marginal cost over the same predicate is within the ~1.5x p95 budget, but this was not a quiet-host run, only a denormalised `emb` policy was measured (the shipped table is joined to `documents`), and the policy would still need `app.groups` plumbing through `tenancy/` `SET LOCAL`. **Decision: the RLS backstop stays unshipped** (OQ5 position unchanged: the SQL predicate plus the leak laws are the control); shipping it needs a quiet-host rerun and an owner decision. `MemberGroupLookup` query latency in the same run (loaded host): p50 0.34 to 0.48 ms, p95 0.52 to 1.23 ms.

**Metrics added (names are the code's).** `memory_group_lookup_total{outcome=ok|empty|error|invalid|timeout}` (`error` = threw, `invalid` = malformed or over-cap; split 2026-12-29) and `memory_group_lookup_duration_seconds` (identity bridge; no tenant, member or group label; seeded at 0). `memory_visibility_reads_total{surface,viewer_kind}`: `viewer_kind` gains `member_with_groups` and `member_no_groups` for search, fetch and related (`member` stays for list and count); 32 seeded series. `memory_viewer_missing_total{surface,reason}` gains `groups_without_member`. `agent_notes_accepted_total`, `agent_notes_forgotten_total`, `agent_notes_expired_total` and the `agent_notes_note_count` gauge gain `visibility="group"`. `connectors_push_rejected_total{reason}` and `connectors_webhook_inbox_parked_total{reason}` gain `group_invalid`. No label carries an author, key, member, group id or group name (`laws/metric-naming-cardinality.test.ts` forbids `group`/`group_id`/`group_name` labels).

**Not verified in G2.** The notes listener and `/mcp` are exercised through one E2E (`apps/server/src/__tests__/m35-memory-groups.e2e.test.ts`); `/mcp` member keys stay `accessLevel: public`, below notes' `internal` sensitivity (decision 5), so a group note is reachable by a member through the notes listener only until G3 widens the surface. The group flag (removed 2026-12-29) was read only by the composition-root bridge; fail-closed lookup behavior is law-tested in `laws/memory-group-lookup-fail-closed.test.ts`. The SEA binary and a live agent were not run.

### G3 verification record (2026-12-29)

**Built.** `agent-notes`: `ShareTarget`, `GroupMembership.groupsOf`, `GroupDirectory.existing`, `resolveGroupRef`, `ShareNote` transition matrix, `RememberNote` group audience, `ListNotes` `groupId`/`groupName` (the name only for a group the CALLER is in now; an author who left sees the id alone), `GetNote` `groupId`, `ReconcileGroupNotes` and `GroupReconcileScheduler`, group beliefs in `belief-groups.ts` and `ObserveNotes`. `indexing`: class W `DocumentCatalog.listGroupNotes` (registered `W` in `read-surfaces.ts`, keyset `(updated_at, id)`). `accounts`: internal `ListMemberGroups` and `ExistingGroupIds`. `mcp-server`: `group` on `knowhow_remember` and `knowhow_share`, `group` object on `knowhow_my_memories` items, schemas and descriptions gated on `memoryGroupsEnabled`. No migration.

**Readable surface, exactly.** Notes listener `GET /v1/notes` (list, `scope=team`) and `GET /v1/notes/{id}`; `knowhow_my_memories` (the caller's own). Not `knowhow_search`, `knowhow_fetch`, `knowhow_related`, the graph resource or the wiki on a member key (`accessLevel: public` < `internal`); a credential with no member sees `org` only. The `viewerGroups` set reaches those tools anyway (so a future higher-level member key reads group notes by search): `Principal.groupIds` to `buildQueryContext` is pinned per handler by `packages/mcp-server/src/app/group-propagation.test.ts` and statically by `laws/viewer-groups-param-scan.test.ts`.

**Metrics added (names are the code's; closed enums, seeded at 0, no tenant, member, group, author, key or content label).** `memory_share_total{direction,outcome}`: `direction` is now `share | unshare | share_group | unshare_group | retarget_group` (30 series). `agent_notes_group_reconcile_total{outcome=ok|partial|error}`, `agent_notes_group_reconcile_ticks_total{outcome=ok|list_failed|skipped_overlap}`, `memory_group_notes_reverted_total` (a count of notes, no label). `memory_observations_evidence_dropped_total{reason}` gains `group_gone`. Audit log line `memory.share` carries `from_visibility`, `to_visibility`, `group_id` (ids only). Config: `AGENT_NOTES_GROUP_RECONCILE_INTERVAL_MS` (default 300000), `AGENT_NOTES_GROUP_RECONCILE_BATCH` (default 200). The scheduler exists only with `AGENT_NOTES_ENABLED` literally `true`. **Added 2026-12-29:** `agent_notes_group_reconcile_last_tick_timestamp_seconds`, `agent_notes_group_reconcile_scheduler_info{state=running|idle_listener_off}`, gauge `agent_notes_group_orphans_pending` (no label; the sum over tenants of the orphans each tenant's latest run saw and did not revert; a lower bound while a pass is partial), WARN `agent_notes.group_reconcile_failed_notes` `{tenantId, failed, scanned}` when `failed > 0` and `agent_notes.group_reconcile_revert_failed` `{tenantId, error_kind}` (class only).

**G2-review findings closed.** (a) cross-tenant group id: `laws/memory-viewer-isolation.test.ts` action `foreignGroup` and the truth table (another tenant's group note carrying this tenant's group id). (b) real-resolver fail-closed: `laws/memory-group-lookup-fail-closed.test.ts` (real `AgentKeyResolver` over the real `createMemberGroups` bridge: throw, hang, malformed, non-array, over cap; principal, QueryContext and SQL parameter all empty; per-request revocation). (c) bypass of `viewerGroupsParam`: `laws/viewer-groups-param-scan.test.ts`. (d) mutation proof: `laws/db/viewer-predicate-mutations.test.ts` (12 mutants of the real predicate text, each killed or proven equivalent; the mapping of mutation to catching test is in its header). (e) derived intersection audience: `laws/belief-groups-evidence.test.ts` LL-C, `observe-notes.test.ts` "group beliefs (D6 intersection audience)", `laws/db/observations-belief-leak.test.ts` (unchanged, still green). A belief built from notes of a group its owner has since left keeps them: membership is not evidence, the audience is the group. (f) `Principal.groupIds` path and tool descriptions: above. (g) hygiene job: `reconcile-group-notes.test.ts`, the real job inside `memory-viewer-isolation`'s `revertGroup`, and the E2E.

**Not verified in G3.** No real-model run of group beliefs; no live agent client; no quiet-host p95 re-measure; the lifecycle laws `agent-notes-expiry-forget-retrieval`, `agent-notes-lifecycle-no-leak`, `agent-notes-share-forget-ordering` were NOT extended with a group visibility (their no-database world models only `private|org`); group notes are covered for expiry, forget-all and flips by `memory-viewer-isolation`'s `expire`/`forgetAll`/`flip` actions and the unit tests. The admin delete-confirmation note count (plan D8) is not built.
