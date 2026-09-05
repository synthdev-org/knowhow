// Postgres-backed `StructureStore` implementation (architecture rule 3 —
// domain defines `StructureStore`, this adapter package provides
// `PgStructureStore`). docs/plans/plan-phase-6.md's wiki/adapters/postgres
// slice: "the real StructureStore Postgres implementation". Every method
// runs against the SAME (pool map, TenantResolver) resolve-then-acquire
// pattern every other Postgres adapter in this repo uses
// (tenant-scoped.ts), and touches ONLY the five `wiki.*` tables (architecture
// rule 11 — wiki/ is the sole owner of the `wiki` schema).
//
// Every method is plain-DTO-in-plain-DTO-out (rule 10); row->DTO mapping
// (snake_case columns -> camelCase fields, `Date` -> ISO 8601 string) is
// handled by the `map*Row` helpers below, mirroring
// packages/indexing/src/adapters/postgres/pg-index-query.ts's own
// `toIso`/`toIsoOrNull` convention ("node-pg returns `timestamptz` columns as
// `Date` by default; normalize to ISO 8601 either way").

import type { TenantResolver } from "@knowhow/tenancy";

import type {
  AccessLevel,
  ActivateTenantResult,
  ApproveStructureChangeInput,
  ListObservationsOpts,
  PageKind,
  PageListFilter,
  PageOrigin,
  PageRecord,
  PageRef,
  PageStatus,
  PageWrite,
  RedirectRecord,
  RedirectWrite,
  StructureChangeProposalRecord,
  StructureChangeProposalWrite,
  StructureDiff,
  StructureObservationRecord,
  StructureObservationWrite,
  StructureTree,
  TenantConfigRecord,
  TenantConfigStatus,
} from "../../domain/dtos.js";
import type { StructureStore } from "../../domain/ports.js";
import type { PgConnection, TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

/** `GetPage`'s durable-ref wire prefix (spec-wiki.md "Content DTOs": `"wikipage:<wiki.page.id>"`) — mirrors mcp-server/'s own `doc:`/`chunk:`/`prop:` prefix convention (packages/mcp-server/src/domain/refs.ts), one prefix per ref-string family. */
const WIKIPAGE_REF_PREFIX = "wikipage:";

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to ISO 8601 either way (same convention as indexing/'s pg-index-query.ts). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

// ---------------------------------------------------------------------------
// Row shapes + row->DTO mappers, one pair per wiki.* table.
// ---------------------------------------------------------------------------

interface TenantConfigRow {
  tenant_id: string;
  access_level: AccessLevel;
  status: TenantConfigStatus;
  created_at: string | Date;
  updated_at: string | Date;
}

function mapTenantConfigRow(row: TenantConfigRow): TenantConfigRecord {
  return {
    tenantId: row.tenant_id,
    accessLevel: row.access_level,
    status: row.status,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

interface PageRow {
  id: string;
  tenant_id: string;
  slug: string;
  title: string;
  kind: PageKind;
  member_entity_ids: string[];
  sidebar_path: string;
  status: PageStatus;
  origin: PageOrigin;
  created_at: string | Date;
  updated_at: string | Date;
}

function mapPageRow(row: PageRow): PageRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    slug: row.slug,
    title: row.title,
    kind: row.kind,
    memberEntityIds: row.member_entity_ids,
    sidebarPath: row.sidebar_path,
    status: row.status,
    origin: row.origin,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

interface RedirectRow {
  id: string;
  tenant_id: string;
  old_slug: string;
  new_slug: string;
  retired_at: string | Date;
}

function mapRedirectRow(row: RedirectRow): RedirectRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    oldSlug: row.old_slug,
    newSlug: row.new_slug,
    retiredAt: toIso(row.retired_at),
  };
}

interface ProposalRow {
  id: string;
  tenant_id: string;
  diff: StructureDiff;
  proposed_at: string | Date;
  status: "pending" | "approved" | "rejected";
  reviewed_by: string | null;
  reviewed_at: string | Date | null;
}

function mapProposalRow(row: ProposalRow): StructureChangeProposalRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    diff: row.diff,
    proposedAt: toIso(row.proposed_at),
    status: row.status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at === null ? null : toIso(row.reviewed_at),
  };
}

interface ObservationRow {
  id: string;
  tenant_id: string;
  observed_at: string | Date;
  rerun_ref: string;
  groupings: StructureObservationRecord["groupings"];
  signature: StructureTree;
}

function mapObservationRow(row: ObservationRow): StructureObservationRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    observedAt: toIso(row.observed_at),
    rerunRef: row.rerun_ref,
    groupings: row.groupings,
    signature: row.signature,
  };
}

// ---------------------------------------------------------------------------
// SQL — one constant per statement, grouped by table (same layout convention
// as packages/indexing/src/adapters/postgres/pg-document-store.ts).
// ---------------------------------------------------------------------------

// --- wiki.tenant_config ---

const SELECT_TENANT_CONFIG_SQL = `SELECT * FROM wiki.tenant_config WHERE tenant_id = $1`;

const UPSERT_TENANT_CONFIG_SQL = `
  INSERT INTO wiki.tenant_config (tenant_id, access_level, status)
  VALUES ($1, $2, $3)
  ON CONFLICT (tenant_id)
  DO UPDATE SET access_level = EXCLUDED.access_level, status = EXCLUDED.status, updated_at = now()
  RETURNING *
`;

// Idempotent flip: re-running against an already-`active` tenant is a
// harmless no-op UPDATE (same row, same value) — the actual
// create-nothing-new idempotency guarantee for the PAGE half of this method
// is the DB-level partial unique index (migrations/0002), not this
// statement (see `activateTenant` below).
const ACTIVATE_TENANT_CONFIG_SQL = `
  UPDATE wiki.tenant_config
  SET status = 'active', updated_at = now()
  WHERE tenant_id = $1
  RETURNING *
`;

// `ON CONFLICT (tenant_id) WHERE kind = 'front_door'` targets migrations/0002's
// own partial unique index (`idx_page_one_front_door_per_tenant`) by
// inference — the DB-level guarantee `StructureStore.activateTenant`'s own
// doc comment (domain/ports.ts) requires: "even a concurrent double-activation
// cannot create a duplicate".
const INSERT_FRONT_DOOR_PAGE_SQL = `
  INSERT INTO wiki.page (tenant_id, slug, title, kind, member_entity_ids, sidebar_path, status, origin)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  ON CONFLICT (tenant_id) WHERE kind = 'front_door'
  DO NOTHING
  RETURNING *
`;

const SELECT_FRONT_DOOR_PAGE_SQL = `SELECT * FROM wiki.page WHERE tenant_id = $1 AND kind = 'front_door'`;

// --- wiki.page ---

const SELECT_PAGE_BY_SLUG_SQL = `SELECT * FROM wiki.page WHERE tenant_id = $1 AND slug = $2`;
const SELECT_PAGE_BY_ID_SQL = `SELECT * FROM wiki.page WHERE tenant_id = $1 AND id = $2`;

const LIST_PAGES_SQL = `
  SELECT * FROM wiki.page
  WHERE tenant_id = $1
    AND ($2::text IS NULL OR kind = $2)
    AND ($3::text IS NULL OR status = $3)
    AND ($4::text IS NULL OR origin = $4)
  ORDER BY sidebar_path, slug
`;

const INSERT_PAGE_SQL = `
  INSERT INTO wiki.page (tenant_id, slug, title, kind, member_entity_ids, sidebar_path, status, origin)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  RETURNING *
`;

const UPDATE_PAGE_SQL = `
  UPDATE wiki.page
  SET slug = $2, title = $3, kind = $4, member_entity_ids = $5, sidebar_path = $6, status = $7, origin = $8, updated_at = now()
  WHERE tenant_id = $1 AND id = $9
  RETURNING *
`;

// A merge/split's absorbed source pages (ApproveStructureChangeInput.retiredPageIds)
// are removed outright, not soft-retired — wiki.page has no "retired" status
// (only published|draft, migrations/0002) and the diff's own previousPageIds
// already preserves which pages were absorbed for audit purposes.
const DELETE_PAGE_SQL = `DELETE FROM wiki.page WHERE tenant_id = $1 AND id = $2`;

// --- wiki.redirect ---

const SELECT_REDIRECT_SQL = `SELECT * FROM wiki.redirect WHERE tenant_id = $1 AND old_slug = $2`;

// Idempotent upsert, not a bare INSERT: a slug that's retired a second time
// (renamed twice) must keep exactly one row per (tenant_id, old_slug) — its
// UNIQUE constraint (migrations/0003) — with the LATEST new_slug mapping,
// never a duplicate-key failure on the second retirement.
const WRITE_REDIRECT_SQL = `
  INSERT INTO wiki.redirect (tenant_id, old_slug, new_slug)
  VALUES ($1, $2, $3)
  ON CONFLICT (tenant_id, old_slug)
  DO UPDATE SET new_slug = EXCLUDED.new_slug, retired_at = now()
  RETURNING *
`;

// --- wiki.structure_change_proposal ---

const INSERT_PROPOSAL_SQL = `
  INSERT INTO wiki.structure_change_proposal (tenant_id, diff)
  VALUES ($1, $2)
  RETURNING *
`;

const LIST_PENDING_PROPOSALS_SQL = `
  SELECT * FROM wiki.structure_change_proposal
  WHERE tenant_id = $1 AND status = 'pending'
  ORDER BY proposed_at DESC
`;

const SELECT_PROPOSAL_SQL = `SELECT * FROM wiki.structure_change_proposal WHERE tenant_id = $1 AND id = $2`;

// `AND status = 'pending'` closes a check-then-act race (bug found by
// iteration-66 bug-hunting, 2026-09-05): the app layer (approve-structure-
// change.ts/reject-structure-change.ts) reads the proposal's status in a
// SEPARATE, EARLIER call before invoking this UPDATE — two concurrent
// approve/reject calls for the same proposal (e.g. a double-submitted
// click, or one admin approving while another rejects) can both pass that
// earlier check and both reach this UPDATE. Without this guard the UPDATE
// is unconditional on `id` alone, so whichever call commits last silently
// overwrites the other's `status`/`reviewed_by`/`reviewed_at` — for approve,
// even after its own transaction already deleted retired pages and upserted
// new ones, so a "loses the race" reject can leave the row reading
// `status = 'rejected'` while `wiki.page`/`wiki.redirect` already reflect
// the approved diff, directly contradicting rejectStructureChange's own
// documented contract (domain/ports.ts: "applies nothing to wiki.page/
// wiki.redirect"). With the guard, the losing call's UPDATE affects zero
// rows, `rows[0]` is undefined, and the surrounding
// `withTenantScopedConnection` transaction (BEGIN/COMMIT wrapping this
// entire method, including approveStructureChange's page deletes/upserts
// above) rolls back atomically instead of partially applying.
const APPROVE_PROPOSAL_SQL = `
  UPDATE wiki.structure_change_proposal
  SET status = 'approved', reviewed_by = $2, reviewed_at = now()
  WHERE tenant_id = $1 AND id = $3 AND status = 'pending'
  RETURNING *
`;

const REJECT_PROPOSAL_SQL = `
  UPDATE wiki.structure_change_proposal
  SET status = 'rejected', reviewed_by = $2, reviewed_at = now()
  WHERE tenant_id = $1 AND id = $3 AND status = 'pending'
  RETURNING *
`;

// --- wiki.structure_observation ---

// Idempotent per (tenant_id, rerun_ref) — its UNIQUE constraint
// (migrations/0005) — "re-observing the same rerun overwrites, never
// duplicates" (domain/dtos.ts's StructureObservationWrite doc comment).
const WRITE_OBSERVATION_SQL = `
  INSERT INTO wiki.structure_observation (tenant_id, rerun_ref, groupings, signature)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (tenant_id, rerun_ref)
  DO UPDATE SET groupings = EXCLUDED.groupings, signature = EXCLUDED.signature, observed_at = now()
  RETURNING *
`;

const LIST_OBSERVATIONS_SQL = `
  SELECT * FROM wiki.structure_observation WHERE tenant_id = $1 ORDER BY observed_at DESC
`;

const LIST_OBSERVATIONS_WITH_LIMIT_SQL = `
  SELECT * FROM wiki.structure_observation WHERE tenant_id = $1 ORDER BY observed_at DESC LIMIT $2
`;

// ---------------------------------------------------------------------------
// PageRef parsing — the one piece of request-shaping logic this adapter
// owns (StructureStore.getPage takes the domain's PageRef union directly;
// see domain/dtos.ts's PageRef doc comment for the two call shapes). A
// malformed `{ref}` (missing the "wikipage:" prefix) is treated as "not
// found" (returns null) rather than thrown — JUDGMENT CALL, see this
// stage's report: consistent with GetPage's own eventual 404 behavior for
// any other unresolvable ref, and this adapter has no port-defined error
// type to throw instead (rule 10 — ports carry plain data, not a bespoke
// exception hierarchy this stage would have to invent unprompted).
// ---------------------------------------------------------------------------

type ParsedPageRef = { bySlug: string } | { byId: string };

function parsePageRef(ref: PageRef): ParsedPageRef | null {
  if ("slug" in ref) {
    return { bySlug: ref.slug };
  }
  if (ref.ref.startsWith(WIKIPAGE_REF_PREFIX)) {
    return { byId: ref.ref.slice(WIKIPAGE_REF_PREFIX.length) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Shared write helpers — used both by their own single-row StructureStore
// method AND by approveStructureChange's batched, same-transaction apply
// (FR6/FR13), so the SQL/mapping logic exists exactly once.
// ---------------------------------------------------------------------------

async function upsertPageRow(client: PgConnection, tenantId: string, page: PageWrite): Promise<PageRecord> {
  if (page.id !== undefined) {
    const { rows } = await client.query<PageRow>(UPDATE_PAGE_SQL, [
      tenantId,
      page.slug,
      page.title,
      page.kind,
      page.memberEntityIds,
      page.sidebarPath,
      page.status,
      page.origin,
      page.id,
    ]);
    const row = rows[0];
    if (!row) {
      throw new Error(`wiki: cannot update page "${page.id}" for tenant "${tenantId}" — no such page`);
    }
    return mapPageRow(row);
  }

  const { rows } = await client.query<PageRow>(INSERT_PAGE_SQL, [
    tenantId,
    page.slug,
    page.title,
    page.kind,
    page.memberEntityIds,
    page.sidebarPath,
    page.status,
    page.origin,
  ]);
  return mapPageRow(rows[0]!);
}

async function writeRedirectRow(
  client: PgConnection,
  tenantId: string,
  redirect: RedirectWrite,
): Promise<RedirectRecord> {
  const { rows } = await client.query<RedirectRow>(WRITE_REDIRECT_SQL, [
    tenantId,
    redirect.oldSlug,
    redirect.newSlug,
  ]);
  return mapRedirectRow(rows[0]!);
}

export class PgStructureStore implements StructureStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  // --- wiki.tenant_config ---

  async getTenantConfig(tenantId: string): Promise<TenantConfigRecord | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<TenantConfigRow>(SELECT_TENANT_CONFIG_SQL, [tenantId]);
      return rows[0] ? mapTenantConfigRow(rows[0]) : null;
    });
  }

  async upsertTenantConfig(
    tenantId: string,
    accessLevel: string,
    status: TenantConfigStatus,
  ): Promise<TenantConfigRecord> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<TenantConfigRow>(UPSERT_TENANT_CONFIG_SQL, [
        tenantId,
        accessLevel,
        status,
      ]);
      return mapTenantConfigRow(rows[0]!);
    });
  }

  async activateTenant(tenantId: string, frontDoorPage: PageWrite): Promise<ActivateTenantResult> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows: tenantConfigRows } = await client.query<TenantConfigRow>(ACTIVATE_TENANT_CONFIG_SQL, [
        tenantId,
      ]);
      const tenantConfigRow = tenantConfigRows[0];
      if (!tenantConfigRow) {
        throw new Error(
          `wiki: cannot activate tenant "${tenantId}" — no wiki.tenant_config row exists yet (call upsertTenantConfig first)`,
        );
      }

      const { rows: insertedFrontDoorRows } = await client.query<PageRow>(INSERT_FRONT_DOOR_PAGE_SQL, [
        tenantId,
        frontDoorPage.slug,
        frontDoorPage.title,
        frontDoorPage.kind,
        frontDoorPage.memberEntityIds,
        frontDoorPage.sidebarPath,
        frontDoorPage.status,
        frontDoorPage.origin,
      ]);

      // Idempotent: a second activation hits the partial unique index
      // (migrations/0002) and INSERT ... DO NOTHING returns no row — fetch
      // the existing front_door page instead of creating a duplicate.
      let frontDoorRow = insertedFrontDoorRows[0];
      if (!frontDoorRow) {
        const { rows: existingFrontDoorRows } = await client.query<PageRow>(SELECT_FRONT_DOOR_PAGE_SQL, [
          tenantId,
        ]);
        frontDoorRow = existingFrontDoorRows[0];
      }
      if (!frontDoorRow) {
        throw new Error(
          `wiki: activateTenant for "${tenantId}" neither inserted nor found an existing front_door page`,
        );
      }

      return {
        tenantConfig: mapTenantConfigRow(tenantConfigRow),
        frontDoorPage: mapPageRow(frontDoorRow),
      };
    });
  }

  // --- wiki.page ---

  async getPage(tenantId: string, ref: PageRef): Promise<PageRecord | null> {
    const parsed = parsePageRef(ref);
    if (parsed === null) {
      return null;
    }

    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } =
        "bySlug" in parsed
          ? await client.query<PageRow>(SELECT_PAGE_BY_SLUG_SQL, [tenantId, parsed.bySlug])
          : await client.query<PageRow>(SELECT_PAGE_BY_ID_SQL, [tenantId, parsed.byId]);
      return rows[0] ? mapPageRow(rows[0]) : null;
    });
  }

  async listPages(tenantId: string, filter?: PageListFilter): Promise<PageRecord[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<PageRow>(LIST_PAGES_SQL, [
        tenantId,
        filter?.kind ?? null,
        filter?.status ?? null,
        filter?.origin ?? null,
      ]);
      return rows.map(mapPageRow);
    });
  }

  async upsertPage(tenantId: string, page: PageWrite): Promise<PageRecord> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, (client) =>
      upsertPageRow(client, tenantId, page),
    );
  }

  // --- wiki.redirect ---

  async getRedirect(tenantId: string, oldSlug: string): Promise<RedirectRecord | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<RedirectRow>(SELECT_REDIRECT_SQL, [tenantId, oldSlug]);
      return rows[0] ? mapRedirectRow(rows[0]) : null;
    });
  }

  async writeRedirect(tenantId: string, redirect: RedirectWrite): Promise<RedirectRecord> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, (client) =>
      writeRedirectRow(client, tenantId, redirect),
    );
  }

  // --- wiki.structure_change_proposal ---

  async createProposal(
    tenantId: string,
    proposal: StructureChangeProposalWrite,
  ): Promise<StructureChangeProposalRecord> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ProposalRow>(INSERT_PROPOSAL_SQL, [
        tenantId,
        JSON.stringify(proposal.diff),
      ]);
      return mapProposalRow(rows[0]!);
    });
  }

  async listPendingProposals(tenantId: string): Promise<StructureChangeProposalRecord[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ProposalRow>(LIST_PENDING_PROPOSALS_SQL, [tenantId]);
      return rows.map(mapProposalRow);
    });
  }

  async getProposal(tenantId: string, proposalId: string): Promise<StructureChangeProposalRecord | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ProposalRow>(SELECT_PROPOSAL_SQL, [tenantId, proposalId]);
      return rows[0] ? mapProposalRow(rows[0]) : null;
    });
  }

  async approveStructureChange(
    tenantId: string,
    input: ApproveStructureChangeInput,
  ): Promise<StructureChangeProposalRecord> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      // FR6/FR13 — every page upsert (including a split's hub page) AND
      // every retired-slug redirect happen in this SAME transaction as the
      // proposal's status flip (withTenantScopedConnection already wraps
      // this whole callback in BEGIN...COMMIT), never best-effort.
      //
      // Retired pages are deleted FIRST, before any new page is upserted
      // (bug found by iteration-49 bug-hunting, 2026-09-05): a merge's
      // surviving page slug is `slugify(candidate.candidateId)`
      // (reconcile-structure.ts), which routinely already equals one of the
      // matched/absorbed pages' own current slug (the common case of a
      // grouping absorbing others while keeping its own stable id). Since
      // wiki.page has a UNIQUE(tenant_id, slug) constraint and the new page
      // is always a plain INSERT (no `id`), upserting it while that absorbed
      // page's row was still live threw a duplicate-key error and rolled
      // back the whole approval — deleting the retired rows first frees the
      // slug before anything tries to claim it.
      for (const retiredPageId of input.retiredPageIds) {
        await client.query(DELETE_PAGE_SQL, [tenantId, retiredPageId]);
      }
      for (const page of input.pages) {
        await upsertPageRow(client, tenantId, page);
      }
      for (const redirect of input.redirects) {
        await writeRedirectRow(client, tenantId, redirect);
      }

      const { rows } = await client.query<ProposalRow>(APPROVE_PROPOSAL_SQL, [
        tenantId,
        input.reviewedBy,
        input.proposalId,
      ]);
      const row = rows[0];
      if (!row) {
        throw new Error(
          `wiki: cannot approve proposal "${input.proposalId}" for tenant "${tenantId}" — no such proposal, or it is no longer pending`,
        );
      }
      return mapProposalRow(row);
    });
  }

  async rejectStructureChange(
    tenantId: string,
    proposalId: string,
    reviewedBy: string,
  ): Promise<StructureChangeProposalRecord> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ProposalRow>(REJECT_PROPOSAL_SQL, [tenantId, reviewedBy, proposalId]);
      const row = rows[0];
      if (!row) {
        throw new Error(
          `wiki: cannot reject proposal "${proposalId}" for tenant "${tenantId}" — no such proposal, or it is no longer pending`,
        );
      }
      return mapProposalRow(row);
    });
  }

  // --- wiki.structure_observation ---

  async writeObservation(
    tenantId: string,
    observation: StructureObservationWrite,
  ): Promise<StructureObservationRecord> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ObservationRow>(WRITE_OBSERVATION_SQL, [
        tenantId,
        observation.rerunRef,
        JSON.stringify(observation.groupings),
        JSON.stringify(observation.signature),
      ]);
      return mapObservationRow(rows[0]!);
    });
  }

  async listObservations(
    tenantId: string,
    opts?: ListObservationsOpts,
  ): Promise<StructureObservationRecord[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } =
        opts?.limit !== undefined
          ? await client.query<ObservationRow>(LIST_OBSERVATIONS_WITH_LIMIT_SQL, [tenantId, opts.limit])
          : await client.query<ObservationRow>(LIST_OBSERVATIONS_SQL, [tenantId]);
      return rows.map(mapObservationRow);
    });
  }
}
