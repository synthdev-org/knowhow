// Unit coverage for PgCommunityStore (rule-testing rule 1), mirroring
// pg-raptor-store.test.ts's fake-pool convention. The real-DB proof (real
// joins, real RLS, a real `vector` column round-tripping) lives in the one
// integration suite (postgres-adapters.integration.test.ts).

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { CommunityWrite } from "../../domain/community-store.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgCommunityStore } from "./pg-community-store.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

describe("PgCommunityStore.resolveEntityTenant", () => {
  it("returns the tenant id resolved by resolve_entity_tenant, without going through withTenantScopedConnection", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [{ tenant_id: TENANT_ID }] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const result = await store.resolveEntityTenant("entity-1");

    expect(result).toBe(TENANT_ID);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toMatch(/resolve_entity_tenant/);
    expect(calls[0]!.params).toEqual(["entity-1"]);
  });

  it("returns null when resolve_entity_tenant reports no tenant", async () => {
    const client: PgPoolClient = {
      query: async () => ({ rows: [{ tenant_id: null }] as never[] }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(store.resolveEntityTenant("missing-entity")).resolves.toBeNull();
  });

  it("always releases the connection, even though it never opens a transaction", async () => {
    let released = false;
    const client: PgPoolClient = {
      query: async () => ({ rows: [{ tenant_id: TENANT_ID }] as never[] }),
      release: () => {
        released = true;
      },
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.resolveEntityTenant("entity-1");

    expect(released).toBe(true);
  });
});

describe("PgCommunityStore.loadEntities", () => {
  it("returns {id,type,name} for the requested entity ids, scoped to the tenant", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (/FROM entities/i.test(sql)) {
          return { rows: [{ id: "e1", type: "service", name: "billing-api" }] as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const entities = await store.loadEntities(TENANT_ID, ["e1"]);

    expect(entities).toEqual([{ id: "e1", type: "service", name: "billing-api" }]);
    const selectCall = calls.find((c) => /FROM entities/i.test(c.sql));
    expect(selectCall?.params).toEqual([TENANT_ID, ["e1"]]);
  });

  it("returns [] without acquiring a connection when entityIds is empty", async () => {
    const pool: PgPool = {
      connect: async () => {
        throw new Error("no connection should have been acquired for an empty entityIds list");
      },
    };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(store.loadEntities(TENANT_ID, [])).resolves.toEqual([]);
  });
});

describe("PgCommunityStore.loadLinkSensitivities", () => {
  it("returns the sensitivity of every fact_context row for a link touching the given entities", async () => {
    const client: PgPoolClient = {
      query: async (sql: string) => {
        if (/FROM links/i.test(sql)) {
          return { rows: [{ sensitivity: "internal" }, { sensitivity: "confidential" }] as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const sensitivities = await store.loadLinkSensitivities(TENANT_ID, ["e1", "e2"]);

    expect(sensitivities).toEqual(["internal", "confidential"]);
  });

  it("returns [] without acquiring a connection when entityIds is empty", async () => {
    const pool: PgPool = {
      connect: async () => {
        throw new Error("no connection should have been acquired for an empty entityIds list");
      },
    };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(store.loadLinkSensitivities(TENANT_ID, [])).resolves.toEqual([]);
  });
});

describe("PgCommunityStore.saveCommunity", () => {
  function communityWrite(overrides: Partial<CommunityWrite> = {}): CommunityWrite {
    return {
      level: 0,
      communityId: "louvain-community-0",
      title: null,
      content: "a synthesized community summary",
      entityIds: ["e1", "e2"],
      sensitivity: "confidential",
      embedding: [0.1, 0.2],
      embeddingModel: "test-model",
      ...overrides,
    };
  }

  it("inserts the communities row with sensitivity recorded in metadata, then the embeddings row", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (/INSERT INTO communities/i.test(sql)) {
          return { rows: [{ id: "new-community-id" }] as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const id = await store.saveCommunity(TENANT_ID, communityWrite());

    expect(id).toBe("new-community-id");

    const communityInsert = calls.find((c) => /INSERT INTO communities/i.test(c.sql));
    expect(communityInsert?.params).toEqual([
      TENANT_ID,
      0,
      "louvain-community-0",
      null,
      "a synthesized community summary",
      ["e1", "e2"],
      JSON.stringify({ sensitivity: "confidential" }),
    ]);

    const embeddingInsert = calls.find((c) => /INSERT INTO embeddings/i.test(c.sql));
    expect(embeddingInsert?.params).toEqual([TENANT_ID, "community", "new-community-id", "[0.1,0.2]", "test-model"]);
  });

  it("wraps the write in BEGIN...COMMIT via the shared resolve-then-acquire sequence", async () => {
    const executedSql: string[] = [];
    const client: PgPoolClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        if (/INSERT INTO communities/i.test(sql)) {
          return { rows: [{ id: "c1" }] as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.saveCommunity(TENANT_ID, communityWrite());

    expect(executedSql[0]).toBe("BEGIN");
    expect(executedSql).toContain("COMMIT");
  });

  it("propagates a tenant-resolution failure instead of writing", async () => {
    const client: PgPoolClient = { query: async () => ({ rows: [] as never[] }), release: () => {} };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: false, reason: "not_found" }));

    await expect(store.saveCommunity(TENANT_ID, communityWrite())).rejects.toThrow(/not_found/);
  });
});

describe("PgCommunityStore.clearCommunities", () => {
  it("deletes both the embeddings rows (source_type='community') and the communities rows, scoped to the tenant", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.clearCommunities(TENANT_ID);

    const embeddingsDelete = calls.find((c) => /DELETE FROM embeddings/i.test(c.sql));
    expect(embeddingsDelete?.sql).toMatch(/source_type = 'community'/);
    expect(embeddingsDelete?.params).toEqual([TENANT_ID]);

    const communitiesDelete = calls.find((c) => /DELETE FROM communities/i.test(c.sql));
    expect(communitiesDelete?.params).toEqual([TENANT_ID]);

    const embeddingsIndex = calls.findIndex((c) => /DELETE FROM embeddings/i.test(c.sql));
    const communitiesIndex = calls.findIndex((c) => /DELETE FROM communities/i.test(c.sql));
    expect(embeddingsIndex).toBeLessThan(communitiesIndex);
  });

  it("wraps both deletes in BEGIN...COMMIT via the shared resolve-then-acquire sequence", async () => {
    const executedSql: string[] = [];
    const client: PgPoolClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.clearCommunities(TENANT_ID);

    expect(executedSql[0]).toBe("BEGIN");
    expect(executedSql).toContain("COMMIT");
  });

  it("propagates a tenant-resolution failure instead of deleting", async () => {
    const client: PgPoolClient = { query: async () => ({ rows: [] as never[] }), release: () => {} };
    const pool: PgPool = { connect: async () => client };
    const store = new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: false, reason: "not_found" }));

    await expect(store.clearCommunities(TENANT_ID)).rejects.toThrow(/not_found/);
  });
});

describe("PgCommunityStore.loadPolicyExcludedEntityIds (container indexing policy, Phase 3)", () => {
  function recordingStore(rows: unknown[]) {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: rows as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    return { calls, store: new PgCommunityStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null })) };
  }

  it("returns the flagged entity ids, checking both durable provenance and the legacy last-seen stamp", async () => {
    const { calls, store } = recordingStore([{ id: "e2" }]);

    await expect(store.loadPolicyExcludedEntityIds(TENANT_ID, ["e1", "e2"])).resolves.toEqual(["e2"]);

    const select = calls.find((c) => /entity_documents/i.test(c.sql))!;
    expect(select.sql).toMatch(/lastSeenDocumentId/);
    expect(select.sql).not.toMatch(/d\.id::text/);
    // Set-based: starts from the tenant's flagged documents (partial index), then joins entity_documents.
    expect(select.sql).toMatch(/WITH flagged AS \(\s*SELECT id FROM documents WHERE tenant_id = \$1 AND \(llm_enrichment = false OR visibility IN \('private', 'group'\)\)/);
    expect(select.sql).toMatch(/FROM flagged f\s+JOIN entity_documents ed ON ed\.tenant_id = \$1 AND ed\.document_id = f\.id/);
    // The write-time copy only counts once the document is gone.
    expect(select.sql).toMatch(/ed\.llm_enrichment = false\s+AND NOT EXISTS \(SELECT 1 FROM documents d/);
    // The legacy stamp applies ONLY to entities with no provenance rows.
    expect(select.sql).toMatch(/NOT EXISTS \(SELECT 1 FROM entity_documents ed WHERE ed\.tenant_id = e\.tenant_id AND ed\.entity_id = e\.id\)\s+AND \(CASE WHEN .*lastSeenDocumentId.* ~\* .*THEN \(e\.metadata->>'lastSeenDocumentId'\)::uuid END\) IN \(SELECT id FROM flagged\)/s);
    expect(select.params).toEqual([TENANT_ID, ["e1", "e2"]]);
  });

  it("makes no query for an empty id list", async () => {
    const { calls, store } = recordingStore([]);

    await expect(store.loadPolicyExcludedEntityIds(TENANT_ID, [])).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
