// Unit coverage for PgStructureStore's own guard-clause branches
// (rule-testing rule 1 — new logic with a real invariant — and rule 9, "edge
// cases belong at the cheapest layer"). pg-structure-store.integration.test.ts
// (the package's one Postgres integration suite) only drives happy-path CRUD
// sequences against a real Postgres — none of these "no such row" defensive
// throws are reachable there without deliberately corrupting setup, so they
// belong here instead, against a fake `PgConnection` (pg-pool.ts's own stated
// design intent: "so this stays trivially fakeable in unit tests").
//
// Every fake pool/tenant resolver below always resolves `{ ok: true,
// dbTarget: null }` — tenant-resolution/pool-selection branches are already
// covered by tenant-scoped.test.ts; this file only cares about what
// PgStructureStore itself does with the rows a query returns.

import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import type { ApproveStructureChangeInput, PageWrite } from "../../domain/dtos.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgStructureStore } from "./pg-structure-store.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

const alwaysOkResolver: TenantResolver = {
  resolve: async () => ({ ok: true, dbTarget: null }),
};

/** BEGIN/the tenant-scoping `set_config`/COMMIT/ROLLBACK are transaction
 * bookkeeping every method issues via `withTenantScopedConnection` (via
 * `SET_LOCAL_TENANT_ID_SQL` — `@knowhow/tenancy`'s
 * `SELECT set_config('app.tenant_id', $1, true)`) before its own query
 * runs — every fake handler below only cares about the one statement under
 * test, so this no-ops the rest. */
function isTransactionBookkeeping(sql: string): boolean {
  const trimmed = sql.trim();
  return (
    /^BEGIN$/i.test(trimmed) ||
    /^COMMIT$/i.test(trimmed) ||
    /^ROLLBACK$/i.test(trimmed) ||
    /^SELECT set_config\(/i.test(trimmed)
  );
}

function makeStore(handler: (sql: string, params: unknown[] | undefined) => { rows: unknown[] }): PgStructureStore {
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      if (isTransactionBookkeeping(sql)) {
        return { rows: [] as never[] };
      }
      return handler(sql, params) as { rows: never[] };
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  return new PgStructureStore({ default: pool }, alwaysOkResolver);
}

const FRONT_DOOR_PAGE: PageWrite = {
  slug: "home",
  title: "Home",
  kind: "front_door",
  memberEntityIds: [],
  sidebarPath: "",
  status: "published",
  origin: "manual",
};

describe("PgStructureStore.upsertPage", () => {
  it("throws when updating a page id that does not exist for the tenant", async () => {
    const store = makeStore((sql) => {
      if (/^UPDATE wiki\.page/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(
      store.upsertPage(TENANT_ID, {
        id: "22222222-2222-2222-2222-222222222222",
        slug: "missing",
        title: "Missing",
        kind: "entity",
        memberEntityIds: [],
        sidebarPath: "",
        status: "published",
        origin: "manual",
      }),
    ).rejects.toThrow(/no such page/);
  });
});

describe("PgStructureStore.activateTenant", () => {
  it("throws when no wiki.tenant_config row exists yet for the tenant", async () => {
    const store = makeStore((sql) => {
      if (/^UPDATE wiki\.tenant_config/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(store.activateTenant(TENANT_ID, FRONT_DOOR_PAGE)).rejects.toThrow(
      /call upsertTenantConfig first/,
    );
  });

  it("throws when the front_door page was neither inserted (DO NOTHING) nor found by the fallback select", async () => {
    const store = makeStore((sql) => {
      if (/^UPDATE wiki\.tenant_config/.test(sql.trim())) {
        return {
          rows: [
            {
              tenant_id: TENANT_ID,
              access_level: "internal",
              status: "active",
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
        };
      }
      if (/^INSERT INTO wiki\.page/.test(sql.trim())) {
        return { rows: [] }; // ON CONFLICT ... DO NOTHING hit, no row returned
      }
      if (/^SELECT \* FROM wiki\.page WHERE tenant_id = \$1 AND kind = 'front_door'/.test(sql.trim())) {
        return { rows: [] }; // no existing front_door page either — inconsistent state
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(store.activateTenant(TENANT_ID, FRONT_DOOR_PAGE)).rejects.toThrow(
      /neither inserted nor found/,
    );
  });
});

describe("PgStructureStore.approveStructureChange", () => {
  const input: ApproveStructureChangeInput = {
    proposalId: "33333333-3333-3333-3333-333333333333",
    reviewedBy: "reviewer@example.com",
    pages: [],
    redirects: [],
    retiredPageIds: [],
  };

  it("throws when the proposal id does not exist for the tenant", async () => {
    const store = makeStore((sql) => {
      if (/^UPDATE wiki\.structure_change_proposal\s+SET status = 'approved'/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(store.approveStructureChange(TENANT_ID, input)).rejects.toThrow(/no such proposal/);
  });

  it("deletes every retiredPageIds row in the same transaction as the page upserts and redirects (FR6)", async () => {
    const retiredId = "44444444-4444-4444-4444-444444444444";
    const deletedIds: unknown[][] = [];
    const store = makeStore((sql, params) => {
      const trimmed = sql.trim();
      if (/^DELETE FROM wiki\.page/.test(trimmed)) {
        deletedIds.push(params!);
        return { rows: [] };
      }
      if (/^UPDATE wiki\.structure_change_proposal\s+SET status = 'approved'/.test(trimmed)) {
        return {
          rows: [
            {
              id: input.proposalId,
              tenant_id: TENANT_ID,
              diff: { entries: [] },
              proposed_at: new Date().toISOString(),
              status: "approved",
              reviewed_by: input.reviewedBy,
              reviewed_at: new Date().toISOString(),
            },
          ],
        };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await store.approveStructureChange(TENANT_ID, { ...input, retiredPageIds: [retiredId] });

    expect(deletedIds).toEqual([[TENANT_ID, retiredId]]);
  });

  it("guards the status flip with 'AND status = pending' so a concurrent reject can't be silently overwritten", async () => {
    // Simulates the losing side of a check-then-act race: a concurrent
    // reject already flipped the row's status away from 'pending' between
    // this call's own earlier getProposal() read and this UPDATE. Without
    // the SQL-level status guard, this UPDATE would match on id alone and
    // overwrite the reject with 'approved' — the guard makes it match zero
    // rows instead, so the whole transaction (including the page
    // deletes/upserts already run above) rolls back.
    let capturedApproveSql: string | undefined;
    const store = makeStore((sql) => {
      const trimmed = sql.trim();
      if (/^UPDATE wiki\.structure_change_proposal\s+SET status = 'approved'/.test(trimmed)) {
        capturedApproveSql = trimmed;
        return { rows: [] }; // 0 rows: status was no longer 'pending'
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(store.approveStructureChange(TENANT_ID, input)).rejects.toThrow(
      /no such proposal, or it is no longer pending/,
    );
    expect(capturedApproveSql).toMatch(/AND status = 'pending'/);
  });
});

describe("PgStructureStore.rejectStructureChange", () => {
  it("throws when the proposal id does not exist for the tenant", async () => {
    const store = makeStore((sql) => {
      if (/^UPDATE wiki\.structure_change_proposal\s+SET status = 'rejected'/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(
      store.rejectStructureChange(
        TENANT_ID,
        "44444444-4444-4444-4444-444444444444",
        "reviewer@example.com",
      ),
    ).rejects.toThrow(/no such proposal/);
  });

  it("guards the status flip with 'AND status = pending' so a concurrent approve can't be silently overwritten", async () => {
    // Mirrors the approve-side test above: a concurrent approve already
    // flipped the row's status away from 'pending' between this call's own
    // earlier getProposal() read and this UPDATE. The guard makes this
    // UPDATE match zero rows instead of overwriting the approve with
    // 'rejected' (which would falsely suggest wiki.page/wiki.redirect were
    // never touched, when the concurrent approve's transaction already
    // committed those writes).
    let capturedRejectSql: string | undefined;
    const store = makeStore((sql) => {
      const trimmed = sql.trim();
      if (/^UPDATE wiki\.structure_change_proposal\s+SET status = 'rejected'/.test(trimmed)) {
        capturedRejectSql = trimmed;
        return { rows: [] }; // 0 rows: status was no longer 'pending'
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(
      store.rejectStructureChange(TENANT_ID, "33333333-3333-3333-3333-333333333333", "reviewer@example.com"),
    ).rejects.toThrow(/no such proposal, or it is no longer pending/);
    expect(capturedRejectSql).toMatch(/AND status = 'pending'/);
  });
});
