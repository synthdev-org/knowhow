# Shared Memory — Technical PRD

**Status: proposed (2026-12-25), not decided.** Nothing here is built. It amends `spec-agent-notes.md`,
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

- Transcript capture or hooks that save sessions without an explicit call. Out of scope here; if
  wanted later it needs its own spec and a review queue (OQ6).
- Groups or teams smaller than the whole tenant (Phase 5, OQ3). v1 has two audiences: the author
  and the tenant.
- Letting an admin read another person's private note. Admins can delete, not read (D6).
- LLM extraction when a note is written (rejected in agent-notes D17 and unchanged: irreversible,
  unrecorded merges).
- Hosting a shared multi-tenant service. This spec is about visibility *inside* one tenant.
- Cross-tenant sharing of any kind.
- SSO or directory-based group mapping. That is an enterprise-plugin concern.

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
  `RemoveMember` already orders key revocation.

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
  write tools are registered only for a credential that carries `memory_write`, set at issue time
  and visible on the key screen. This keeps one credential for read and write. It relaxes
  agent-notes' two-way credential isolation (a notes key rejected on `/mcp`), which existed so a
  write-only key could not read the knowledge base; with one credential the least-privilege split
  becomes a capability choice (OQ2).
- D6. **Admins can delete, not read.** A private note's body is invisible to every other person,
  including a tenant admin, through every product surface. Operators with database access are
  outside the product's guarantee, and the tenant guide states that.
- D7. **Demotion is a normal edit.** `unshare` flips the same field; the next query excludes the
  note. No cached copy exists to recall, because results are not cached across viewers (checked in
  Phase 0, R8).
- D8. **Improvement is derived, never destructive.** A later job (Phase 4) may write an
  *observation* note that merges several notes on one subject, with `derived_from` refs to its
  sources. Sources are kept as written. An observation's visibility is the narrowest of its
  sources, so private notes never leak into a shared observation. This follows agent-notes D17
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
| `connector_push_inbox` | `connectors/runtime` | new `visibility` and `owner_subject` columns (same pattern as `scopes`) |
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

> Outstanding work from this spec is sequenced in `docs/plans/plan-agent-memory.md` (2026-12-27); that plan is the single source for order.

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
   mapping as an enterprise plugin.

## Verification status

Checked in this draft, against the repository on 2026-12-25: the agent-notes spec's goals, non-goals,
data-ownership table, credential and visibility text, open questions and comparison table; the
tenancy spec's RLS mechanism (`SET LOCAL app.tenant_id`, `rls-template.ts`); the identity spec's
`Principal { tenantId, accessLevel, subject }`; the architecture and testing rules.

**Not checked, stated as assumptions:** how many read paths exist and whether any caches across
viewers (Phase 0); RLS cost with a second variable (OQ5); that notes truly produce no propositions,
summaries, entities or conflicts when `INDEXING_*` enrichment flags are on (agent-notes G5 says zero
LLM cost, but the guard that keeps notes out of enrichment was not traced); how the wiki ingress
subject maps onto the viewer; the exact `app.subject` plumbing for background jobs.

## Open questions (owner decisions)

- **OQ1. Default visibility for MCP `remember`.** Applied: `private` (decided). Confirm that an
  agent saving "for the team" must pass `org` or call `share`.
- **OQ2. Credential for MCP writes. DECIDED 2026-12-25:** a `memory_write` capability on the
  member's own credential (D5), for convenience: one key for read and write. Rejected alternative:
  a separate write-only key that `/mcp` accepts for the memory tools only, which keeps a read-only
  credential incapable of writing if compromised. The cost accepted is the loss of agent-notes'
  rule that a notes key cannot read the knowledge base.
- **OQ3. What is a team?** Applied: the whole tenant in v1. Alternatives: map to `projects/`
  (but `projects/` has no member list), or a new `accounts/` group concept (Phase 5).
- **OQ4. LLM consolidation.** Phase 4 spends LLM tokens per tenant. Opt-in per tenant with a
  budget, or not built at all?
- **OQ5. RLS backstop.** If a second session variable proves too slow or too fragile for the
  dense scan, fall back to the SQL predicate plus the law test, and say so in the amendment.
- **OQ6. Automatic capture.** Applied: not in scope. If wanted, it needs a spec with a review
  queue (captured items are private and unreviewed until the owner shares them).
- **OQ7. Licensing.** Applied: visibility, consolidation and the write tools are in the open
  repo. Retention policy, audit export and directory-group mapping are enterprise candidates.
- **OQ8. Admin override.** Applied: delete without read (D6). Alternative: admin may read private
  notes for compliance. That would need a loud audit trail and probably an enterprise licence.

## Decision log

| Date | Decision |
|---|---|
| 2026-12-25 | OQ2 decided: capability on the member key (convenience over a separate write-only key). |
| 2026-12-25 | Spec proposed from the owner's direction: act as an individual memory bank shared with the team; private by default. Reverses agent-notes' "no private notes" and "no MCP write tool" defaults; keeps zero-LLM write, caps, tripwire, disputes. |
