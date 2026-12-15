// The one per-adapter integration suite for wiki/'s Postgres adapter
// (docs/plans/plan-phase-6.md wiki/adapters/postgres slice — "THIS IS THE
// PHASE'S NAMED 'wiki schema integration test'"; docs/rules/rule-testing.md
// rule 7 — real dependency only, never a mock). Connects to the actual
// compose Postgres container and applies wiki/'s OWN real migration files
// verbatim (readFileSync, not a hand-copied duplicate), same convention as
// packages/indexing/src/adapters/postgres/postgres-adapters.integration.test.ts,
// packages/tenancy/src/adapters/postgres/rls-isolation.integration.test.ts,
// and every other tenant-owning module's own suite.
//
// Proves, per this stage's task brief:
//   1. Basic CRUD correctness for each of the five wiki.* tables through the
//      REAL PgStructureStore adapter (not hand-rolled SQL) — proving the
//      adapter honors its port, not business logic (rule-testing rule 7's
//      distinction — exhaustive business-logic coverage is the sibling
//      wiki/app stage's unit-tested job against a FAKE StructureStore).
//   2. The MANDATORY cross-tenant RLS case, reusing tenancy/'s Phase-1
//      template, for EACH of the five tables: a missing/forgotten
//      SET LOCAL app.tenant_id fails closed (never another tenant's rows);
//      SET LOCAL does not leak across transactions on a reused pooled
//      connection. Run via raw SQL through a disposable, non-owner role —
//      the compose/CI connection role is commonly a superuser, which always
//      bypasses RLS regardless of FORCE, so PgStructureStore's own pool
//      (which uses that same role) cannot be used to prove *enforcement*,
//      only correct SQL (same reasoning indexing's own suite documents).
//   3. wiki.structure_observation's UNIQUE(tenant_id, rerun_ref) constraint
//      actually enforces overwrite-not-duplicate AT THE DATABASE LEVEL — an
//      upsert/ON CONFLICT proof (via PgStructureStore.writeObservation) PLUS
//      a raw duplicate-INSERT rejection (proving the constraint itself is
//      real, not just application-level dedupe logic).
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import type { QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { ApproveStructureChange } from "../../app/approve-structure-change.js";
import { ReconcileStructure } from "../../app/reconcile-structure.js";
import type { PageWrite, StructureTree } from "../../domain/dtos.js";
import { PgStructureStore } from "./pg-structure-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_tenant_config.sql",
  "migrations/0002_create_page.sql",
  "migrations/0003_create_redirect.sql",
  "migrations/0004_create_structure_change_proposal.sql",
  "migrations/0005_create_structure_observation.sql",
].map((p) => path.join(CURRENT_DIR, p));

const ROLE = "wiki_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const EMPTY_SIGNATURE: StructureTree = { nodes: [] };

describe("wiki/adapters/postgres — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();

    // wiki/ owns this schema exclusively (architecture rule 11) — a full
    // schema drop/recreate is idempotent across repeated local runs and
    // exercises migrations/0001's own `CREATE SCHEMA IF NOT EXISTS wiki;`.
    await setupClient.query("DROP SCHEMA IF EXISTS wiki CASCADE;");

    // The exact production artifacts — read and applied verbatim.
    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    // Disposable, NOLOGIN role for the RLS-enforcement section below —
    // reached only via SET LOCAL ROLE from this superuser connection, same
    // convention as tenancy's/indexing's/identity's own suites.
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT USAGE ON SCHEMA wiki TO ${ROLE};`);
    await setupClient.query(
      `GRANT SELECT, INSERT, UPDATE ON wiki.tenant_config, wiki.page, wiki.redirect, wiki.structure_change_proposal, wiki.structure_observation TO ${ROLE};`,
    );
  });

  afterAll(async () => {
    // Schema (and the grants on it) must go before the role — the role's
    // GRANTs on wiki.* tables are dependent objects, so dropping the role
    // first fails with "cannot be dropped because some objects depend on
    // it". Same order every other module's suite uses (indexing/, tenancy/,
    // identity/).
    await setupClient.query("DROP SCHEMA IF EXISTS wiki CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates all five wiki.* tables with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'wiki' AND c.relkind = 'r'
         ORDER BY c.relname;`,
      );

      expect(rows.map((r) => r.relname)).toEqual([
        "page",
        "redirect",
        "structure_change_proposal",
        "structure_observation",
        "tenant_config",
      ]);
      for (const row of rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    });
  });

  describe("PgStructureStore — behavior against real Postgres (adapter honors its port)", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const store = new PgStructureStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));

    afterAll(async () => {
      await pool.end();
    });

    describe("wiki.tenant_config", () => {
      it("getTenantConfig returns null when absent", async () => {
        await expect(store.getTenantConfig(randomUUID())).resolves.toBeNull();
      });

      it("upsertTenantConfig creates then updates the same row in place", async () => {
        const tenantID = randomUUID();

        const created = await store.upsertTenantConfig(tenantID, "internal", "go-live-pending");
        expect(created).toMatchObject({ tenantId: tenantID, accessLevel: "internal", status: "go-live-pending" });

        const updated = await store.upsertTenantConfig(tenantID, "restricted", "go-live-pending");
        expect(updated).toMatchObject({ tenantId: tenantID, accessLevel: "restricted" });

        const fetched = await store.getTenantConfig(tenantID);
        expect(fetched?.accessLevel).toBe("restricted");
      });

      it("activateTenant flips status to active and creates the front_door page exactly once, idempotently (FR7/FR12)", async () => {
        const tenantID = randomUUID();
        await store.upsertTenantConfig(tenantID, "internal", "go-live-pending");

        const frontDoorWrite: PageWrite = {
          slug: "/",
          title: "Home",
          kind: "front_door",
          memberEntityIds: [],
          sidebarPath: "",
          status: "published",
          origin: "reconciled",
        };

        const first = await store.activateTenant(tenantID, frontDoorWrite);
        expect(first.tenantConfig.status).toBe("active");
        expect(first.frontDoorPage.kind).toBe("front_door");

        // Idempotent repeat: the SAME front_door row, not a duplicate — the
        // DB-level partial unique index (migrations/0002) is what actually
        // guarantees this, not just this call's own logic.
        const second = await store.activateTenant(tenantID, frontDoorWrite);
        expect(second.frontDoorPage.id).toBe(first.frontDoorPage.id);
        expect(second.tenantConfig.status).toBe("active");

        const frontDoorPages = await store.listPages(tenantID, { kind: "front_door" });
        expect(frontDoorPages).toHaveLength(1);
      });
    });

    describe("wiki.page", () => {
      it("upsertPage creates; getPage resolves by slug AND by durable ref; listPages filters by kind", async () => {
        const tenantID = randomUUID();
        const created = await store.upsertPage(tenantID, {
          slug: "pricing-engine",
          title: "Pricing Engine",
          kind: "entity",
          memberEntityIds: [randomUUID()],
          sidebarPath: "engineering/pricing",
          status: "published",
          origin: "reconciled",
        });

        const bySlug = await store.getPage(tenantID, { slug: "pricing-engine" });
        expect(bySlug?.id).toBe(created.id);

        const byRef = await store.getPage(tenantID, { ref: `wikipage:${created.id}` });
        expect(byRef?.id).toBe(created.id);

        await expect(store.getPage(tenantID, { slug: "does-not-exist" })).resolves.toBeNull();
        // Malformed ref (missing the wikipage: prefix) resolves to "not found", never throws.
        await expect(store.getPage(tenantID, { ref: "not-a-wiki-ref" })).resolves.toBeNull();

        const listed = await store.listPages(tenantID, { kind: "entity" });
        expect(listed.map((p) => p.id)).toContain(created.id);
      });

      it("upsertPage updates an existing page in place when an id is supplied (slug rename, status flip)", async () => {
        const tenantID = randomUUID();
        const created = await store.upsertPage(tenantID, {
          slug: "old-slug",
          title: "Old Title",
          kind: "cluster",
          memberEntityIds: [],
          sidebarPath: "a",
          status: "draft",
          origin: "reconciled",
        });

        const updated = await store.upsertPage(tenantID, {
          id: created.id,
          slug: "new-slug",
          title: "New Title",
          kind: "cluster",
          memberEntityIds: [],
          sidebarPath: "a",
          status: "published",
          origin: "reconciled",
        });

        expect(updated.id).toBe(created.id);
        expect(updated).toMatchObject({ slug: "new-slug", title: "New Title", status: "published" });
        await expect(store.getPage(tenantID, { slug: "old-slug" })).resolves.toBeNull();
      });
    });

    describe("wiki.redirect", () => {
      it("getRedirect returns null when absent; writeRedirect creates then overwrites the same row in place", async () => {
        const tenantID = randomUUID();
        await expect(store.getRedirect(tenantID, "gone")).resolves.toBeNull();

        const first = await store.writeRedirect(tenantID, { oldSlug: "gone", newSlug: "here" });
        expect(first).toMatchObject({ oldSlug: "gone", newSlug: "here" });

        // A slug retired a second time (renamed twice) upserts — same row,
        // never a duplicate-key failure on (tenant_id, old_slug).
        const second = await store.writeRedirect(tenantID, { oldSlug: "gone", newSlug: "elsewhere" });
        expect(second.id).toBe(first.id);

        const fetched = await store.getRedirect(tenantID, "gone");
        expect(fetched?.newSlug).toBe("elsewhere");
      });
    });

    describe("wiki.structure_change_proposal", () => {
      it("createProposal -> getProposal -> listPendingProposals -> approveStructureChange applies pages+redirects atomically (FR6/FR13) -> rejectStructureChange", async () => {
        const tenantID = randomUUID();

        const retiredPage = await store.upsertPage(tenantID, {
          slug: "retired-page",
          title: "Retired Page",
          kind: "cluster",
          memberEntityIds: [],
          sidebarPath: "",
          status: "published",
          origin: "reconciled",
        });

        const proposal = await store.createProposal(tenantID, {
          diff: {
            entries: [
              {
                page: {
                  slug: "new-page",
                  title: "New Page",
                  kind: "entity",
                  memberEntityIds: [],
                  sidebarPath: "",
                  status: "published",
                  origin: "reconciled",
                },
                reason: "added",
                signals: {},
              },
            ],
          },
        });
        expect(proposal.status).toBe("pending");

        const fetched = await store.getProposal(tenantID, proposal.id);
        expect(fetched?.id).toBe(proposal.id);

        const pendingBefore = await store.listPendingProposals(tenantID);
        expect(pendingBefore.map((p) => p.id)).toContain(proposal.id);

        const approved = await store.approveStructureChange(tenantID, {
          proposalId: proposal.id,
          reviewedBy: "maintainer@example.com",
          pages: [
            {
              slug: "new-page",
              title: "New Page",
              kind: "entity",
              memberEntityIds: [],
              sidebarPath: "",
              status: "published",
              origin: "reconciled",
            },
          ],
          redirects: [{ oldSlug: "retired-page", newSlug: "new-page" }],
          retiredPageIds: [retiredPage.id],
        });
        expect(approved).toMatchObject({ status: "approved", reviewedBy: "maintainer@example.com" });

        // Same transaction, both applied (FR6 — "a hard requirement, not best-effort").
        await expect(store.getPage(tenantID, { slug: "new-page" })).resolves.not.toBeNull();
        const redirect = await store.getRedirect(tenantID, "retired-page");
        expect(redirect?.newSlug).toBe("new-page");
        // The absorbed source page must actually be gone, or its own slug
        // ("retired-page") would keep resolving directly instead of ever
        // falling through to the redirect above (FR6).
        await expect(store.getPage(tenantID, { slug: "retired-page" })).resolves.toBeNull();

        const pendingAfter = await store.listPendingProposals(tenantID);
        expect(pendingAfter.map((p) => p.id)).not.toContain(proposal.id);

        const secondProposal = await store.createProposal(tenantID, { diff: { entries: [] } });
        const rejected = await store.rejectStructureChange(tenantID, secondProposal.id, "maintainer@example.com");
        expect(rejected).toMatchObject({ status: "rejected", reviewedBy: "maintainer@example.com" });
      });

      it("approveStructureChange survives a merge whose surviving page reuses ONE absorbed page's own slug (reconcile-structure.ts's baseSlug is the surviving grouping's own stable candidateId, which routinely already equals one of the matched pages' current slug)", async () => {
        const tenantID = randomUUID();

        const pageA = await store.upsertPage(tenantID, {
          slug: "community-a",
          title: "Community A",
          kind: "cluster",
          memberEntityIds: [],
          sidebarPath: "",
          status: "published",
          origin: "reconciled",
        });
        const pageB = await store.upsertPage(tenantID, {
          slug: "community-b",
          title: "Community B",
          kind: "cluster",
          memberEntityIds: [],
          sidebarPath: "",
          status: "published",
          origin: "reconciled",
        });

        const proposal = await store.createProposal(tenantID, { diff: { entries: [] } });

        // The merged page's slug ("community-a") is IDENTICAL to pageA's own
        // current slug, and pageA is itself one of the two retiredPageIds —
        // if the adapter upserts the new page before deleting the retired
        // ones, this INSERT collides with pageA's still-live row on
        // wiki.page's UNIQUE(tenant_id, slug) constraint.
        const approved = await store.approveStructureChange(tenantID, {
          proposalId: proposal.id,
          reviewedBy: "maintainer@example.com",
          pages: [
            {
              slug: "community-a",
              title: "Community A+B",
              kind: "cluster",
              memberEntityIds: [],
              sidebarPath: "",
              status: "published",
              origin: "reconciled",
            },
          ],
          redirects: [{ oldSlug: "community-b", newSlug: "community-a" }],
          retiredPageIds: [pageA.id, pageB.id],
        });
        expect(approved).toMatchObject({ status: "approved" });

        const merged = await store.getPage(tenantID, { slug: "community-a" });
        expect(merged?.title).toBe("Community A+B");
        const redirect = await store.getRedirect(tenantID, "community-b");
        expect(redirect?.newSlug).toBe("community-a");
      });
    });

    describe("ReconcileStructure + ApproveStructureChange over the real store (slug uniqueness, redirects, split fixed point)", () => {
      const CONFIG = { window: 1, minPersistence: 0.75, jaccardMin: 0.5, overloadMaxMembers: 3, shallowMinMembers: 2 };
      const entities = (n: number) => Array.from({ length: n }, () => randomUUID());

      async function observeAndApprove(tenantID: string, rerunRef: string, groupings: Array<{ candidateId: string; memberEntityIds: string[] }>) {
        await store.writeObservation(tenantID, { rerunRef, groupings, signature: EMPTY_SIGNATURE });
        const proposal = await new ReconcileStructure({ structureStore: store, config: CONFIG }).execute(tenantID);
        if (proposal === null) return null;
        await new ApproveStructureChange({ structureStore: store }).execute(tenantID, proposal.id, "maintainer@example.com");
        return proposal;
      }

      it("an approved split is a fixed point: the next reconcile proposes nothing, and the pages and hub are all live", async () => {
        const tenantID = randomUUID();
        const members = entities(7);
        const first = await observeAndApprove(tenantID, "run-1", [{ candidateId: "community:1", memberEntityIds: members }]);
        expect(first).not.toBeNull();
        const slugs = (await store.listPages(tenantID, {})).map((page) => page.slug).sort();
        expect(slugs).toEqual(expect.arrayContaining(["community-1-1", "community-1-2", "community-1-3", "community-1-hub"]));

        await store.writeObservation(tenantID, { rerunRef: "run-2", groupings: [{ candidateId: "community:1", memberEntityIds: members }], signature: EMPTY_SIGNATURE });
        await expect(new ReconcileStructure({ structureStore: store, config: CONFIG }).execute(tenantID)).resolves.toBeNull();
      });

      it("a candidate that shrinks below the match threshold is added under a free slug instead of violating UNIQUE(tenant_id, slug) on approve", async () => {
        const tenantID = randomUUID();
        const [e0, e1, e2] = entities(3) as [string, string, string];
        await observeAndApprove(tenantID, "run-1", [{ candidateId: "community:1", memberEntityIds: [e0, e1, e2] }]);

        // Same candidate id, now one member: Jaccard 1/3 < 0.5, so it matches no page.
        const second = await observeAndApprove(tenantID, "run-2", [{ candidateId: "community:1", memberEntityIds: [e0] }]);
        expect(second).not.toBeNull();

        const slugs = (await store.listPages(tenantID, {})).map((page) => page.slug);
        expect(new Set(slugs).size).toBe(slugs.length);
        expect(slugs).toContain("community-1");
        expect(slugs).toContain("community-1-2");
      });

      it("never writes a redirect from a slug to itself or from a slug that is live", async () => {
        const tenantID = randomUUID();
        const [e0, e1] = entities(2) as [string, string];
        await store.upsertPage(tenantID, { slug: "community-1", title: "C1", kind: "cluster", memberEntityIds: [e0], sidebarPath: "", status: "published", origin: "reconciled" });
        await store.upsertPage(tenantID, { slug: "misc", title: "Misc", kind: "cluster", memberEntityIds: [e0, e1], sidebarPath: "", status: "published", origin: "reconciled" });
        await observeAndApprove(tenantID, "run-1", [{ candidateId: "community:1", memberEntityIds: [e0] }]);

        const live = new Set((await store.listPages(tenantID, {})).map((page) => page.slug));
        for (const slug of ["community-1", "misc"]) {
          const redirect = await store.getRedirect(tenantID, slug);
          if (redirect !== null) {
            expect(redirect.newSlug).not.toBe(slug);
            expect(live.has(slug)).toBe(false);
          }
        }
      });
    });

    describe("wiki.structure_observation", () => {
      it("writeObservation upserts on (tenantId, rerunRef) — same row overwritten, never duplicated; listObservations orders newest-observedAt-first and honors limit", async () => {
        const tenantID = randomUUID();

        const overwriteEntityId = randomUUID();
        await store.writeObservation(tenantID, { rerunRef: "rerun-1", groupings: [], signature: EMPTY_SIGNATURE });
        await store.writeObservation(tenantID, {
          rerunRef: "rerun-2",
          groupings: [{ candidateId: "c1", memberEntityIds: [randomUUID()] }],
          signature: EMPTY_SIGNATURE,
        });
        await store.writeObservation(tenantID, {
          rerunRef: "rerun-1",
          groupings: [{ candidateId: "c2", memberEntityIds: [overwriteEntityId] }],
          signature: EMPTY_SIGNATURE,
        });

        const all = await store.listObservations(tenantID);
        expect(all).toHaveLength(2); // rerun-1 overwritten in place, not duplicated
        expect(all.map((o) => o.rerunRef).sort()).toEqual(["rerun-1", "rerun-2"]);
        const rerun1 = all.find((o) => o.rerunRef === "rerun-1");
        expect(rerun1?.groupings).toEqual([{ candidateId: "c2", memberEntityIds: [overwriteEntityId] }]);

        // Newest observedAt first.
        expect(new Date(all[0]!.observedAt).getTime()).toBeGreaterThanOrEqual(new Date(all[1]!.observedAt).getTime());

        const limited = await store.listObservations(tenantID, { limit: 1 });
        expect(limited).toHaveLength(1);
      });

      it("wiki.structure_observation's UNIQUE(tenant_id, rerun_ref) constraint rejects a raw duplicate INSERT — the DATABASE-LEVEL guarantee behind the adapter's upsert", async () => {
        const tenantID = randomUUID();
        await setupClient.query(
          `INSERT INTO wiki.structure_observation (tenant_id, rerun_ref, groupings, signature) VALUES ($1, 'dup-rerun', '[]', '{}');`,
          [tenantID],
        );

        await expect(
          setupClient.query(
            `INSERT INTO wiki.structure_observation (tenant_id, rerun_ref, groupings, signature) VALUES ($1, 'dup-rerun', '[]', '{}');`,
            [tenantID],
          ),
        ).rejects.toThrow(/duplicate key value violates unique constraint/);
      });
    });
  });

  describe("cross-tenant RLS (mandatory) — reuses tenancy's Phase-1 template, one case per wiki.* table", () => {
    /** Runs `sql` scoped to `tenantId` via the disposable, non-owner role — the RLS-enforcement proof (compose/CI's own connecting role commonly bypasses RLS as a superuser, per this file's header comment). */
    async function selectAsTenant<T extends QueryResultRow = QueryResultRow>(
      tenantId: string,
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const { rows } = await setupClient.query<T>(sql, params);
        return rows;
      } finally {
        await setupClient.query("COMMIT");
      }
    }

    /** Proves the fail-closed guarantee: with no SET LOCAL app.tenant_id at all, the query never returns another tenant's rows — it throws instead (either "unrecognized configuration parameter", on a session that has never touched the GUC, or a uuid cast failure against the post-transaction reset value on one that has — both are real production paths, and both fail closed). */
    async function expectFailsClosedWithoutTenantScope(sql: string, params: unknown[] = []): Promise<void> {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await expect(setupClient.query(sql, params)).rejects.toThrow();
      } finally {
        await setupClient.query("ROLLBACK");
      }
    }

    describe("wiki.tenant_config", () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const selectSql = "SELECT access_level FROM wiki.tenant_config WHERE tenant_id IN ($1, $2);";

      beforeAll(async () => {
        await setupClient.query(
          `INSERT INTO wiki.tenant_config (tenant_id, access_level, status) VALUES ($1, 'public', 'active'), ($2, 'confidential', 'active');`,
          [tenantA, tenantB],
        );
      });

      it("returns only the scoped tenant's row, and SET LOCAL does not leak into a later transaction re-scoped to the other tenant on the same reused connection", async () => {
        const rowsA = await selectAsTenant<{ access_level: string }>(tenantA, selectSql, [tenantA, tenantB]);
        expect(rowsA).toEqual([{ access_level: "public" }]);

        const rowsB = await selectAsTenant<{ access_level: string }>(tenantB, selectSql, [tenantA, tenantB]);
        expect(rowsB).toEqual([{ access_level: "confidential" }]);
      });

      it("fails closed when SET LOCAL app.tenant_id is missing", async () => {
        await expectFailsClosedWithoutTenantScope(selectSql, [tenantA, tenantB]);
      });
    });

    describe("wiki.page", () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const selectSql = "SELECT title FROM wiki.page WHERE slug IN ($1, $2);";

      beforeAll(async () => {
        await setupClient.query(
          `INSERT INTO wiki.page (tenant_id, slug, title, kind, member_entity_ids, sidebar_path, status, origin)
           VALUES ($1, 'rls-page-a', 'Tenant A Page', 'entity', '{}', '', 'published', 'reconciled'),
                  ($2, 'rls-page-b', 'Tenant B Page', 'entity', '{}', '', 'published', 'reconciled');`,
          [tenantA, tenantB],
        );
      });

      it("returns only the scoped tenant's row, and SET LOCAL does not leak into a later transaction re-scoped to the other tenant on the same reused connection", async () => {
        const rowsA = await selectAsTenant<{ title: string }>(tenantA, selectSql, ["rls-page-a", "rls-page-b"]);
        expect(rowsA).toEqual([{ title: "Tenant A Page" }]);

        const rowsB = await selectAsTenant<{ title: string }>(tenantB, selectSql, ["rls-page-a", "rls-page-b"]);
        expect(rowsB).toEqual([{ title: "Tenant B Page" }]);
      });

      it("fails closed when SET LOCAL app.tenant_id is missing", async () => {
        await expectFailsClosedWithoutTenantScope(selectSql, ["rls-page-a", "rls-page-b"]);
      });
    });

    describe("wiki.redirect", () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const selectSql = "SELECT new_slug FROM wiki.redirect WHERE old_slug IN ($1, $2);";

      beforeAll(async () => {
        await setupClient.query(
          `INSERT INTO wiki.redirect (tenant_id, old_slug, new_slug)
           VALUES ($1, 'rls-old-a', 'rls-new-a'), ($2, 'rls-old-b', 'rls-new-b');`,
          [tenantA, tenantB],
        );
      });

      it("returns only the scoped tenant's row, and SET LOCAL does not leak into a later transaction re-scoped to the other tenant on the same reused connection", async () => {
        const rowsA = await selectAsTenant<{ new_slug: string }>(tenantA, selectSql, ["rls-old-a", "rls-old-b"]);
        expect(rowsA).toEqual([{ new_slug: "rls-new-a" }]);

        const rowsB = await selectAsTenant<{ new_slug: string }>(tenantB, selectSql, ["rls-old-a", "rls-old-b"]);
        expect(rowsB).toEqual([{ new_slug: "rls-new-b" }]);
      });

      it("fails closed when SET LOCAL app.tenant_id is missing", async () => {
        await expectFailsClosedWithoutTenantScope(selectSql, ["rls-old-a", "rls-old-b"]);
      });
    });

    describe("wiki.structure_change_proposal", () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const selectSql = "SELECT reviewed_by FROM wiki.structure_change_proposal WHERE reviewed_by IN ($1, $2);";

      beforeAll(async () => {
        await setupClient.query(
          `INSERT INTO wiki.structure_change_proposal (tenant_id, diff, reviewed_by)
           VALUES ($1, '{"entries":[]}', 'rls-marker-a'), ($2, '{"entries":[]}', 'rls-marker-b');`,
          [tenantA, tenantB],
        );
      });

      it("returns only the scoped tenant's row, and SET LOCAL does not leak into a later transaction re-scoped to the other tenant on the same reused connection", async () => {
        const rowsA = await selectAsTenant<{ reviewed_by: string }>(tenantA, selectSql, [
          "rls-marker-a",
          "rls-marker-b",
        ]);
        expect(rowsA).toEqual([{ reviewed_by: "rls-marker-a" }]);

        const rowsB = await selectAsTenant<{ reviewed_by: string }>(tenantB, selectSql, [
          "rls-marker-a",
          "rls-marker-b",
        ]);
        expect(rowsB).toEqual([{ reviewed_by: "rls-marker-b" }]);
      });

      it("fails closed when SET LOCAL app.tenant_id is missing", async () => {
        await expectFailsClosedWithoutTenantScope(selectSql, ["rls-marker-a", "rls-marker-b"]);
      });
    });

    describe("wiki.structure_observation", () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const selectSql = "SELECT rerun_ref FROM wiki.structure_observation WHERE rerun_ref IN ($1, $2);";

      beforeAll(async () => {
        await setupClient.query(
          `INSERT INTO wiki.structure_observation (tenant_id, rerun_ref, groupings, signature)
           VALUES ($1, 'rls-rerun-a', '[]', '{}'), ($2, 'rls-rerun-b', '[]', '{}');`,
          [tenantA, tenantB],
        );
      });

      it("returns only the scoped tenant's row, and SET LOCAL does not leak into a later transaction re-scoped to the other tenant on the same reused connection", async () => {
        const rowsA = await selectAsTenant<{ rerun_ref: string }>(tenantA, selectSql, [
          "rls-rerun-a",
          "rls-rerun-b",
        ]);
        expect(rowsA).toEqual([{ rerun_ref: "rls-rerun-a" }]);

        const rowsB = await selectAsTenant<{ rerun_ref: string }>(tenantB, selectSql, [
          "rls-rerun-a",
          "rls-rerun-b",
        ]);
        expect(rowsB).toEqual([{ rerun_ref: "rls-rerun-b" }]);
      });

      it("fails closed when SET LOCAL app.tenant_id is missing", async () => {
        await expectFailsClosedWithoutTenantScope(selectSql, ["rls-rerun-a", "rls-rerun-b"]);
      });
    });
  });
});
