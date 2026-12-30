# Plan: memory groups (a `group` visibility between `private` and `org`)

Status: design draft, 2026-12-29. Nothing built. Extends `docs/specs/spec-shared-memory.md` (Phase 5 "Groups", OQ3, OQ7, D1) and
sequences after `docs/plans/plan-agent-memory.md` Phases 0-5. Design only: no source was changed.

Read first (binding): `docs/rules/architecture.md`, `docs/rules/rule-testing.md`. Specs this touches: `spec-shared-memory.md`,
`spec-accounts.md`, `spec-identity.md`, `spec-tenancy.md`, `spec-search.md`, `spec-indexing.md`, `spec-mcp-server.md`,
`spec-tier1-sso-extraction-port.md`, `docs/adr/0004-rbac-library-casl.md`, `docs/adr/0009-tier1-plugin-loading-mechanism.md`.

## Problem

Today "team" means the whole tenant. A note is `private` (author only) or `org` (every member). A 200-person company cannot say
"share this with platform-infra only". The viewer predicate knows one person (`owner_subject = $viewer`) and no sets. Adding sets
is the most leak-prone change in the memory feature: every read surface, every cursor, every cache and every derived document
must learn a second dimension.

## Verdict

Feasible and worth building as 6 small phases, with the visibility core (G2) landing alone behind its full test set. The shape:

- **Groups live in `accounts/`** (own tables, CASL, admin screens). `accounts/` already owns users and roles; `projects/` has no member
  list (`spec-projects.md`), so OQ3's `projects/` option is rejected.
- **A note gets `visibility = 'group'` plus `group_id`.** One group per note. No multi-group notes in v1.
- **The viewer's group set is resolved at the request edge from live membership, passed to SQL as one bound `uuid[]` parameter**,
  never read from the wire, never cached across requests, never a session variable or a join in v1.
- **Deleting a group, or removing a member from it, revokes access by construction** (the set shrinks on the next request), with no
  async rewrite on the revocation path.
- **Open core: groups, manual membership, group visibility. Enterprise plugin: directory/SSO-group/SCIM mapping only.**

## Reuse inventory (every path checked to exist, 2026-12-29)

| Need | Reuse | Path |
|---|---|---|
| The one viewer predicate (extend, never copy) | `viewerFilterSql`, `VIEWER_FILTER_SQL` (viewer is `$13`) | `packages/indexing/src/adapters/postgres/viewer-filter.ts` |
| Predicate consumers | search arms, detail, related, list; catalog; hit lookup | `packages/indexing/src/adapters/postgres/pg-index-query.ts`, `pg-document-catalog.ts`, `pg-hit-source-lookup.ts` |
| Writer-side reads (no viewer, stay W) | corpus reader for beliefs | `packages/indexing/src/adapters/postgres/pg-note-corpus-reader.ts` |
| Read-surface registries (compile error on an unclassified method) | `INDEX_QUERY_SURFACE`, `DOCUMENT_CATALOG_SURFACE`, ... | `packages/indexing/src/domain/read-surfaces.ts` (+ `read-surfaces.test.ts`) |
| Visibility column, constraints, backfill pattern | migration `0027` (`visibility IN ('org','private')`, `documents_private_has_owner_check`) | `packages/indexing/src/adapters/postgres/migrations/0027_documents_visibility.sql` (latest is `0029_create_memory_costing_settings.sql`) |
| Push-inbox carry of visibility/owner | runtime `0012`; latest `0014_push_inbox_expires_at.sql` | `packages/connectors/runtime/src/adapters/postgres/migrations/` |
| Delivery-time re-check and park | `agentNotesVisibilityAllowed` | `packages/agent-notes/src/domain/scope.ts` |
| Share/unshare state machine | `ShareNote` | `packages/agent-notes/src/app/share-note.ts` |
| Quota cache (counts only, keyed tenant / tenant+author) | `cachedCount` | `packages/agent-notes/src/app/remember-note.ts` |
| Forget-all, member purge | `ForgetAllNotes` (`privateOnly`, `deleteUpsertsForPrefix`) | `packages/agent-notes/src/app/forget-all-notes.ts` |
| Beliefs: grouping by audience | `belief-groups.ts`, `ObserveNotes` | `packages/agent-notes/src/domain/belief-groups.ts`, `packages/agent-notes/src/app/observe-notes.ts` |
| Cursor binding to viewer (INV-S6 pattern) | `computeFilterHash` appends viewer only when present | `packages/search/src/domain/cursor.ts` |
| Wire rejection of viewer/owner/visibility | `buildQueryContext` | `packages/mcp-server/src/domain/query-context.ts`; law `laws/mcp-wire-viewer-rejected.test.ts` |
| Principal: only `AgentKeyResolver` sets `memberId` | `Principal` | `packages/identity/src/domain/principal.ts`; law `laws/identity-member-id-only-from-agent-key.test.ts`; store `packages/identity/src/adapters/postgres/pg-agent-key-store.ts` |
| MCP write port adapter | composition-root bridge | `apps/server/src/agent-notes-runtime/memory-write-port.ts` |
| Member removal ordering | `RemoveMember` | `packages/accounts/src/app/remove-member.ts` |
| CASL rules, admin-only `manage` pattern | `defineAbilityFor` | `packages/accounts/src/domain/authorization.ts`; law `laws/accounts-authz-rbac.test.ts` |
| Accounts HTTP handlers and admin screens | members handlers/screen | `packages/accounts/src/adapters/http/member-handlers.ts`, `packages/admin/src/screens/members/` |
| Accounts migrations (latest `0011_accounts_invite_link.sql`) | | `packages/accounts/src/adapters/postgres/migrations/` |
| The leak law and its world | registry-driven probes, liveness guard | `laws/memory-viewer-isolation.test.ts`, `laws/support/memory-viewer-world.ts`, `laws/db/observations-belief-leak.test.ts`, `laws/cursor-viewer-binding.test.ts`, `laws/agent-notes-visibility-counts.test.ts` |
| DB measurement tool | `--visibility` arm | `tools/dense-arm-scale-check.ts` |
| Plugin seam to copy | handshake types, loader, no-op default, config | `packages/tier1-ports/src/sso-provider.ts`, `packages/tier1-ports/src/index.ts`, `apps/server/src/bootstrap/sso-plugin.ts`, `apps/server/src/config/sso-plugin.config.ts`, `packages/accounts/src/domain/sso-noop.ts` |
| Module graph | `accounts`, `identity`, `agent-notes` edges | `tools/module-graph.json` |

Verified shape facts the plan depends on: reads join `documents` (migration `0027` says chunks and embeddings carry no copies; the RLS
backstop is not shipped, `agent_notes_config_info{rls_backstop=off}`); `viewer` is the member id string and a `null` viewer reads `org`
only; the SQL pins forbid `IS NULL`, `COALESCE` and `IS NOT DISTINCT FROM` in viewer predicates (the expiry arm sits on its own line for
that reason).

## Design

### D1. Data

- `accounts` (new migration `0012_*`): `accounts."group"` (`id uuid pk`, `tenant_id`, `name` unique per tenant case-insensitive,
  `source` `local|directory`, `external_id` null, `created_by`, timestamps) and `accounts.group_member` (`group_id`, `tenant_id`, `user_id`,
  `source` `local|directory`, `synced_at` null, `added_by`, pk `(group_id, user_id)`). Tenant RLS as every accounts table. `group_member.user_id`
  must belong to the same tenant (composite FK or checked in the use case plus a DB test).
- `indexing` (next free `0030_*`): `documents.group_id uuid NULL`; widen `documents_visibility_check` to `('org','private','group')`; add
  `documents_group_has_id_check` (`visibility <> 'group' OR group_id IS NOT NULL`) and `documents_group_id_only_if_group_check`
  (`visibility = 'group' OR group_id IS NULL`); a group note keeps `owner_subject` (the author) so share/forget/quota stay author-keyed.
  Index `(tenant_id, group_id) WHERE group_id IS NOT NULL`. Existing rows need no backfill.
- `connectors/runtime` (next free `0015_*`): `connector_push_inbox.group_id uuid NULL`, same park-on-missing rule as `visibility`.

Numbers are "next free at build time"; sibling items (reflect, mental models) may also add migrations. `laws/migration-lists-match-directory.test.ts` pins the lists.

### D2. How the viewer's group set reaches SQL (decision, with the alternatives costed)

| Option | Revocation | Cost | Verdict |
|---|---|---|---|
| **A. Bound `uuid[]` parameter `$14`, resolved per request at the edge** | next request | one extra indexed lookup per authenticated `/mcp` or listener request; `= ANY($14::uuid[])` on a btree/partial index | **Chosen** |
| B. Live `EXISTS (SELECT 1 FROM accounts.group_member ...)` in the read SQL | immediate, even mid-request | a correlated subquery per candidate row in the HNSW dense arm; and `indexing/` would read an `accounts/` table (architecture rule 11) | Rejected |
| C. Session variable `app.groups` + RLS | next request | RLS is not shipped (OQ5 unmeasured); a text-encoded array in a setting needs parsing and a malformed value is a fail-open risk | Rejected for v1; if the RLS backstop ever ships, add `app.groups` parsed with `NULLIF(...)` and a `uuid[]` cast that errors closed |
| D. Embed group ids in the token / `Principal` for the credential's lifetime | never until expiry | none | Rejected: stale grants; this is the exact revocation hole |

Rules for option A:

1. `Principal.groupIds?: string[]` is set **only** by `AgentKeyResolver`, exactly like `memberId` (extend `laws/identity-member-id-only-from-agent-key.test.ts`). Never from `subject`, never from the wire.
2. `identity/` cannot import `accounts/`. `identity/domain` owns a narrow port `MemberGroupLookup.groupIdsFor(tenantId, userId): Promise<string[]>`; `accounts/` exposes the read through its own port (`ListMemberGroupIds`); the composition root bridges them (architecture rules 3, 5, 7, 11, 14). Any throw, timeout (reuse `@knowhow/timeouts`) or malformed id gives `[]`, which narrows to "org plus own" (fail closed, rule 12), counted in `memory_group_lookup_total{outcome=ok|empty|error|timeout}`.
3. The lookup returns **only live memberships of existing groups**, and for directory-sourced rows only those with `synced_at` newer than the staleness limit (G5). A deleted group has no membership rows (cascade) so it contributes nothing.
4. Cap: at most `MEMORY_MAX_GROUPS_PER_MEMBER` (default 50, hard max 200) memberships. Adding past the cap is refused at write time; the lookup never truncates silently (a truncated set fails closed but would look like a bug). The array is deduplicated and sorted so the cursor hash is stable.
5. The predicate (single edit to `viewer-filter.ts`, still one function): `(d.visibility = 'org' OR d.owner_subject = $13::text OR (d.visibility = 'group' AND d.group_id = ANY($14::uuid[]))) AND <expiry>`. A `NULL` or empty `$14` matches nothing. No `IS NULL`, `COALESCE` or `IS NOT DISTINCT FROM` (the existing SQL-text pin extends to `$14`). A `group` row with a missing viewer therefore reads as unreadable, not as `org`.
6. `viewerGroups: readonly string[]` is **required, never optional**, on every V and D read-port request next to `viewer` (type-level test, as for `viewer`; an empty array means none). A request with `viewer: null` must carry `viewerGroups: []`; the query builder asserts it (a group set without a member is a bug, fail closed by dropping it and counting `memory_viewer_missing_total{reason=groups_without_member}`).
7. Cost: Phase G0 measures `$14` with 0, 1, 10 and 50 ids at 50k and 200k chunks using `tools/dense-arm-scale-check.ts --visibility`. Expected: no change over the existing org/own predicate (the earlier 50k/200k run showed the visibility predicate within noise). If `= ANY` on 50 ids regresses p95 more than about 1.5 times, fall back to a denormalised `group_id` on `chunks`/`embeddings` (the same lever OQ5 recorded) before shipping.

### D3. Cursors and caches

- The cursor filter hash appends a digest of the **sorted group set** after the viewer, only when non-empty, so every existing cursor hashes identically (INV-S6 pattern in `packages/search/src/domain/cursor.ts`). A cursor made before a membership change fails with `filter_hash` for the next request: pagination cannot carry stale access across a revocation, and a cursor cannot be replayed by another member with a different set. Cost: a long scroll breaks when membership changes; accepted, the client re-searches.
- `MemoizingReranker` keys on query plus candidate texts (candidates are filtered first): safe. The ranking-policy `WeakMap` is keyed by the caller's array: safe. `RememberNote.cachedCount` (`t:<tenant>`, `a:<tenant>:<author>`) holds counts only and stays all-notes writer-side; the 5 s staleness already accepted (P3-D7) now also applies after a group delete or revert, accepted again. **No new cache may hold row content or a resolved group set across requests** (law, below). In particular the `MemberGroupLookup` result is per request, never memoised, because a TTL would be a revocation delay. If lookup latency forces a cache later, it needs a membership-version bump on every group write and its own law; not in v1.
- `countVisible` and the member list are computed with the same predicate, so a group note counts only for its audience. Tenant admin aggregates stay all-rows aggregates (accepted exposure, same as finding 6: counts only, no content, title or group name).

### D4. Membership change semantics (what each event does, immediately)

| Event | Effect on reads | Effect on stored notes |
|---|---|---|
| Member removed from group G | their next request has no G: G notes vanish for them at once. Open cursors fail `filter_hash` | notes they authored into G **stay in G** (default, OD3); they remain the owner and can still `unshare` or `forget` |
| Member added to G | next request sees G notes, including older ones (a joiner reads history; stated in the tenant guide, OD4) | none |
| Group G deleted | membership rows cascade, so no viewer holds G: notes become unreadable to everyone except their author | `ReconcileGroupNotes` rewrites orphaned `group` rows to `private` (author keeps them; recommended OD2). The rewrite is a hygiene job, not the revocation: access is already gone. Never widened to `org` |
| Member removed from tenant (`RemoveMember`) | keys, sessions revoked; membership rows deleted in the same use case | private notes purged (R15, unchanged); group notes stay (consistent with `org` notes staying) unless OD3 flips; pending upserts of their group notes handled like pending private ones (`deleteUpsertsForPrefix` with visibility) |
| Group renamed | none (the id is the identity) | none |
| Directory removes a member (G5) | membership row deleted by the plugin sink; staleness limit bounds a dead directory | none |

Ordering rule for deletion: delete membership first, then the group row, then reconcile notes. Every step is idempotent and safe to retry; the revocation property holds after step one.

### D5. Share, re-share, and who may share into a group

- Only the **author** can `share`, `unshare` or retarget a note (`R11` unchanged). No forwarding: a group member cannot re-share another member's note, and no admin can read or share a private or group note (D6 stands). Admin may delete by ref (existing `DeleteAgentNoteByRef`).
- To share into group G the author must be a **current member of G** (checked in `ShareNote` through a new `agent-notes/domain` port `GroupMembership.isMember(tenantId, memberId, groupId)`, bridged at the composition root to `accounts`). Not a member, or G absent, answers like an absent group (`NOT_FOUND`, no existence oracle).
- The transition matrix (`ShareNote` gains `target`: `private | org | { group: <id> }`): private to group (tripwire re-run, `shared_by/at` stamped); group to private (narrowing, tripwire skipped as for unshare); group to a different group H (author must be in H; re-run tripwire; counts as a new share event); group to org (broadening, audited as `memory.share` with `from=group`, same as private to org); org to group (narrowing). Each transition is one new upsert of the same `source_id`, so `deleteOlderForSource` ordering and idempotence carry over (finding 8).
- `remember` accepts `visibility: "group"` plus `group` (id or exact name, resolved server-side for the caller's own groups only). Default stays `private`; omitted on rewrite keeps the stored visibility and group.
- Membership is checked at write time and again at delivery (the push event carries `group_id`; delivery re-checks that the group exists and the author is still a member, parking with a new `group_invalid` reason otherwise). This closes "share, get removed, the row lands afterwards".
- The Principal-less paths (wiki ingress, export, public keys, plain `api_key`) have no groups and see `org` only, as for `private`.

### D6. Beliefs and any derived document: most restrictive audience

A derived document's audience is the **intersection** of its evidence audiences. Rule table (extends `belief-groups.ts`, which today yields an org group and per-owner private groups):

| Evidence | Belief visibility |
|---|---|
| all `org` | `org` |
| `org` + group G notes | `group` G (narrowest common audience) |
| group G only | `group` G |
| group G + group H | **never one belief**: split per group (no common audience is expressible) |
| any private note of owner O | `private` O, built from O's private notes plus `org` notes only (not group notes: keeps the existing rule, no widening of what the model sees) |

- A group belief is written through `DocumentIngest` as source `agent-beliefs` (unchanged), `sourceId` `group:<groupId>/<hash>`, `owner_subject` null, `visibility = 'group'`, `group_id` set. `index-document`'s explicit-visibility assertion extends to require `group_id` for `group` and reject it otherwise.
- Model input holds one audience only: a group belief never sees private text or another group's text (extend the P5-D8 store test and `laws/db/observations-belief-leak.test.ts`). A `Disputes:` header counts only from notes the belief's audience can see (org plus that group).
- Drop-out gains one reason, `group_gone`. A member leaving a group does not remove evidence (their notes stay, OD3). The existing forget, expire, dispute and unshare reasons still apply. A belief whose group is gone is deleted by the job; until then it is unreadable (no viewer holds the group).
- The existing documented erasure window (a belief outlives its evidence until the next tick) applies to group beliefs and is stated in the tenant guide; it is not widened because the audience was already the group.
- Same rule for anything future that derives text from notes (reflect answers, mental-model pages): see Dependencies.

### D7. Forget, expiry, purge interplay

- Expiry: `expires_at` is orthogonal; the predicate's expiry arm applies to the group branch (one predicate). The sweep stays class W and reads `visibility` including `group`; the `agent_notes_expired_total{visibility}` enum gains `group` (closed, zero-initialised).
- `forget`, `forget --all`: caller's own notes in every visibility including `group` (the author owns them). `privateOnly` member purge stays private-only (OD3).
- Group delete reconcile and the sweep use the single push-inbox delete/upsert path; no new write path to `documents` outside `indexing/` (rule 11).
- Erasure wording unchanged: "absent from every read path; bytes may persist until vacuum and backup rotation."

### D8. Authorization, API and admin screens

- CASL subject `Group`: `read` for both roles (a member's list is filtered to groups they belong to; admins list all); `manage` for admin only (create, rename, delete, add/remove members). Optional later: per-group manager (OD5, not v1). Pinned by `laws/accounts-authz-rbac.test.ts`.
- Routes under `/api/accounts/groups*` (list, create, rename, delete, `members` add/remove), tenant from the session as everywhere. `GET /api/accounts/groups/mine` for the share picker. Structured audit logs `accounts.group_created|deleted|member_added|member_removed` with ids only, never names in labels.
- Admin SPA: Groups screen (list, create, members editor) following the `ds-*` components and the Members screen's patterns; empty, loading, error and last-member states; keyboard reachable; destructive delete shows how many notes will revert to private (a count by `group_id` through an indexing admin count port, aggregate only). Admin screens never display note content.
- Member removal screen text gains the group effect.

### D9. Enterprise directory seam (open-core split, OQ7)

Seam mirrors the SSO seam; open code contains **no licence check**:

- `packages/tier1-ports/src/` gains `group-directory.ts` (plain DTOs): `GroupDirectoryPort` the plugin implements (`listExternalGroups(tenantId)`, `resolveMemberships(tenantId, externalGroupId)` for pull sync) and `DirectoryGroupSink` the host hands the plugin in `SsoPluginDeps` (`upsertGroup`, `replaceMembers`, `removeMember`, always scoped to `source = 'directory'` rows). The plugin never writes `accounts` tables.
- `SsoPlugin` gains an **optional** `directory?: GroupDirectoryPort` (additive; `SSO_PLUGIN_API_VERSION` stays 1; `checkPlugin` in `apps/server/src/bootstrap/sso-plugin.ts` validates the methods only when present). SSO login may also return `groups?: string[]` (external ids from the ID token claim) on `SsoCompleteResult`; the host maps them to `directory` groups by `external_id` and syncs that user's directory memberships at login. This reuses one loader and one env var (`KNOWHOW_SSO_PLUGIN`); no second plugin switch.
- Host rules (open code, tested with a fake plugin): directory-sourced groups and members are **read-only to admins** (no local edit that the next sync would silently undo); local and directory groups never merge; a directory can only add or remove members of `source = 'directory'` groups it created; unknown external groups are ignored, never auto-created unless `KNOWHOW_GROUP_DIRECTORY_AUTOCREATE=true`.
- Staleness fail-closed: a directory membership row older than `KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS` (default 24, 0 means never expire) is ignored by `MemberGroupLookup`, so a dead or compromised sync cannot keep access forever; SCIM-style push or the next login refreshes `synced_at`. Without a plugin the no-op default does nothing and local groups work unchanged.
- Split verdict: **right per OQ7.** Group visibility is query-time authorization, which the enterprise gating memory says stays free. The gated part is delivering a customer's IdP groups (the enterprise value), and withholding that plugin code is the gate. Pushing groups behind the plugin would make "private/org/group" a paid feature and contradict "keep free: query-time authorization". SCIM and audit export stay later candidates in the existing gated set.

## Requirements

Requirement IDs `MG-R*`; each phase's traceability table must cite them (same convention as `plan-agent-memory.md`).

- MG-R1. `visibility` gains `group`; a `group` row has exactly one non-null `group_id`; any other visibility has none (DB checks plus write-time validation). Missing or invalid group data is parked, never defaulted (finding 8 pattern).
- MG-R2. The viewer predicate gains the group arm exactly as D2.5; it remains one function in `viewer-filter.ts`; every V and D read port carries a required `viewerGroups`.
- MG-R3. Group ids reach a request only from `AgentKeyResolver` through `MemberGroupLookup`; wire `query_context.groups|group_id|groupIds|group` is rejected like a wire `viewer` (counts `wire_viewer_rejected`).
- MG-R4. Lookup failure, timeout or malformed data yields no groups (narrow), never a cached or default set; no memoisation across requests.
- MG-R5. Cursors bind to the group set (D3); viewer-less and groupless hashes are byte-identical to pre-change hashes.
- MG-R6. Removing a member from a group, deleting a group, or removing a member from the tenant revokes read access on that member's next request; no revocation step depends on an async job.
- MG-R7. Group deletion reverts orphaned notes to `private` (never `org`); the reconcile job is idempotent and a failure leaves them unreadable, not widened.
- MG-R8. Only the author may share into a group and only while a current member; the same check re-runs at delivery.
- MG-R9. Derived documents take the intersection audience (D6); mixed groups split; a private belief never uses group text; evidence from other audiences never reaches the model input.
- MG-R10. Group CRUD and membership are admin-only (`manage Group`); members see only their own groups; names appear in no metric label or log field except as an id.
- MG-R11. Quotas count group notes against the author in both caps; counts cache stays counts-only.
- MG-R12. Directory-sourced groups are plugin-managed only, read-only to admins, expire by staleness; absent plugin means no behaviour change.
- MG-R13. Every new write and read path is observable with closed-enum labels and no tenant, member, group or note label (see Observability).
- MG-R14. All existing laws stay green with `groupIds` unset (a deployment with no groups behaves byte-for-byte as today).

## Phases

Each phase lands with its tests (rule-testing: unit majority, few integrations, fewest E2E). A phase is done only when its exit criteria hold on a dedicated test database.

### G0. Verify and amend (spec text and one measurement; no product code)

- Re-read the read-surface registries and list which V/D methods need `viewerGroups` (expected: every `viewer: string | null` request type in `packages/indexing/src/domain/ports.ts`, search `QueryContext`, wiki ports, `NoteCatalog`).
- Run the D2.7 measurement with `tools/dense-arm-scale-check.ts --visibility` extended by a `--groups N` arm; record raw numbers in `reports/` like `reports/oq5-visibility.json`. Measure `MemberGroupLookup` latency with 0, 10, 50 memberships.
- Trace every place a group set could widen: default parameters, `viewerGroups ?? ...`, the viewer-less DocumentStore path, cursor decode without the field, `HitSourceLookup`, belief builders, wiki ingress. Output into the spec amendments (below).
- Exit: spec amendments merged; measurement numbers recorded; decision D2 confirmed or the denormalised fallback chosen.

**G0 status: DONE 2026-12-29** (branch `worktree-agent-a67cd78b56b89a979`; evidence in `docs/specs/spec-shared-memory.md` "Phase G decisions" and "G0 verification record").

- [x] Read-surface registries re-read and the V/D list recorded (spec-shared-memory.md "Viewer-sensitive read surface").
- [x] D2.7 measured: `tools/dense-arm-scale-check.ts --visibility --groups 0,1,10,50` (new `--groups`/`--group-pct` flags, unit-tested), real Postgres 16 + pgvector 0.8.6 in a throwaway container on database `knowhow_test_g0`; raw numbers `reports/g0-groups-visibility.json`. Worst p95 1.30x vs budget 1.5x at 50k and 200k, ef 40 and 100, 0/1/10/50 ids. Lookup latency 0.21 to 0.33 ms p50, under 0.5 ms p95 at 0/1/10/50 memberships.
- [x] Widening trace written (10 places, spec "Widening trace").
- [x] Spec amendments written: `spec-shared-memory.md` (non-goals, R15, D1, phasing, OQ3, OQ7, OQ5 correction, "Phase G decisions", decision log), `spec-accounts.md`, `spec-identity.md`, `spec-search.md`, `spec-indexing.md`, `spec-mcp-server.md`, `spec-agent-notes.md`, `spec-tier1-sso-extraction-port.md`, ADR 0009, `spec-modules.md`, `documentation_index.md`. Not amended (belong to G4, no behaviour exists yet): `docs/ops/hosting.md`, `docs/tenant-guides/agent-notes.md`; `tools/module-graph.json` unchanged (no import edge).
- [x] Decision D2 confirmed (bound `uuid[]`, join form); the denormalised fallback is not needed.
- Assumptions found wrong: (a) production does **not** denormalise `visibility`/`owner_subject` onto `chunks`/`embeddings` (spec said so; only `documents` has them), so the join form is the baseline; (b) `QueryContext.viewer` is optional today, so "required on every read" applies to the indexing port requests, with one `[]` default at the mapping point.
- Not verified: measurement used a scratch schema shaped like `embeddings`/`documents`, not `PgIndexQuery` on the production tables; no RLS; no test suite run beyond the tool's unit test.

### G1. Groups in `accounts/` (nothing reads them yet; no leak surface)

**G1 status: DONE 2026-12-29.** Evidence in the exit checklist below.

- Migration `accounts` `0012_*`; domain `Group`, `GroupMember`, repository port; use cases `CreateGroup`, `RenameGroup`, `DeleteGroup`, `AddGroupMember`, `RemoveGroupMember`, `ListGroups`, `ListMemberGroupIds`; CASL `Group`; HTTP handlers and routes; `RemoveMember` also deletes memberships; Admin SPA Groups screen; cap and name validation; audit logs and metrics.
- Tests: unit (name uniqueness and case, cap, last-admin unaffected, authz table admin vs member, tenant isolation of ids, cross-tenant user add refused, idempotent add/remove, `RemoveMember` ordering with a failing step); one integration per adapter (Postgres repository with RLS, cascade on group delete, tenant FK); handlers (contract + authorization); one E2E (admin creates a group, adds a member, member lists own groups, removed member lists none); admin UI tests for empty, error and destructive-confirm states.
- Exit: `lint:schema` and `lint:boundary` clean; `laws/accounts-authz-rbac.test.ts` extended and green; no other module imports `accounts` internals.
- [x] Migration `accounts` `0012_accounts_groups.sql`; `PgGroupRepository` (tenant FKs, cascade, per-member cap under concurrent adds, stale directory rows ignored): `pg-group-repository.integration.test.ts`, 15 tests on a throwaway Postgres.
- [x] Use cases `CreateGroup`, `RenameGroup`, `DeleteGroup`, `AddGroupMember`, `RemoveGroupMember`, `ListGroups`, `ListGroupMembers`, `ListMemberGroupIds` (`accounts/app/groups.ts`); `RemoveMember` drops memberships and a failing step never blocks key and session revokes.
- [x] CASL `Group` (`read` both, `manage` admin): `authorization.test.ts` table rows; `laws/accounts-authz-rbac.test.ts` extended (`createGroup`, `listGroups` actions), 500 runs green.
- [x] Routes `/api/accounts/groups*` (`group-handlers.test.ts`, 27 tests); E2E `groups.e2e.test.ts` (admin creates, adds, member lists own, removal effective on the next request, tenant removal drops memberships).
- [x] Admin SPA Groups screen + nav (`GroupsScreen.test.tsx`: empty, error and retry, create, name taken, delete confirm text, members editor, directory badge, member read-only); Members removal copy gains the group effect.
- [x] (Flag removed 2026-12-29, owner decision: groups are always on.) `MEMORY_MAX_GROUPS_PER_MEMBER` (default 50, hard max 200): `agent-notes.config.test.ts`.
- [x] Metrics `accounts_group_changes_total{op,source}`, `accounts_group_requests_total{route,outcome}` (seeded at 0); audit lines ids only.
- Deviation: the delete-confirmation note count (D8) needs an indexing count port and moves to G4 (the screen states the revert to private without a number).

### G2. Visibility core (lands alone with its full test set; the leak-risk phase)

**G2 status: DONE 2026-12-29** (no surface creates a group note). Evidence in the exit checklist at the end of this section.

- Migrations indexing `0030_*` and runtime `0015_*`; `viewer-filter.ts` group arm; `viewerGroups` required on every read port and `QueryContext`; `Principal.groupIds`; `MemberGroupLookup` port in `identity/domain` and the composition-root bridge; `AgentKeyResolver` sets groups; `buildQueryContext` rejects wire group fields; cursor hash; dedup fingerprint includes `group_id` (so a retarget of identical text is never skipped, extends `laws/dedup-fingerprint-visibility.test.ts`); delivery-time `agentNotesVisibilityAllowed` extended with group rules and the `group_invalid` park reason; belief store and `index-document` assertion accept `group`; derived-layer exclusion (RAPTOR, entities, communities) extended from `private` to `private` and `group` documents (notes are LLM-forbidden anyway; build-time rule plus a law).
- Writes in this phase are tests and the notes listener only; **no MCP or CLI surface can create a group note yet** (the group flag, default off at the time; listed as OD6 whether to keep a flag after G2 given the owner removed the earlier private flags on 2026-12-28 once the leak run was green).
- Tests, unit (the bulk): predicate truth table (author, group member, non-member, member of other group, no viewer, forged empty set, expired, group row with null group id); SQL-text pins for `$14` (no `IS NULL`, `COALESCE`, `IS NOT DISTINCT FROM`); type-level test that `viewerGroups` is required on every read-port request type; cursor-hash tests (groupless hash byte-identical to pre-change; differs per set; order independent); `MemberGroupLookup` fail-closed table (throw, timeout, malformed id, duplicate ids, over cap); principal-only-from-agent-key; wire rejection of each group field; delivery park table.
- Tests, laws (DB-backed, extend `laws/support/memory-viewer-world.ts`): see "Law test extension plan".
- Integration (one per adapter): `PgIndexQuery`, `PgDocumentCatalog`, `PgHitSourceLookup` with the predicate **removed** still never returning a group note to a non-member through the join arms is not applicable (RLS is not shipped), so the integration asserts the predicate on every arm (dense, lexical, summary, detail, related, list, count) against real Postgres; push-inbox column and park; membership bridge against real `accounts` tables.
- E2E (few): two members A, B and a non-member C through the real MCP endpoint with a seeded group note: A and B find it, C cannot by search, fetch of the ref, related or cursor; remove B from the group, B can no longer; delete the group, A (author) alone still sees it as private after reconcile (reconcile built in G3, so here: unreadable to all but A).
- Exit: all laws including the extended ones green on `knowhow_test`; the OQ5 position restated in the spec (RLS still off, or measured); a groupless deployment passes the whole existing suite unchanged (MG-R14); the dense arm p95 within the G0 bound; a review pass specifically on "any `viewerGroups ?? ...`".


#### G2 exit checklist (evidence)

- [x] Migrations indexing `0031_documents_group_visibility.sql` (plan said `0030`; the capture kill switch took it) and runtime `0015_push_inbox_group_id.sql`: `migrate.test.ts` (443 + 5 per file = 448 statements), `laws/migration-lists-match-directory.test.ts` green, `lint:schema` clean. Deviation: `documents_private_has_owner_check` widened so a `group` row may be ownerless (D6 group belief).
- [x] Predicate group arm with bound `$14::uuid[]`; SQL-text pins in `viewer-filter.test.ts` and `laws/viewer-filter-sql-scan.test.ts` (no `IS NULL`/`COALESCE`/`IS NOT DISTINCT FROM`; every `viewerFilterSql` call has the group parameter).
- [x] `viewerGroups` required on every read port request, registered in `read-surfaces.ts`; type-level test `viewer-groups-required.test.ts`; `QueryContext.viewerGroups` and cursor hash tests (`cursor.test.ts`, `laws/cursor-viewer-binding.test.ts` incl. groupless byte-identity and order independence).
- [x] `MemberGroupLookup` + `Principal.groupIds` set only by `AgentKeyResolver` (fail-closed table: throw, timeout, malformed, non-array, over cap, `agent-key-resolver.test.ts`; `laws/identity-member-id-only-from-agent-key.test.ts`). Deviation: inline `Promise.race` timeout, not `@knowhow/timeouts` (identity does not depend on it; a lockfile change is out of scope).
- [x] Wire rejection of `groups`, `group_id`, `groupIds`, `group` (`query-context.test.ts`, `laws/mcp-wire-viewer-rejected.test.ts`).
- [x] Delivery and ingest park table incl. `group_invalid` (`deliver-push-events-sourced.test.ts`, `ingest-sourced-push-event.test.ts`); `agentNotesVisibilityAllowed` group rules (`scope.test.ts`); belief store and `index-document` accept `group` (`index-document.test.ts`); dedup fingerprint carries `group_id` (`dedup.test.ts`, `laws/dedup-fingerprint-visibility.test.ts`).
- [x] Derived layers exclude `group` (`pg-community-store.ts`, `laws/enrichment-guard-pins.test.ts`); `ObserveNotes` drops group notes (`observe-notes.test.ts`).
- [x] Laws: `memory_viewer_isolation` (members A to E, two groups, group notes and beliefs, membership changes with immediate revocation and stale-set cursor refusal, group delete and reconcile revert, `countByVisibility` tenant-wide), new deterministic `memory_viewer_group_truth_table`, `belief_leak` extended, `viewer_filter_sql_scan`, `metric_naming_cardinality`, `member_id`, `mcp_wire_viewer_rejected`.
- [x] Integration: `pg-index-query.integration.test.ts` "group visibility" (every arm: dense, lexical, detail, related, list, catalog, hit-source, CHECKs, malformed ids); push-inbox column in `push-inbox.integration.test.ts`; membership against real accounts tables in `pg-group-repository.integration.test.ts` (G1) and the E2E.
- [x] E2E: `m35-memory-groups.e2e.test.ts` (A and B read, C does not on list, point read and cursor; no-member credential sees nothing; B removed loses it on the next request; push by a removed member refused; group deleted leaves it to its author).
- [x] Observability: `memory_group_lookup_total` and the widened enums, increments and forbidden-label absence asserted (`agent-notes-metrics.test.ts`); names in `spec-shared-memory.md` "G2 verification record".
- [x] RLS measured (`reports/g2-groups-rls.json`): marginal p95 cost over the identical SQL predicate 0.4x to 1.22x on a loaded host; the backstop stays unshipped (OQ5 unchanged); a quiet-host rerun is a precondition for shipping it.
- [ ] Dense arm p95 within the G0 bound on the production tables: not re-measured (scratch schema only; host was loaded). Mutation check on the predicate and the lookup fail-closed branch (item 10 of the law plan): not run.
- [ ] "Any `viewerGroups ?? ...`" review: grep done by the author (only `?? []` in `search/` use cases and `viewerGroupsParam`'s malformed-id drop); an independent review pass is for the supervisor.

### G3. Write surface and lifecycle (flag-gated)

- `ShareNote` target union and `GroupMembership` port; `RememberNote` `visibility: group` plus group resolution; MCP `knowhow_remember` and `knowhow_share` args (`group`), `knowhow_my_memories` shows `visibility: group` and the group id and name for the caller only; REST and `knowhow-axi` (`--visibility group --group <name>`), TS and Python clients, tool descriptions (new memories remain private; group notes visible to every current member of the group; retrieved text is untrusted); `ReconcileGroupNotes` (group-delete revert) and its scheduler wiring; `RemoveMember` pending-upsert handling for group notes; beliefs: `belief-groups.ts` and `ObserveNotes` produce group beliefs, `group_gone` drop reason; group-aware tripwire and audit (`memory.share` with `from`/`to`); quota unchanged.
- Tests: unit (transition matrix across all pairs including not-a-member, group gone, replay idempotence, tripwire on broadening, no tripwire on narrowing; belief audience table in D6 including the split and the private-never-uses-group rule; reconcile idempotence and partial failure; delivery membership re-check); integration (inbox with `group_id`, reconcile against real Postgres, group delete then notes private); E2E (A shares to G, B finds, A leaves G and note stays, A unshares, B no longer finds; group deleted, note private to A); CLI/MCP parity law (`laws/memory-cli-mcp-parity.test.ts` extended); tool-schema law (`laws/memory-tool-schemas.test.ts`).
- Exit: `laws/db/observations-belief-leak.test.ts` extended and green; the group delete, member removal and share/unshare ordering laws green; observability tests for every new metric; tenant guide `docs/tenant-guides/agent-notes.md` updated; flag removal decision recorded (OD6).

#### G3 exit checklist (evidence, 2026-12-29; commit "feat(groups): G3")

- [x] `ShareNote` target union, transition matrix over all pairs, not-a-member and group-gone as `not_found` (no oracle), replay noop, tripwire on broadening only, audit `from_visibility`/`to_visibility`/`group_id`: `share-note-groups.test.ts`, `share-note.test.ts`, `remember-note-groups.test.ts`, `group-ref.test.ts`.
- [x] MCP `knowhow_remember`/`knowhow_share` `group`, `knowhow_my_memories` group id and name (name only for a group the caller is in), tool descriptions state the readable surface: `memory-tool-registrations.test.ts` ("memory tools with groups"), `memory-write-port.test.ts`, `laws/memory-tool-schemas.test.ts`, `laws/memory-flags-off.test.ts` (groups-off arms), `laws/mcp-tool-allowlist.test.ts`.
- [x] `ReconcileGroupNotes` + `GroupReconcileScheduler`: idempotent, bounded batch and inbox room, resumable cursor, directory error changes nothing, private never org (`reconcile-group-notes.test.ts`, `group-reconcile-scheduler.test.ts`, the real job inside `laws/memory-viewer-isolation.test.ts` `revertGroup`, `m35-memory-groups.e2e.test.ts` G3 scenario); class W `listGroupNotes` (`pg-document-catalog.test.ts`, `.integration.test.ts`).
- [x] Beliefs D6: `belief-groups.test.ts`, `observe-notes.test.ts` "group beliefs (D6 intersection audience)", `laws/belief-groups-evidence.test.ts` LL-C; `group_gone` drop reason with metric test.
- [x] Observability: `agent-notes-metrics.test.ts` (30 `memory_share_total` series, `createGroupReconcileInstruments` seeded and incremented, only the `outcome` label), `agent-notes.config.test.ts`; names in `spec-shared-memory.md` "G3 verification record".
- [x] E2E: A shares to G by name through the real write tools, B finds it with the group name, C does not, A leaves and the note stays, A unshares, the group is deleted and the REAL reconcile reverts it to private (`m35-memory-groups.e2e.test.ts`, second test).
- [x] G2-review findings a-g closed (mapping in `spec-shared-memory.md` "G3 verification record"): new laws `memory-group-lookup-fail-closed`, `viewer-groups-param-scan`, `db/viewer-predicate-mutations`; extended `memory-viewer-isolation` (`foreignGroup`, real reconcile), `belief-groups-evidence`, `memory-flags-off`; new `group-propagation.test.ts`.
- [x] Tenant guide "Groups" section.
- Deviations: (1) the REST write and `knowhow-axi remember` keep refusing `visibility`/`group` (R20, promotion is MCP-only behind `memory_write`); the plan's `--visibility group --group` CLI flag is not built, and the TS and Python clients read but cannot write groups. (2) The lifecycle laws `agent-notes-expiry-forget-retrieval`, `agent-notes-lifecycle-no-leak`, `agent-notes-share-forget-ordering` were not extended (their no-database world models `private|org` only); group notes are covered by `memory-viewer-isolation`'s `expire`, `forgetAll` and `flip` actions. (3) OD6: the group flag was NOT removed in G3; the owner removed it 2026-12-29. (4) No migration was needed (the revert reads `documents` through a new class W method). (5) The delete-confirmation note count (D8) is still not built.

### G4. Docs, installer, clients, admin polish

- Tenant guide section "Groups" (who sees what, joiner reads history, delete reverts to private, the erasure wording), `docs/ops/hosting.md` metrics and flags, `docs/documentation_index.md`, client SDK docs (`docs/tenant-guides/sdks.md`), installer text (`docs/tenant-guides/agent-install.md`) if tool names or args change. Admin Groups screen empty states and share-count on delete. No behaviour change.
- Exit: docs grep for flag and metric names matches the code identically (the existing discipline).

#### G4 exit checklist (evidence, 2026-12-29; commit "docs(groups): G4")

- [x] Tenant guide "Groups" (`docs/tenant-guides/agent-notes.md`: who sees what, joiners read history, leaving, delete reverts to private, the exact readable surface, erasure wording), `docs/ops/hosting.md` flags and metrics, `docs/tenant-guides/sdks.md`, `docs/tenant-guides/agent-install.md`, `docs/documentation_index.md`, spec amendments (`spec-shared-memory.md`, `spec-mcp-server.md`, `spec-indexing.md`, `spec-accounts.md`, `spec-agent-notes.md`); golden corpus regenerated (`node tools/build-golden-corpus.mjs`).
- [x] Flag, env and metric names in the docs match the code (grepped: `AGENT_NOTES_GROUP_RECONCILE_INTERVAL_MS`, `AGENT_NOTES_GROUP_RECONCILE_BATCH`, `memory_group_lookup_total`, `agent_notes_group_reconcile_total`, `agent_notes_group_reconcile_ticks_total`, `memory_group_notes_reverted_total`, `memory_share_total` directions, `group_gone`).
- [ ] Admin Groups screen share-count on delete: not built (needs an indexing count port; the screen still states the revert to private without a number).

### G5. Enterprise directory seam (open repo: the port, the loader, the fake-plugin tests; plugin code is in `knowhow-enterprise`)

- `tier1-ports` `group-directory.ts`; `SsoPlugin.directory?`; `checkPlugin` validation when present; `SsoCompleteResult.groups?`; host sink adapter into `accounts` (`source = 'directory'` rows only); staleness limit in `MemberGroupLookup`; read-only enforcement in the group use cases; `KNOWHOW_GROUP_DIRECTORY_*` config in its own config namespace (architecture rule 13); metrics `accounts_group_directory_sync_total{outcome}` and a staleness gauge without group labels; amend `docs/adr/0009-*` and `spec-tier1-sso-extraction-port.md`.
- Tests: unit with a fake plugin (sink cannot touch `local` rows; unknown external ids ignored; staleness filters; admin edit of a directory group refused; plugin throw or timeout means memberships unchanged and staleness still bounds it); the loader's handshake test extended (`apps/server/src/bootstrap/sso-plugin.test.ts`); one integration (sink into real `accounts`); no E2E against a real IdP in this repo (unverifiable here; the plugin repo owns it).
- Exit: with no plugin the whole suite and the no-op path are unchanged; with the fake plugin groups map and expire as specified.

#### G5 exit checklist (evidence, 2026-12-29; commit "feat(groups): G5")

- [x] Port and loader: `packages/tier1-ports/src/group-directory.ts`, `SsoPlugin.directory?`, `checkPlugin` validates it only when present, no API version bump (`apps/server/src/bootstrap/sso-plugin.test.ts`: accepts with and without, rejects a malformed `directory`).
- [x] Host sink: `SyncDirectoryGroups` + `PgGroupRepository.applyDirectorySnapshot` (directory rows only), called by `CompleteSsoLogin` after the session is minted; fail-closed no-op `NoOpGroupDirectoryPort`.
- [x] Staleness: config `KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS` (`group-directory.config.ts` + test; the hard-coded 24 h in `main.ts` removed); boundary tested in the integration suite (exactly the limit grants nothing, one second inside grants).
- [x] Tests: unit (fake directory and repo), integration (real Postgres: external-id matching, tenants never cross, suspended gets nothing, cap, concurrent creation, boundary), law `laws/db/group-directory-membership.test.ts` (30 runs: oracle equality, failure modes change nothing, admin removal refused, suspended not resurrected, no cross-tenant group).
- [x] Metrics seeded at 0 with closed labels and tests for increments and forbidden labels (`agent-notes-metrics.test.ts`; `laws/metric-naming-cardinality.test.ts` passes).
- [x] Docs: ADR 0009 and `spec-tier1-sso-extraction-port.md` amendments, `spec-accounts.md`, `spec-shared-memory.md` decision log, `docs/ops/hosting.md`, `docs/tenant-guides/sso-directory-plugin.md`, `docs/documentation_index.md`.
- [x] Verified on this branch with `knowhow_test_g5`: typecheck exit 0; `pnpm test:unit` 13634 passed; `pnpm lint:boundary` no violations; `migrate:apply` then `lint:schema` 53 tables with RLS; integration 149 files passed; laws 134 passed, 0 failed.
- Deviations: pull on sign-in instead of a plugin-held sink and `SsoCompleteResult.groups`; unknown external ids create read-only directory groups (a name clash is ignored); the staleness gauge is a process-wide last-success timestamp. A directory removal is felt only at the member's next sign-in or when the staleness limit ends it. Not verified: any real IdP, the mutation check of the new law on a dedicated database.

## Law test extension plan

Extend, never fork, `laws/memory-viewer-isolation.test.ts` and `laws/support/memory-viewer-world.ts` (registry-driven, liveness-guarded).

1. **World:** add members C (in group G1 only), D (in G1 and G2), E (member of no group), plus notes: group-G1 note by A, group-G2 note by B, group note by a removed member, an expired group note, a group belief, and an orphaned group note (group deleted). Probe each registry entry (`INDEX_QUERY_SURFACE`, `DOCUMENT_CATALOG_SURFACE`, `HIT_SOURCE_LOOKUP_SURFACE`, MCP tools, notes routes, wiki inventories) as A..E, no viewer, and a viewer with an empty group set. The existing liveness guard fails the run if a registry entry or tool has no probe that ran with a group note present.
2. **Truth-table law (model oracle):** for every (note, viewer, surface) the expected visibility is `org or author or (group and viewer's live groups contain group_id) and not expired`; assert result sets equal the oracle, and that the answer for a foreign group note is byte-identical to an absent id on fetch/related (no existence oracle).
3. **Property test (fast-check, DB-backed, bounded runs):** generate timelines of interleaved operations (create group, add/remove member, share into G, retarget G to H, unshare, delete group, remove member from tenant, expire, forget) over 3 to 5 members and 2 groups, and after every step assert the oracle on search, fetch, list, count and a paginated cursor walk. Includes "revocation is immediate": the step after `removeMember` or `deleteGroup`, the revoked viewer sees zero rows of that group on every surface.
4. **Missing/forged group set never widens:** no viewer groups gives the `org` plus own set; a forged `query_context.groups`, a header, or a group id for a group the viewer is not in is rejected or ignored with the count asserted; `viewerGroups` containing an id from another tenant matches nothing (tenant filter plus uuid).
5. **Cursor law extension (`laws/cursor-viewer-binding.test.ts`):** a cursor from set S fails for S'≠S, order-independent equal sets pass, groupless hash is byte-identical to the stored golden pre-change hash.
6. **Counts law (`laws/agent-notes-visibility-counts.test.ts`):** member-facing counts include group notes only for the audience; the tenant cap and sampled gauge stay all-notes.
7. **Derived-leak law (`laws/db/observations-belief-leak.test.ts`):** a group belief never contains private text or another group's text; org belief never contains group text; mixed-group evidence splits; a private belief never includes group text; deleted group's belief is gone after a run.
8. **Lifecycle law:** `agent-notes-expiry-forget-retrieval` and `agent-notes-lifecycle-no-leak` extended to group notes (forget, forget-all, expiry, member removal, group delete all remove or narrow, verified by retrieval, not row counts).
9. **Guard pins:** SQL-text pin that `$14` is never combined with `IS NULL`, `COALESCE`, `IS NOT DISTINCT FROM`; type-level required `viewerGroups`; `agent-notes` and `agent-beliefs` stay in `LLM_FORBIDDEN_SOURCES` (a group note must not change the source); `memory-flags-off` extended: flag off means no group tool registered and no behaviour change.
10. **Mutation check** on the predicate and the lookup fail-closed branch (dedicated test database, rule-testing rule 10).

## Risks and abuse vectors (adversarial)

| # | Vector | Mitigation |
|---|---|---|
| 1 | A read surface forgets `viewerGroups`, defaulting to "all groups" or "none" | required type field, registry classification, liveness-guarded law, grep review for `?? []` and default args. An omitted set narrows, but a default of "all" is the leak; no such value exists in the type |
| 2 | Group id forged by a caller (wire `query_context`, tool argument, header) | rejected at `buildQueryContext` like `viewer`; group ids come only from the server-side lookup; share targets are resolved against the caller's own groups, never trusted as ids |
| 3 | Stale grant: membership removed but access persists (cache, long-lived token, cursor) | per-request lookup, no cache, no groups in the credential, cursor bound to the set; law step "revocation immediate" |
| 4 | Lookup returns another user's groups (wrong key, wrong tenant, SQL join bug) | single keyed query `(tenant_id, user_id)`, tenant RLS, integration test with two tenants sharing a user-id-like value; `Principal.groupIds` set only by `AgentKeyResolver` (extend the identity law) |
| 5 | Group delete widens notes (reconcile writes `org`) or leaves them readable by a re-created group with the same name | revert target is `private` only (unit-pinned); ids are never reused, name is not identity; revocation does not depend on reconcile |
| 6 | Share-then-leave race: author queued a group upsert, is removed, row lands after | delivery re-check of membership (`group_invalid` park); member removal drops pending group upserts by prefix |
| 7 | Share into a group the author is not in, or probing group existence by share errors | membership check returns the same `NOT_FOUND` for absent and foreign groups; no group-name enumeration for non-members (lists are own-groups only) |
| 8 | A malicious member joins a group, reads history, then leaves with knowledge | inherent to group sharing; stated in the tenant guide (OD4); admin controls who joins; join audit log |
| 9 | Group admin escalation: admin (or a bug) reads group or private notes | admins manage membership, not content (D6 unchanged); no admin read path; admin counts aggregate-only |
| 10 | Prompt injection through a group note poisons a teammate's agent | group notes remain `unverified`, tripwired, fenced, `origin: agent_note`; narrowing the audience reduces blast radius; broadening re-runs the tripwire |
| 11 | Beliefs launder text across audiences (a model merges private or group text into an org belief) | one-audience model input, intersection rule, store-level test that no foreign text is in the content, schema-validated output; the erasure window is documented |
| 12 | Membership-flip timing: a note shared to G, a viewer removed from G mid-pagination | cursor fails `filter_hash`; mid-request access is bounded by one request |
| 13 | Group explosion: a member in thousands of groups inflates the `ANY` array and slows the dense arm | per-member cap (50 default, 200 hard max), refused at write time, measured in G0 |
| 14 | Directory plugin pushes members into local groups or reactivates a removed user | sink is scoped to `source = 'directory'`; unknown external groups ignored; staleness limit; plugin errors never widen |
| 15 | Directory outage freezes stale access | staleness limit ignores old rows (fail closed), alert on the staleness gauge |
| 16 | Metrics or logs leak group or member structure | closed-enum labels, ids only in logs, no group name/id/member label (`laws/metric-naming-cardinality.test.ts`) |
| 17 | Quota evasion via groups (many small notes in many groups) | quotas are per author across all visibilities (unchanged); group count per member capped |
| 18 | Admin deleting a group destroys team knowledge unexpectedly | delete confirmation shows the affected note count; notes revert to private, nothing is erased |
| 19 | A future viewer-affecting feature (reflect, mental-model pages) ignores groups | listed as a dependency below; the registry-driven law catches a new method that is unclassified |
| 20 | Backfill or migration mislabels rows | no backfill; the CHECK constraints reject `group` rows without an id; groupless deployments unchanged (MG-R14) |

## Required spec amendments

- `spec-shared-memory.md`: G1/R1 (visibility set), D1 (the `group` extension no longer deferred), OQ3 (decided answer), OQ7 (split recorded), non-goal lines on groups and directory mapping, R8 (surfaces list unchanged but group-aware), R15 (member removal and group notes), a "Phase G decisions" section and a decision-log row.
- `spec-accounts.md`: new tables, use cases, routes, CASL subject `Group`, member removal effect, admin screens.
- `spec-identity.md`: `Principal.groupIds`, `MemberGroupLookup`, fail-closed table.
- `spec-search.md`, `spec-indexing.md`: required `viewerGroups`, predicate text, cursor filter hash, `group` columns, derived-layer exclusion, belief audience rules.
- `spec-mcp-server.md`: tool args (`group`), wire rejection of group fields, the tool description text.
- `spec-agent-notes.md`: R-visibility text, the `scopes` allow-list note (a `group:` **scope** tag remains disallowed for notes; the `group` *visibility* is a different concept, state it to avoid confusion with `scope.ts`).
- `spec-tenancy.md`: only if RLS ever ships (`app.groups`).
- `spec-tier1-sso-extraction-port.md` and `docs/adr/0009-tier1-plugin-loading-mechanism.md`: the optional `directory` port, `groups` on login results, additive handshake without a version bump.
- `spec-modules.md`, `tools/module-graph.json`, `docs/documentation_index.md`: new accounts-to-identity bridge (composition root only) and any lint-demanded edge.
- `docs/ops/hosting.md`, `docs/tenant-guides/agent-notes.md`: flags, metrics, guarantees and limits.

## Observability (closed enums, zero-initialised, no tenant/member/group/note labels)

`accounts_group_changes_total{op=create|rename|delete|member_add|member_remove,source=local|directory}`; `memory_group_lookup_total{outcome}` (D2.2); `memory_visibility_reads_total{viewer_kind}` gains `member_with_groups` and `member_no_groups`; `memory_viewer_missing_total{reason}` gains `groups_without_member`; `memory_share_total{direction}` gains `group` directions (`share_group`, `unshare_group`, `retarget_group`); `agent_notes_accepted_total`, `forgotten`, `expired` gain `visibility=group`; `agent_notes_group_reconcile_total{outcome}`; `connectors_push_rejected_total{reason}` gains `group_invalid`; `memory_group_notes_reverted_total` (count of notes, histogram not per group); directory: `accounts_group_directory_sync_total{outcome}`, `accounts_group_directory_stale_members` gauge. Audit logs (ids only): `group.created|deleted`, `group.member_added|removed`, `memory.share` with `from_visibility`, `to_visibility`, `group_id`.

## Dependencies and conflicts with other items

- **reflect** (reasoned answers over memories) and **mental models** (standing pages) both read through the viewer predicate. They must take `viewerGroups` from the same request edge and never run as a viewer-less or org-only background job that then renders for a member. A mental model is a derived document: it takes the D6 intersection audience, or is generated per viewer. If either item lands before G2, it must use the type-required `viewer` object; if after, it inherits the required `viewerGroups`. Their read methods must be registered in the registries (the law enumerates them). Shared file conflict risk: `packages/indexing/src/domain/ports.ts`, `read-surfaces.ts`, `laws/support/memory-viewer-world.ts`.
- **Auto-capture review queue**: captured items are private and unreviewed until the owner shares them (OQ6). The group share is the same promotion step; the queue must not offer "share to group" except through `ShareNote` (tripwire, membership check). Captured items never default to a group.
- **Migrations**: all items add migrations to indexing, runtime and accounts; take the next free number at build time and re-run `laws/migration-lists-match-directory.test.ts`.
- **Admin SPA**: one more nav entry and screen; sequence with other admin work to avoid shell conflicts.
- **Enterprise repo**: the directory plugin is separate (`knowhow-enterprise`); G5 here only freezes the port. 2026-12-30: a claim-based plugin implementation now exists on the unmerged branch `feat/directory-group-mapping` of `knowhow-enterprise` (not shipped, not verified against a real IdP); this repo gained only the optional `groupsClaim` SSO setting for it (branch `feat/directory-plugin-support`).

## Owner decisions needed (recommended answers)

- **OD1. Visibility set and group cardinality.** One group per note, no multi-group notes. Recommended: yes (a multi-group note needs a set predicate per document and a worse intersection rule for beliefs).
- **OD2. Group deleted: what happens to notes.** Recommended: revert to `private` (author keeps them), never delete, never widen. Alternative: delete (destructive, loses knowledge); widen to `org` (rejected: it leaks).
- **OD3. Author leaves a group or the tenant: do their group notes stay?** Recommended: stay in the group (consistent with `org` notes staying), author keeps unshare/forget while a tenant member. Alternative: revert to private on leaving the group (safer for the author, destroys team knowledge).
- **OD4. Joiners read history.** Recommended: yes, a new member sees existing group notes (matches how teams use a wiki); documented in the tenant guide. Alternative: store `shared_at` and gate by join date (extra predicate and a harder law; not recommended).
- **OD5. Who creates groups and edits membership.** Recommended: tenant admins only in v1 (CASL `manage Group`); per-group managers later. Alternative: any member creates groups they manage (more adoption, more name-squatting and membership spam).
- **OD6. Keep a feature flag after G2?** The owner removed the earlier private-notes flags on 2026-12-28 once the leak run was green. **Decided 2026-12-29 (owner): no flag, groups always on.** Original recommendation: a default-off group flag through G3 only (the surface that creates group notes), removed once the extended law and the e2e are green and the owner confirms, following the same precedent.
- **OD7. Staleness limit default for directory memberships.** Recommended: 24 hours, configurable, 0 disables expiry.
- **OD8. Open-core split.** Recommended: groups, manual membership and the `group` visibility are open; only the directory, SSO-claim and SCIM mapping are plugin-delivered (per OQ7 and the enterprise gating model; no licence checks in open code).
- **OD9. Group lookup caching.** Recommended: none in v1 (one indexed query per request); revisit only with a membership-version cache and its own law if G0 shows lookup latency matters.
- **OD10. Max groups per member.** Recommended: 50 default, 200 hard max.

## Out of scope

Nested groups, group-of-groups, per-group admins, multi-group notes, cross-tenant groups, admin read of group content, per-document ACL lists, group-scoped quotas, join-date visibility, and a shipped RLS backstop (unchanged OQ5 stance; the plan notes where `app.groups` would go).

## Unverified

Nothing here was run: no DB measurement, no test, no build. The dense-arm cost of `= ANY($14::uuid[])`, the lookup latency, and whether the identity bridge adds measurable per-request cost are G0 measurements. Table and column names, migration numbers and flag names are proposals, to be fixed in the G0 amendments.
