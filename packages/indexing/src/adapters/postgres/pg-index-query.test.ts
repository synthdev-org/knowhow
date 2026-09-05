// Unit tests for `PgIndexQuery` covering the paths that must NEVER touch a
// real connection this phase (rule-testing rule 7 — "if nothing real is
// involved, it's a unit test, not integration"): the not-yet-implemented
// inventory arm, `searchCandidates`'s source_type short-circuit,
// `relatedEntitiesFor`'s empty-refs short-circuit, and — Layer 4, this stage
// — the disjointness of `neighbors`' depth-1-relational vs.
// depth>1-delegates-to-GraphStore arms. `pools`/`tenantResolver` are
// deliberately poisoned fakes that throw if ever invoked — proving these
// paths really never attempt I/O, not just that they happen to return the
// right value. The real-Postgres behavior (hard filters, RLS, resolveEntity
// 0/1/many, depth-1 neighbors) is covered by
// pg-index-query.integration.test.ts, this module's one integration suite;
// the depth>1-via-AGE case is covered by adapters/age's own integration
// suite (plan-phase-5.md — not duplicated here).

import { describe, expect, it, vi } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import type { GraphNode } from "../../domain/dtos.js";
import type { GraphStore } from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { PgIndexQuery } from "./pg-index-query.js";

function poisonedPools(): TenantPoolMap {
  return {
    default: {
      connect: () => {
        throw new Error("no connection should have been acquired for this call");
      },
    },
  };
}

function poisonedTenantResolver(): TenantResolver {
  return {
    resolve: () => {
      throw new Error("no tenant should have been resolved for this call");
    },
  };
}

function poisonedGraphStore(): GraphStore {
  return {
    upsertEntities: () => {
      throw new Error("upsertEntities should never be called by IndexQuery");
    },
    detectCommunities: () => {
      throw new Error("detectCommunities should never be called by IndexQuery");
    },
    traverse: () => {
      throw new Error("traverse should not have been called for a depth-1 neighbors request");
    },
  };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

describe("PgIndexQuery.relatedEntitiesFor — empty-refs short-circuit (never touches a connection)", () => {
  const indexQuery = new PgIndexQuery(poisonedPools(), poisonedTenantResolver(), poisonedGraphStore());

  it("returns {} without acquiring a connection when refs is empty", async () => {
    await expect(
      indexQuery.relatedEntitiesFor({ tenantId: TENANT_ID, refs: [], accessLevel: "public" }),
    ).resolves.toEqual({});
  });
});

describe("PgIndexQuery.neighbors — depth-1-relational vs. depth>1-delegates-to-GraphStore are disjoint code paths", () => {
  it("depth 1 attempts the relational path and never touches GraphStore.traverse", async () => {
    const graphStore = poisonedGraphStore();
    const traverse = vi.spyOn(graphStore, "traverse");
    const indexQuery = new PgIndexQuery(poisonedPools(), poisonedTenantResolver(), graphStore);

    // Poisoned pools/tenantResolver prove the relational path was the one
    // actually attempted (it throws reaching for a connection); GraphStore
    // is asserted never touched at all.
    await expect(
      indexQuery.neighbors({
        tenantId: TENANT_ID,
        entityID: "e1",
        depth: 1,
        accessLevel: "public",
        asOf: "2026-01-01T00:00:00Z",
        includeSuperseded: false,
        includeExpired: false,
      }),
    ).rejects.toThrow("no tenant should have been resolved for this call");
    expect(traverse).not.toHaveBeenCalled();
  });

  it("depth > 1 delegates to GraphStore.traverse and never acquires its own DB connection", async () => {
    const node: GraphNode = { entityId: "e2", type: "service", name: "billing-api", rel: "calls", depth: 2 };
    const graphStore: GraphStore = {
      upsertEntities: poisonedGraphStore().upsertEntities,
      detectCommunities: poisonedGraphStore().detectCommunities,
      traverse: vi.fn(async () => [node]),
    };
    const indexQuery = new PgIndexQuery(poisonedPools(), poisonedTenantResolver(), graphStore);

    const result = await indexQuery.neighbors({
      tenantId: TENANT_ID,
      entityID: "e1",
      depth: 2,
      relFilter: ["calls"],
      accessLevel: "public",
      asOf: "2026-01-01T00:00:00Z",
      includeSuperseded: false,
      includeExpired: false,
    });

    expect(graphStore.traverse).toHaveBeenCalledWith(
      "e1",
      2,
      ["calls"],
      "public",
      "2026-01-01T00:00:00Z",
      false,
      true,
    );
    expect(graphStore.traverse).toHaveBeenCalledTimes(1);
    expect(result).toEqual([
      { entity: { id: "e2", name: "billing-api", type: "service" }, rel: "calls", weight: 1, pathDepth: 2, factContext: null },
    ]);
  });
});

// Inventory arm (Phase 6): unlike searchCandidates'/relatedEntitiesFor's
// short-circuits above, none of the five list* methods has a pure branch
// that never acquires a connection — every call is a real, tenant-scoped
// query. There is therefore no poisoned-fake unit case to write here (a
// poisoned pool would just prove the obvious: it always tries to connect).
// Their pure keyset-pagination logic (overfetch-by-one, cursor encode/
// decode) is unit-tested in isolation in index-query-filters.test.ts
// (rule-testing rule 4/7); their real per-table filter behavior against
// Postgres is covered by pg-index-query.integration.test.ts, folded into the
// existing suite (plan-phase-6.md: "no new adapter").

describe("PgIndexQuery.searchCandidates — source_type selection short-circuit", () => {
  // Community-detection stage (Layer 4c) note: `SUPPORTED_SOURCE_TYPES` now
  // covers every `EmbeddableSourceType` value ('chunk'/'proposition'/
  // 'summary'/'community' — widened by this stage, see pg-index-query.ts's
  // own doc comment on that constant), so there is no longer any single
  // requested type this short-circuit fires for. An EMPTY `sourceTypes`
  // request is still a real, always-possible case that exercises the exact
  // same `effectiveSourceTypes.length === 0` short-circuit path.
  it("returns [] without acquiring a connection when sourceTypes is empty", async () => {
    const indexQuery = new PgIndexQuery(poisonedPools(), poisonedTenantResolver(), poisonedGraphStore());

    await expect(
      indexQuery.searchCandidates({
        tenantId: TENANT_ID,
        vector: [0, 0, 0],
        queryText: "",
        sourceTypes: [],
        accessLevel: "public",
        asOf: "2026-01-01T00:00:00Z",
        includeSuperseded: false,
        includeExpired: false,
        limit: 10,
      }),
    ).resolves.toEqual([]);
  });

  // Kills a StringLiteral mutant on SUPPORTED_SOURCE_TYPES's 'community'
  // entry (pg-index-query.ts): if 'community' were silently dropped from
  // that constant, selectSupportedSourceTypes would intersect it away and
  // this request would hit the SAME short-circuit as the empty-array case
  // above — resolving to [] WITHOUT ever touching tenantResolver/pools. The
  // real behavior is the opposite: 'community' is supported data (this
  // file's own header comment), so a request for it must attempt a real,
  // tenant-scoped query. Poisoned fakes make that attempt observable — they
  // throw instead of silently short-circuiting.
  it("does NOT short-circuit for sourceTypes: ['community'] — it attempts a real tenant-scoped query", async () => {
    const indexQuery = new PgIndexQuery(poisonedPools(), poisonedTenantResolver(), poisonedGraphStore());

    await expect(
      indexQuery.searchCandidates({
        tenantId: TENANT_ID,
        vector: [0, 0, 0],
        queryText: "",
        sourceTypes: ["community"],
        accessLevel: "public",
        asOf: "2026-01-01T00:00:00Z",
        includeSuperseded: false,
        includeExpired: false,
        limit: 10,
      }),
    ).rejects.toThrow("no tenant should have been resolved for this call");
  });
});

// Note: `proposition` (Layer 2) and `summary` (Layer 3, this stage) are now
// backed data — `searchCandidates` requesting either, `getDetail({ ref: {
// type: "proposition" } })`, and summary-candidate behavior all now acquire
// a real connection and are covered by pg-index-query.integration.test.ts
// instead (rule-testing rule 7 — real behavior belongs in the integration
// suite, not asserted against a poisoned fake here). `summary` has no
// `getDetail` case at all this phase — `DetailRefType` deliberately stays
// `"document" | "chunk" | "proposition"` (no `summary:` ref scheme —
// plan-phase-5.md "No search-surface change beyond candidates").
//
// Note, Layer 4 (this stage): `resolveEntity`'s real 0/1/many cases, depth-1
// `neighbors`' real relational filtering/RLS, and `relatedEntitiesFor`'s real
// batched-match behavior are ALL covered by pg-index-query.integration.test.ts
// instead of here, for the same reason — this file only proves the pure
// logic and the structural (never-touches-a-connection /
// never-touches-GraphStore) guarantees that don't need real Postgres.
