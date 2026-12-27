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

Do shared-memory Phase 0 as written: list every retrieval, count, cursor, wiki, export and admin
path that needs the viewer; prove or disprove the RLS second-variable cost at 50k to 200k chunks
(OQ5); confirm nothing caches across viewers. Add the amendments the specs list. Output is spec
text, not code. Also trace the guard that keeps notes out of enrichment (not yet checked).
Add two checks the research raised: (a) is a note visible to `search` as soon as `remember` returns,
or only after async indexing? Document the answer in the tool descriptions (Hindsight and Cognee
both have this trap). (b) List every place a missing viewer could widen scope instead of narrowing it.

## Phase 1: visibility core

As shared-memory R1-R9: `visibility` and `owner_subject` on documents, server-injected viewer, SQL
predicate in every read port, RLS backstop, existing notes migrate to `org`. Ships behind a flag.
The leak law also covers: a missing or unresolvable viewer returns org rows only, never everything
(a known failure in mem0 wrappers); a cursor made for one viewer fails for another; two members in
the same tenant, with and without `share`, for every read surface. Admin delete without read (D6) is
our own design with no precedent in the sources, so it gets its own tests. The named deliverable is
the leak test: person B cannot find, fetch, count, page to, or reach by
`related`, wiki, export or a guessed ref, person A's private note.

## Phase 2: MCP write tools

`knowhow_remember`, `knowhow_share`, `knowhow_forget`, `knowhow_my_memories` (R16), authorised by a
`memory_write` capability on the member's own credential (OQ2, decided). A read-only credential
gets a structured tool error (`isError`) the model can act on. Mark `forget` destructive in the tool
annotations (clients treat annotations as hints only; verify the field names against the MCP schema
before writing them). `remember` is idempotent by key and its description says so. No tool deletes
in bulk without a confirm argument; do not ship a wildcard or proxy-style tool. Server-side secret
scan and the untrusted-data wording stay in the server, not only in the prompt. Reuse the agent-notes use case so the CLI and MCP produce the same stored
document; add a parity test. Tool descriptions state that new memories are private until shared.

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

## Exit for each phase

Spec amendment merged, requirement-to-test traceability table, an integration test against real
Postgres with RLS, an extension of `m30-agent-notes.e2e.test.ts`, and the feature flag stays off
until the phase 1 leak tests are green.
