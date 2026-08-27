// Unit coverage for PgConflictAdmin (rule-testing rule 1 — "new logic
// requires a unit test in the same change"; rule 4 — fakes/mocks only at
// ports, so this fakes PgPoolClient/TenantResolver, the ports this adapter
// sits behind, not indexing's own types). Mirrors pg-community-store.test.ts's
// fake-pool convention and supersession-write.test.ts's SQL-substring
// responder pattern. No real Postgres here — a later stage adds
// pg-conflict-admin.integration.test.ts against a real database (rule 7).

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { ConflictAlreadyResolvedError, PgConflictAdmin } from "./pg-conflict-admin.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONFLICT_ID = "22222222-2222-2222-2222-222222222222";
const FACT_A_ID = "33333333-3333-3333-3333-333333333333";
const FACT_B_ID = "44444444-4444-4444-4444-444444444444";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

interface RecordedQuery {
  sql: string;
  params?: unknown[];
}

function fakeStore(
  responder: (sql: string, params?: unknown[]) => { rows: unknown[] },
): { store: PgConflictAdmin; calls: RecordedQuery[] } {
  const calls: RecordedQuery[] = [];
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return responder(sql, params) as never;
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  const store = new PgConflictAdmin({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));
  return { store, calls };
}

describe("PgConflictAdmin.listConflicts", () => {
  it("queries fact_conflicts scoped to the tenant with null filters/cursor when none are given", async () => {
    const { store, calls } = fakeStore(() => ({ rows: [] }));

    await store.listConflicts({ tenantId: TENANT_ID, limit: 20 });

    const select = calls.find((c) => c.sql.includes("FROM fact_conflicts fcf"));
    expect(select?.params).toEqual([TENANT_ID, null, null, null, null, 21]);
  });

  const CURSOR_ROW_ID = "55555555-5555-5555-5555-555555555555";

  it("passes disposition/status filters and a decoded cursor through as query params", async () => {
    const { store, calls } = fakeStore(() => ({ rows: [] }));
    const cursor = Buffer.from(
      JSON.stringify({ detectedAt: "2026-08-01T00:00:00.000Z", id: CURSOR_ROW_ID }),
      "utf8",
    ).toString("base64");

    await store.listConflicts({
      tenantId: TENANT_ID,
      disposition: "unresolved",
      status: "active",
      limit: 10,
      cursor,
    });

    const select = calls.find((c) => c.sql.includes("FROM fact_conflicts fcf"));
    expect(select?.params).toEqual([
      TENANT_ID,
      "unresolved",
      "active",
      "2026-08-01T00:00:00.000Z",
      CURSOR_ROW_ID,
      11,
    ]);
  });

  it("rejects a cursor whose id isn't a valid UUID instead of letting it reach $5::uuid (code-review finding)", async () => {
    const { store } = fakeStore(() => ({ rows: [] }));
    const cursor = Buffer.from(
      JSON.stringify({ detectedAt: "2026-08-01T00:00:00.000Z", id: "not-a-uuid" }),
      "utf8",
    ).toString("base64");

    await expect(store.listConflicts({ tenantId: TENANT_ID, limit: 10, cursor })).rejects.toThrow(
      /malformed ConflictAdmin\.listConflicts cursor/,
    );
  });

  it("joins fact_context twice (once per fact_a_id/fact_b_id) and to chunks/propositions for excerpts", async () => {
    const { store, calls } = fakeStore(() => ({ rows: [] }));

    await store.listConflicts({ tenantId: TENANT_ID, limit: 20 });

    const select = calls.find((c) => c.sql.includes("FROM fact_conflicts fcf"))!;
    expect(select.sql).toMatch(/JOIN fact_context fca ON fca\.id = fcf\.fact_a_id/);
    expect(select.sql).toMatch(/JOIN fact_context fcb ON fcb\.id = fcf\.fact_b_id/);
    expect(select.sql).toMatch(/LEFT JOIN chunks fca_chunk/);
    expect(select.sql).toMatch(/LEFT JOIN propositions fca_prop/);
    expect(select.sql).toMatch(/LEFT JOIN chunks fcb_chunk/);
    expect(select.sql).toMatch(/LEFT JOIN propositions fcb_prop/);
    expect(select.sql).toMatch(/ORDER BY fcf\.detected_at DESC, fcf\.id DESC/);
  });

  it("maps a row to a ConflictSummary, using the chunk excerpt when subject_type is 'chunk'", async () => {
    const { store } = fakeStore((sql) => {
      if (sql.includes("FROM fact_conflicts fcf")) {
        return {
          rows: [
            {
              id: CONFLICT_ID,
              disposition: "unresolved",
              status: "active",
              reasoning: "these two facts disagree on the timeout value",
              detected_at: "2026-08-01T12:00:00.000Z",
              resolved_at: null,
              fact_a_type: "chunk",
              fact_a_id: FACT_A_ID,
              fact_a_excerpt: "the API timeout is 30s",
              fact_b_type: "chunk",
              fact_b_id: FACT_B_ID,
              fact_b_excerpt: "the API timeout is 10s",
            },
          ],
        };
      }
      return { rows: [] };
    });

    const result = await store.listConflicts({ tenantId: TENANT_ID, limit: 20 });

    expect(result.items).toEqual([
      {
        id: CONFLICT_ID,
        factA: { ref: { type: "chunk", id: FACT_A_ID }, excerpt: "the API timeout is 30s" },
        factB: { ref: { type: "chunk", id: FACT_B_ID }, excerpt: "the API timeout is 10s" },
        disposition: "unresolved",
        reasoning: "these two facts disagree on the timeout value",
        detectedAt: "2026-08-01T12:00:00.000Z",
        status: "active",
        resolvedAt: null,
      },
    ]);
    expect(result.nextCursor).toBeUndefined();
  });

  it("truncates a long excerpt and marks it with an ellipsis", async () => {
    const longContent = "x".repeat(500);
    const { store } = fakeStore((sql) => {
      if (sql.includes("FROM fact_conflicts fcf")) {
        return {
          rows: [
            {
              id: CONFLICT_ID,
              disposition: "unresolved",
              status: "active",
              reasoning: "r",
              detected_at: "2026-08-01T12:00:00.000Z",
              resolved_at: null,
              fact_a_type: "chunk",
              fact_a_id: FACT_A_ID,
              fact_a_excerpt: longContent,
              fact_b_type: "proposition",
              fact_b_id: FACT_B_ID,
              fact_b_excerpt: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const result = await store.listConflicts({ tenantId: TENANT_ID, limit: 20 });

    expect(result.items[0]!.factA.excerpt.length).toBeLessThan(longContent.length);
    expect(result.items[0]!.factA.excerpt.endsWith("…")).toBe(true);
    // A null excerpt (e.g. a link-subject fact_context row, which never
    // actually occurs in practice — see this adapter's own header comment)
    // degrades to an empty string, never null, per ConflictSummary's
    // `excerpt: string` contract.
    expect(result.items[0]!.factB.excerpt).toBe("");
  });

  it("mints an opaque nextCursor from the last row's (detected_at, id) when more rows exist", async () => {
    const overfetchedRows = Array.from({ length: 21 }, (_, i) => ({
      id: `row-${i}`,
      disposition: "unresolved",
      status: "active",
      reasoning: "r",
      detected_at: `2026-08-${String(21 - i).padStart(2, "0")}T00:00:00.000Z`,
      resolved_at: null,
      fact_a_type: "chunk",
      fact_a_id: FACT_A_ID,
      fact_a_excerpt: "a",
      fact_b_type: "chunk",
      fact_b_id: FACT_B_ID,
      fact_b_excerpt: "b",
    }));
    const { store } = fakeStore((sql) => {
      if (sql.includes("FROM fact_conflicts fcf")) {
        return { rows: overfetchedRows };
      }
      return { rows: [] };
    });

    const result = await store.listConflicts({ tenantId: TENANT_ID, limit: 20 });

    expect(result.items).toHaveLength(20);
    expect(result.nextCursor).toBeDefined();
    const decoded: unknown = JSON.parse(Buffer.from(result.nextCursor!, "base64").toString("utf8"));
    expect(decoded).toEqual({ detectedAt: "2026-08-02T00:00:00.000Z", id: "row-19" });
  });
});

describe("PgConflictAdmin.dismissConflict", () => {
  it("updates status/admin_note/resolved_at, gated on disposition='unresolved' AND status='active'", async () => {
    const { store, calls } = fakeStore((sql) => {
      if (sql.includes("UPDATE fact_conflicts")) {
        return { rows: [{ id: CONFLICT_ID }] };
      }
      return { rows: [] };
    });

    await store.dismissConflict({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "not a real conflict" });

    const update = calls.find((c) => c.sql.includes("UPDATE fact_conflicts"))!;
    expect(update.sql).toMatch(/SET status = 'dismissed', admin_note = \$3, resolved_at = now\(\)/);
    expect(update.sql).toMatch(/disposition = 'unresolved' AND status = 'active'/);
    expect(update.params).toEqual([TENANT_ID, CONFLICT_ID, "not a real conflict"]);
  });

  it("throws ConflictAlreadyResolvedError when the UPDATE affects 0 rows", async () => {
    const { store } = fakeStore(() => ({ rows: [] }));

    await expect(
      store.dismissConflict({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" }),
    ).rejects.toBeInstanceOf(ConflictAlreadyResolvedError);
  });

  it("ConflictAlreadyResolvedError names the conflict id and 'dismissed' action, with the exact message", async () => {
    const { store } = fakeStore(() => ({ rows: [] }));

    let caught: unknown;
    try {
      await store.dismissConflict({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConflictAlreadyResolvedError);
    const error = caught as ConflictAlreadyResolvedError;
    expect(error.action).toBe("dismissed");
    expect(error.message).toBe(
      `fact_conflicts row "${CONFLICT_ID}" cannot be dismissed: it is not in the expected active/matching-` +
        `disposition state (already dismissed/reverted by another admin, or superseded by a later reconciliation ` +
        `sweep) — surface as the "already resolved" 409-shaped error, spec-reconciliation.md's "Race/already-` +
        `acted-on" UX rule`,
    );
  });
});

describe("PgConflictAdmin.revertResolution", () => {
  it("throws ConflictAlreadyResolvedError when no active supersede/split_scope row matches", async () => {
    const { store } = fakeStore(() => ({ rows: [] }));

    await expect(
      store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" }),
    ).rejects.toBeInstanceOf(ConflictAlreadyResolvedError);
  });

  it("selects the candidate row FOR UPDATE, scoped to active supersede/split_scope dispositions", async () => {
    const { store, calls } = fakeStore((sql) => {
      if (sql.includes("SELECT id, fact_a_id, fact_b_id, disposition, previous_scopes, narrowed_fact_id")) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    await store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" }).catch(() => {});

    const select = calls.find((c) => c.sql.includes("SELECT id, fact_a_id, fact_b_id, disposition, previous_scopes"))!;
    expect(select.sql).toMatch(/status = 'active' AND disposition IN \('supersede', 'split_scope'\)/);
    expect(select.sql).toMatch(/FOR UPDATE/);
    expect(select.params).toEqual([TENANT_ID, CONFLICT_ID]);
  });

  describe("disposition = 'supersede'", () => {
    function fakeSupersedeStore(): { store: PgConflictAdmin; calls: RecordedQuery[] } {
      return fakeStore((sql) => {
        if (sql.includes("SELECT id, fact_a_id, fact_b_id, disposition, previous_scopes, narrowed_fact_id")) {
          return {
            rows: [
              {
                id: CONFLICT_ID,
                fact_a_id: FACT_A_ID,
                fact_b_id: FACT_B_ID,
                disposition: "supersede",
                previous_scopes: null,
                narrowed_fact_id: null,
              },
            ],
          };
        }
        return { rows: [] };
      });
    }

    it("deletes the fact_supersessions edge checking both orderings of the pair", async () => {
      const { store, calls } = fakeSupersedeStore();

      await store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "wrong call" });

      const del = calls.find((c) => c.sql.includes("DELETE FROM fact_supersessions"))!;
      expect(del.sql).toMatch(/superseding_id = \$2 AND superseded_id = \$3/);
      expect(del.sql).toMatch(/superseding_id = \$3 AND superseded_id = \$2/);
      expect(del.params).toEqual([TENANT_ID, FACT_A_ID, FACT_B_ID]);
    });

    it("marks the fact_conflicts row reverted with the admin note", async () => {
      const { store, calls } = fakeSupersedeStore();

      await store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "wrong call" });

      const markReverted = calls.find((c) => c.sql.includes("SET status = 'reverted'"))!;
      expect(markReverted.params).toEqual([TENANT_ID, CONFLICT_ID, "wrong call"]);
    });

    it("never touches fact_context for a supersede revert", async () => {
      const { store, calls } = fakeSupersedeStore();

      await store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" });

      expect(calls.some((c) => c.sql.includes("UPDATE fact_context"))).toBe(false);
    });
  });

  describe("disposition = 'split_scope'", () => {
    function fakeSplitScopeStore(
      factScopeRows: Array<{ id: string; scopes: string[] }>,
      narrowedFactId: string | null = FACT_B_ID,
    ): {
      store: PgConflictAdmin;
      calls: RecordedQuery[];
    } {
      return fakeStore((sql) => {
        if (sql.includes("SELECT id, fact_a_id, fact_b_id, disposition, previous_scopes, narrowed_fact_id")) {
          return {
            rows: [
              {
                id: CONFLICT_ID,
                fact_a_id: FACT_A_ID,
                fact_b_id: FACT_B_ID,
                disposition: "split_scope",
                previous_scopes: ["global"],
                narrowed_fact_id: narrowedFactId,
              },
            ],
          };
        }
        if (sql.includes("SELECT id, scopes FROM fact_context")) {
          return { rows: factScopeRows };
        }
        return { rows: [] };
      });
    }

    // `narrowed_fact_id` (migrations/0013, 2026-08-06 final verification
    // pass) is now the sole source of which fact to restore — RESOLVED a
    // real bug in the prior "whichever fact's current scopes differ from
    // the snapshot" heuristic, which picked the WRONG fact whenever the
    // untouched PEER's own current scopes also happened to differ in shape
    // from previous_scopes (the common case). Both fixtures below now
    // assert the SAME behavior — restore whichever fact narrowed_fact_id
    // names — regardless of what either fact's current scopes happen to be.
    it("restores the fact named by narrowed_fact_id, not a scopes-comparison heuristic", async () => {
      const { store, calls } = fakeSplitScopeStore(
        [
          { id: FACT_A_ID, scopes: ["global"] },
          { id: FACT_B_ID, scopes: ["group:eu"] },
        ],
        FACT_B_ID,
      );

      await store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "over-narrowed" });

      const restore = calls.find((c) => c.sql.includes("UPDATE fact_context SET scopes"))!;
      expect(restore.params).toEqual([TENANT_ID, FACT_B_ID, ["global"]]);
    });

    it("restores fact_a when narrowed_fact_id names fact_a, even if fact_a's current scopes happen to equal the snapshot", async () => {
      const { store, calls } = fakeSplitScopeStore(
        [
          { id: FACT_A_ID, scopes: ["global"] }, // happens to already equal previous_scopes
          { id: FACT_B_ID, scopes: ["group:eu"] },
        ],
        FACT_A_ID,
      );

      await store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "over-narrowed" });

      const restore = calls.find((c) => c.sql.includes("UPDATE fact_context SET scopes"))!;
      expect(restore.params).toEqual([TENANT_ID, FACT_A_ID, ["global"]]);
    });

    it("marks the fact_conflicts row reverted after restoring scopes", async () => {
      const { store, calls } = fakeSplitScopeStore(
        [
          { id: FACT_A_ID, scopes: ["global"] },
          { id: FACT_B_ID, scopes: ["group:eu"] },
        ],
        FACT_B_ID,
      );

      await store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "over-narrowed" });

      const restoreIndex = calls.findIndex((c) => c.sql.includes("UPDATE fact_context SET scopes"));
      const markRevertedIndex = calls.findIndex((c) => c.sql.includes("SET status = 'reverted'"));
      expect(restoreIndex).toBeGreaterThanOrEqual(0);
      expect(markRevertedIndex).toBeGreaterThan(restoreIndex);
    });

    it("throws (not ConflictAlreadyResolvedError) when previous_scopes is unexpectedly null", async () => {
      const { store } = fakeStore((sql) => {
        if (sql.includes("SELECT id, fact_a_id, fact_b_id, disposition, previous_scopes, narrowed_fact_id")) {
          return {
            rows: [
              {
                id: CONFLICT_ID,
                fact_a_id: FACT_A_ID,
                fact_b_id: FACT_B_ID,
                disposition: "split_scope",
                previous_scopes: null,
                narrowed_fact_id: FACT_B_ID,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const result = store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" });

      await expect(result).rejects.toThrow(/previous_scopes/);
      await expect(result).rejects.not.toBeInstanceOf(ConflictAlreadyResolvedError);
    });

    it("throws (not ConflictAlreadyResolvedError) when narrowed_fact_id is unexpectedly null", async () => {
      const { store } = fakeSplitScopeStore(
        [
          { id: FACT_A_ID, scopes: ["global"] },
          { id: FACT_B_ID, scopes: ["group:eu"] },
        ],
        null,
      );

      const result = store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" });

      await expect(result).rejects.toThrow(/narrowed_fact_id/);
      await expect(result).rejects.not.toBeInstanceOf(ConflictAlreadyResolvedError);
    });
  });

  it("wraps every step in BEGIN...COMMIT via the shared resolve-then-acquire sequence", async () => {
    const executedSql: string[] = [];
    const { store } = fakeStore((sql) => {
      executedSql.push(sql);
      if (sql.includes("SELECT id, fact_a_id, fact_b_id, disposition, previous_scopes, narrowed_fact_id")) {
        return {
          rows: [
            {
              id: CONFLICT_ID,
              fact_a_id: FACT_A_ID,
              fact_b_id: FACT_B_ID,
              disposition: "supersede",
              previous_scopes: null,
              narrowed_fact_id: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    await store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" });

    expect(executedSql[0]).toBe("BEGIN");
    expect(executedSql).toContain("COMMIT");
  });

  it("propagates a tenant-resolution failure instead of acting", async () => {
    const client: PgPoolClient = { query: async () => ({ rows: [] as never[] }), release: () => {} };
    const pool: PgPool = { connect: async () => client };
    const store = new PgConflictAdmin({ default: pool }, fakeTenantResolver({ ok: false, reason: "not_found" }));

    await expect(store.revertResolution({ tenantId: TENANT_ID, conflictId: CONFLICT_ID, note: "n" })).rejects.toThrow(
      /not_found/,
    );
  });
});
