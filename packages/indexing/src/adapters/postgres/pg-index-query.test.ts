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
import {
  LEXICAL_CANDIDATES_SQL,
  LIST_DOCUMENTS_SQL,
  PgIndexQuery,
  RELATED_ENTITIES_FOR_SQL,
  SEARCH_CANDIDATES_ANN_SQL,
  SEARCH_CANDIDATES_SQL,
  SELECT_CHUNK_DETAIL_SQL,
  SELECT_DOCUMENT_DETAIL_SQL,
  SELECT_PROPOSITION_DETAIL_SQL,
  SELECT_SUMMARY_MEMBER_CHUNKS_SQL,
} from "./pg-index-query.js";
import { VIEWER_FILTER_SQL, viewerFilterSql } from "./viewer-filter.js";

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
      indexQuery.relatedEntitiesFor({ viewer: null, viewerGroups: [], tenantId: TENANT_ID, refs: [], accessLevel: "public" }),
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
        viewer: null, viewerGroups: [],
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
      viewer: null, viewerGroups: [],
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
        viewer: null, viewerGroups: [],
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
        viewer: null, viewerGroups: [],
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

// docs/plans/plan-workstream-3.md Phase 5 — hybrid-retrieval short-circuits.
// Same poisoned-fake style as above, applied to the ONE statement that must
// not run: a pool whose connection answers every query with zero rows but
// THROWS if the lexical statement (the only one that mentions
// `websearch_to_tsquery`) is ever issued. Flag-off and guard-rejected calls
// must resolve; the flag-on positive control proves the poison is reachable.
// The lexical-error-degrades-to-dense behavior is covered one layer down by
// reciprocal-rank-fusion.test.ts's `gatherHybridCandidates` cases.
describe("PgIndexQuery.searchCandidates — lexical arm short-circuits (never issue the lexical statement)", () => {
  function lexicalPoisonedPools(issued: string[]): TenantPoolMap {
    return {
      default: {
        connect: async () => ({
          query: async (sql: string) => {
            if (sql.includes("websearch_to_tsquery")) {
              issued.push("lexical");
              throw new Error("lexical statement issued");
            }
            return { rows: [] };
          },
          release: () => {},
        }),
      },
    } as unknown as TenantPoolMap;
  }

  const okTenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

  function request(queryText: string, sourceTypes: Array<"chunk" | "proposition" | "summary" | "community"> = ["chunk", "proposition"]) {
    return {
      tenantId: TENANT_ID,
      viewer: null, viewerGroups: [],
      vector: [0, 0, 0],
      queryText,
      sourceTypes,
      accessLevel: "public" as const,
      asOf: "2026-01-01T00:00:00Z",
      includeSuperseded: false,
      includeExpired: false,
      limit: 10,
    };
  }

  it("flag off: never issues the lexical statement", async () => {
    const issued: string[] = [];
    const outcomes: string[] = [];
    const indexQuery = new PgIndexQuery(lexicalPoisonedPools(issued), okTenantResolver, poisonedGraphStore(), true, {
      onLexicalArmOutcome: (o) => outcomes.push(o),
    });

    await expect(indexQuery.searchCandidates(request("deploy"))).resolves.toEqual([]);
    expect(issued).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  it.each([
    ["empty text", ""],
    ["whitespace-only text", "   \n\t "],
    ["over-length text", "a".repeat(1001)],
  ])("flag on, guard rejects %s: never issues the lexical statement or reports an outcome", async (_label, text) => {
    const issued: string[] = [];
    const outcomes: string[] = [];
    const indexQuery = new PgIndexQuery(lexicalPoisonedPools(issued), okTenantResolver, poisonedGraphStore(), true, {
      hybridRetrieval: true,
      onLexicalArmOutcome: (o) => outcomes.push(o),
    });

    await expect(indexQuery.searchCandidates(request(text))).resolves.toEqual([]);
    expect(issued).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  it("flag on, only summary/community requested: never issues the lexical statement", async () => {
    const issued: string[] = [];
    const indexQuery = new PgIndexQuery(lexicalPoisonedPools(issued), okTenantResolver, poisonedGraphStore(), true, {
      hybridRetrieval: true,
    });

    await expect(indexQuery.searchCandidates(request("deploy", ["summary", "community"]))).resolves.toEqual([]);
    expect(issued).toEqual([]);
  });

  it("flag on + guard passes: DOES issue the lexical statement, and its failure degrades to the dense result", async () => {
    const issued: string[] = [];
    const outcomes: string[] = [];
    const indexQuery = new PgIndexQuery(lexicalPoisonedPools(issued), okTenantResolver, poisonedGraphStore(), true, {
      hybridRetrieval: true,
      onLexicalArmOutcome: (o) => outcomes.push(o),
    });

    await expect(indexQuery.searchCandidates(request("deploy"))).resolves.toEqual([]);
    expect(issued).toEqual(["lexical"]);
    expect(outcomes).toEqual(["error"]);
  });

  it("flag on + lexical failure: rolls back to a savepoint so the transaction is not left aborted", async () => {
    // Models Postgres: after a failed statement, every query except
    // ROLLBACK TO SAVEPOINT is rejected until the savepoint is rolled back.
    let aborted = false;
    const statements: string[] = [];
    const pools = {
      default: {
        connect: async () => ({
          query: async (sql: string) => {
            statements.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
            if (sql.startsWith("ROLLBACK TO SAVEPOINT")) {
              aborted = false;
              return { rows: [] };
            }
            if (aborted) {
              throw new Error("current transaction is aborted");
            }
            if (sql.includes("websearch_to_tsquery")) {
              aborted = true;
              throw new Error("lexical statement failed");
            }
            return { rows: [] };
          },
          release: () => {},
        }),
      },
    } as unknown as TenantPoolMap;
    const outcomes: string[] = [];
    const indexQuery = new PgIndexQuery(pools, okTenantResolver, poisonedGraphStore(), true, {
      hybridRetrieval: true,
      onLexicalArmOutcome: (o) => outcomes.push(o),
    });

    await expect(indexQuery.searchCandidates(request("deploy"))).resolves.toEqual([]);
    expect(outcomes).toEqual(["error"]);
    expect(aborted).toBe(false);
    // The helper's COMMIT (not a ROLLBACK) must have been the closing statement.
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it("a throwing outcome callback never fails the query", async () => {
    const indexQuery = new PgIndexQuery(lexicalPoisonedPools([]), okTenantResolver, poisonedGraphStore(), true, {
      hybridRetrieval: true,
      onLexicalArmOutcome: () => {
        throw new Error("metrics backend down");
      },
    });

    await expect(indexQuery.searchCandidates(request("deploy"))).resolves.toEqual([]);
  });
});

// docs/plans/plan-workstream-5.md Phase 3 — ef_search plumbing.
/** Pools whose `set_config` for `guc` throws (aborting the txn until the savepoint rollback). */
function gucRejectingPools(guc: string, sqls: string[] = []): TenantPoolMap {
  let failing = false;
  return {
    default: {
      connect: async () => ({
        query: async (sql: string) => {
          sqls.push(sql);
          if (sql.startsWith("ROLLBACK TO SAVEPOINT")) {
            failing = false;
          } else if (failing) {
            throw new Error("aborted");
          } else if (sql.includes(`set_config('hnsw.${guc}'`)) {
            failing = true;
            throw new Error("unrecognized configuration parameter");
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    },
  } as unknown as TenantPoolMap;
}

describe("PgIndexQuery.searchCandidates — hnsw.ef_search (plan-workstream-5.md A2)", () => {
  const okTenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
  const req = {
    tenantId: TENANT_ID,
    viewer: null, viewerGroups: [],
    vector: [0, 0, 0],
    queryText: "",
    sourceTypes: ["chunk" as const],
    accessLevel: "public" as const,
    asOf: "2026-01-01T00:00:00Z",
    includeSuperseded: false,
    includeExpired: false,
    limit: 50,
  };

  function recordingPools(calls: Array<{ sql: string; params?: unknown[] }>, rows: unknown[] = []): TenantPoolMap {
    return {
      default: {
        connect: async () => ({
          query: async (sql: string, params?: unknown[]) => {
            calls.push({ sql, params });
            return { rows: sql.includes("UNION ALL") ? rows : [] };
          },
          release: () => {},
        }),
      },
    } as unknown as TenantPoolMap;
  }

  it("unset: never issues set_config", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const q = new PgIndexQuery(recordingPools(calls), okTenantResolver, poisonedGraphStore());
    await q.searchCandidates(req);
    expect(calls.some((c) => c.sql.includes("set_config('hnsw"))).toBe(false);
  });

  it("set: issues a parameterized transaction-local set_config clamped to >= limit, before the dense statement", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const q = new PgIndexQuery(recordingPools(calls), okTenantResolver, poisonedGraphStore(), true, { efSearch: 20 });
    await q.searchCandidates(req);
    const idx = calls.findIndex((c) => c.sql.includes("set_config('hnsw.ef_search', $1, true)"));
    expect(idx).toBeGreaterThan(-1);
    expect(calls[idx]!.params).toEqual(["50"]);
    expect(calls.findIndex((c) => c.sql.includes("UNION ALL"))).toBeGreaterThan(idx);
  });

  it("reports rows vs limit to onDenseArmOutcome, and a throwing callback never fails the query", async () => {
    const seen: Array<{ rows: number; limit: number; shape: string; durationMs: number }> = [];
    const q = new PgIndexQuery(recordingPools([]), okTenantResolver, poisonedGraphStore(), true, {
      onDenseArmOutcome: (o) => seen.push(o),
    });
    await q.searchCandidates(req);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.limit).toBe(50);
    expect(seen[0]!.shape).toBe("default");
    expect(typeof seen[0]!.durationMs).toBe("number");

    const throwing = new PgIndexQuery(recordingPools([]), okTenantResolver, poisonedGraphStore(), true, {
      onDenseArmOutcome: () => {
        throw new Error("metrics backend down");
      },
    });
    await expect(throwing.searchCandidates(req)).resolves.toEqual([]);
  });

  it("iterative_scan rejected: fires onGucFallback and degrades to the default statement; accepted: runs the ann shape", async () => {
    const pools = gucRejectingPools("iterative_scan");
    const fallbacks: string[] = [];
    const shapes: string[] = [];
    const q = new PgIndexQuery(pools, okTenantResolver, poisonedGraphStore(), true, {
      iterativeScan: "relaxed_order",
      onGucFallback: (g) => fallbacks.push(g),
      onDenseArmOutcome: (o) => shapes.push(o.shape),
    });
    await q.searchCandidates(req);
    expect(fallbacks).toEqual(["iterative_scan"]);
    expect(shapes).toEqual(["default"]);

    const ok = new PgIndexQuery(recordingPools([]), okTenantResolver, poisonedGraphStore(), true, {
      iterativeScan: "relaxed_order",
      onDenseArmOutcome: (o) => shapes.push(o.shape),
    });
    await ok.searchCandidates(req);
    expect(shapes.at(-1)).toBe("ann");
  });

  it("ef_search rejected: savepoint rolled back, onGucFallback fires, query still runs; a throwing callback is swallowed", async () => {
    const sqls: string[] = [];
    const pools = gucRejectingPools("ef_search", sqls);
    const fallbacks: string[] = [];
    const q = new PgIndexQuery(pools, okTenantResolver, poisonedGraphStore(), true, {
      efSearch: 100,
      onGucFallback: (g) => fallbacks.push(g),
    });
    await expect(q.searchCandidates(req)).resolves.toEqual([]);
    expect(fallbacks).toEqual(["ef_search"]);
    expect(sqls).toContain("ROLLBACK TO SAVEPOINT ef_search_guc");
    expect(sqls.some((s) => s.includes("UNION ALL"))).toBe(true);

    const throwing = new PgIndexQuery(pools, okTenantResolver, poisonedGraphStore(), true, {
      efSearch: 100,
      onGucFallback: () => {
        throw new Error("metrics down");
      },
    });
    await expect(throwing.searchCandidates(req)).resolves.toEqual([]);
  });

  it("unset: runs today's statement; only iterativeScan switches to the ANN-ordered statement", async () => {
    const dense = (opts: object) => {
      const calls: Array<{ sql: string; params?: unknown[] }> = [];
      return { calls, run: () => new PgIndexQuery(recordingPools(calls), okTenantResolver, poisonedGraphStore(), true, opts).searchCandidates(req) };
    };
    const denseSql = (calls: Array<{ sql: string }>) => calls.find((c) => c.sql.includes("UNION ALL"))!.sql;
    const none = dense({});
    await none.run();
    expect(denseSql(none.calls)).toBe(SEARCH_CANDIDATES_SQL);
    // ef_search alone keeps today's statement (it would starve small tenants).
    const efOnly = dense({ efSearch: 100 });
    await efOnly.run();
    expect(denseSql(efOnly.calls)).toBe(SEARCH_CANDIDATES_SQL);
    for (const opts of [{ iterativeScan: "relaxed_order" as const }, { efSearch: 100, iterativeScan: "strict_order" as const }]) {
      const d = dense(opts);
      await d.run();
      expect(denseSql(d.calls)).toBe(SEARCH_CANDIDATES_ANN_SQL);
    }
    const off = dense({ iterativeScan: "off" as const });
    await off.run();
    expect(denseSql(off.calls)).toBe(SEARCH_CANDIDATES_SQL);
    expect(off.calls.some((c) => c.sql.includes("set_config('hnsw"))).toBe(false);
  });

  it("iterativeScan: parameterized transaction-local set_config before the dense statement; an invalid mode throws", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const q = new PgIndexQuery(recordingPools(calls), okTenantResolver, poisonedGraphStore(), true, {
      iterativeScan: "strict_order",
    });
    await q.searchCandidates(req);
    const idx = calls.findIndex((c) => c.sql.includes("set_config('hnsw.iterative_scan', $1, true)"));
    expect(idx).toBeGreaterThan(-1);
    expect(calls[idx]!.params).toEqual(["strict_order"]);
    expect(calls.findIndex((c) => c.sql.includes("UNION ALL"))).toBeGreaterThan(idx);

    const bad = new PgIndexQuery(recordingPools([]), okTenantResolver, poisonedGraphStore(), true, {
      iterativeScan: "x'; DROP TABLE embeddings; --" as never,
    });
    await expect(bad.searchCandidates(req)).rejects.toThrow(/hnsw\.iterative_scan/);
  });

  it("the ANN statement keeps every shared hard-filter fragment in each arm and bounds each arm by $5", () => {
    for (const fragment of ["<= $2", "fact_supersessions", "$8 OR NOT EXISTS", "'chunk' = ANY($7::text[])", "'proposition' = ANY($7::text[])", "'summary' = ANY($7::text[])"]) {
      expect(SEARCH_CANDIDATES_ANN_SQL).toContain(fragment);
    }
    expect(SEARCH_CANDIDATES_ANN_SQL.match(/ORDER BY e\.embedding <=> \$1::vector ASC\n      LIMIT \$5/g)).toHaveLength(3);
  });
});

describe("PgIndexQuery document sensitivity gate (doc: fetch and listDocuments)", () => {
  const okTenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
  const DOC_ID = "22222222-2222-2222-2222-222222222222";

  function recording(calls: Array<{ sql: string; params?: unknown[] }>): PgIndexQuery {
    const pools = {
      default: {
        connect: async () => ({
          query: async (sql: string, params?: unknown[]) => {
            calls.push({ sql, params });
            return { rows: [] };
          },
          release: () => {},
        }),
      },
    } as unknown as TenantPoolMap;
    return new PgIndexQuery(pools, okTenantResolver, poisonedGraphStore(), true);
  }

  const gated = (calls: Array<{ sql: string; params?: unknown[] }>) => calls.find((c) => c.sql.includes("FROM documents d"))!;

  it("getDetail(document) binds the caller's sensitivity rank and fails closed on unknown values", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const detail = await recording(calls).getDetail({
      tenantId: TENANT_ID,
      ref: { type: "document", id: DOC_ID },
      accessLevel: "internal",
      viewer: null, viewerGroups: [],
      asOf: "2026-01-01T00:00:00Z",
    } as never);
    expect(detail).toBeNull();
    const call = gated(calls);
    expect(call.sql).toContain("ELSE 3");
    expect(call.sql).toContain("<= $3");
    expect(call.params).toEqual([DOC_ID, TENANT_ID, 1, null, []]);
  });

  it("listDocuments applies the same gate with the rank as $5", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    await recording(calls).listDocuments({
      viewer: null, viewerGroups: [],
      tenantId: TENANT_ID,
      accessLevel: "public",
      asOf: "2026-01-01T00:00:00Z",
      limit: 10,
    });
    const call = gated(calls);
    expect(call.sql).toContain("ELSE 3");
    expect(call.sql).toContain("<= $5");
    expect(call.params?.[4]).toBe(0);
  });
});

// plan-container-indexing-policy.md Phase 5: the stamp lookup is a SECOND,
// post-LIMIT statement, so the DTO mapping (including the fail-closed default
// for a ref the lookup did not return) is unit-testable with a scripted
// connection. Real stamp SQL (flagged/unflagged documents, derived
// propositions/summaries) is in pg-index-query.integration.test.ts.
describe("PgIndexQuery.searchCandidates — llmEnrichment stamp mapping (fail closed)", () => {
  const okTenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
  const CHUNK_A = "aaaaaaaa-0000-0000-0000-000000000001";
  const CHUNK_B = "aaaaaaaa-0000-0000-0000-000000000002";

  function chunkRow(id: string, score: number) {
    return {
      ref_type: "chunk",
      ref_id: id,
      content: `content ${id}`,
      metadata: null,
      base_score: score,
      scopes: ["global"],
      asserted_at: "2026-01-01T00:00:00Z",
      effective_from: null,
      effective_until: null,
      recurrence: null,
      epistemic_status: "stated",
      trust_tier: 1,
      sensitivity: "public",
      environment: null,
      region: null,
      components: [],
      conflict_subject_type: null,
      conflict_subject_id: null,
      conflict_detected_at: null,
    };
  }

  function poolReturning(stampRows: Array<{ ref_type: string; ref_id: string; llm_enrichment: boolean }>): TenantPoolMap {
    return {
      default: {
        connect: async () => ({
          query: async (sql: string) => {
            if (sql.includes("unnest(s.chunk_ids)")) {
              return { rows: stampRows };
            }
            if (sql.includes("FROM embeddings e")) {
              return { rows: [chunkRow(CHUNK_A, 0.9), chunkRow(CHUNK_B, 0.8)] };
            }
            return { rows: [] };
          },
          release: () => {},
        }),
      },
    } as unknown as TenantPoolMap;
  }

  const request = {
    tenantId: TENANT_ID,
    viewer: null, viewerGroups: [],
    vector: [0, 0, 0],
    queryText: "",
    sourceTypes: ["chunk" as const],
    accessLevel: "public" as const,
    asOf: "2026-01-01T00:00:00Z",
    includeSuperseded: false,
    includeExpired: false,
    limit: 10,
  };

  it("maps the looked-up stamp onto each candidate and treats a ref the lookup did not return as flagged", async () => {
    const indexQuery = new PgIndexQuery(
      poolReturning([{ ref_type: "chunk", ref_id: CHUNK_A, llm_enrichment: true }]),
      okTenantResolver,
      poisonedGraphStore(),
    );

    const hits = await indexQuery.searchCandidates(request);

    expect(hits.map((hit) => [hit.ref.id, hit.llmEnrichment])).toEqual([
      [CHUNK_A, true],
      [CHUNK_B, false],
    ]);
  });

  it("carries an explicit false stamp through unchanged", async () => {
    const indexQuery = new PgIndexQuery(
      poolReturning([
        { ref_type: "chunk", ref_id: CHUNK_A, llm_enrichment: false },
        { ref_type: "chunk", ref_id: CHUNK_B, llm_enrichment: true },
      ]),
      okTenantResolver,
      poisonedGraphStore(),
    );

    const hits = await indexQuery.searchCandidates(request);

    expect(hits.map((hit) => hit.llmEnrichment)).toEqual([false, true]);
  });
});

describe("PgIndexQuery.searchCandidates — strict scope mode (plan-rag-gaps-2026-12.md Phase 2, INV-S5/S11)", () => {
  const okTenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
  const base = {
    tenantId: TENANT_ID,
    vector: [0, 0, 0],
    queryText: "release plan",
    sourceTypes: ["chunk" as const, "proposition" as const, "summary" as const],
    accessLevel: "public" as const,
    asOf: "2026-01-01T00:00:00Z",
    includeSuperseded: false,
    includeExpired: false,
    limit: 50,
  };
  const recordingPools = (calls: Array<{ sql: string; params?: unknown[] }>): TenantPoolMap =>
    ({
      default: {
        connect: async () => ({
          query: async (sql: string, params?: unknown[]) => {
            calls.push({ sql, params });
            return { rows: [] };
          },
          release: () => {},
        }),
      },
    }) as unknown as TenantPoolMap;
  const run = async (opts: object, extra: object) => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const q = new PgIndexQuery(recordingPools(calls), okTenantResolver, poisonedGraphStore(), true, opts);
    await q.searchCandidates({ viewer: null, viewerGroups: [], ...base, ...extra });
    return calls.filter((c) => c.sql.includes("fact_context"));
  };
  const predicateCount = (sql: string) => sql.split("$12::text[] IS NULL").length - 1;

  it("binds the caller's tags as one text[] parameter and puts the predicate in each chunk and proposition arm, dense default", async () => {
    const [dense] = await run({}, { scopes: ["project:a", "x' OR 1=1 --", "%", "\\"], scopeMode: "strict" });
    expect(dense!.params!.length).toBe(15);
    expect(dense!.params![11]).toEqual(["project:a", "x' OR 1=1 --", "%", "\\"]);
    expect(predicateCount(dense!.sql)).toBe(3); // chunk + proposition filters, plus the summary arm's exclusion
    expect(dense!.sql).not.toContain("1=1");
  });

  it("binds the internal source allowlist as $15 (NULL when absent) and filters chunk and proposition arms, dense and lexical; summaries are excluded", async () => {
    const restricted = await run({}, { scopes: undefined, sources: ["agent-notes", "x' OR 1=1 --"] });
    for (const call of restricted) expect(call.params![14]).toEqual(["agent-notes", "x' OR 1=1 --"]);
    const open = await run({}, {});
    for (const call of open) expect(call.params![14]).toBeNull();
    const sourceFilters = (sql: string) => sql.split("d.source = ANY($15::text[])").length - 1;
    for (const call of restricted) {
      expect(sourceFilters(call.sql)).toBe(2); // chunk + proposition
      expect(call.sql).toContain("AND $15::text[] IS NULL"); // summary arm (dense only)
      expect(call.sql).not.toContain("1=1");
    }
    expect(restricted.some((c) => c.sql === SEARCH_CANDIDATES_SQL)).toBe(true);
  });

  it("an empty source allowlist binds an empty array (matches nothing), never NULL", async () => {
    const calls = await run({}, { sources: [] });
    for (const call of calls) expect(call.params![14]).toEqual([]);
  });

  it("strict never uses the ANN-ordered statement under iterative scan (a selective filter would starve under hnsw.max_scan_tuples)", async () => {
    for (const iterativeScan of ["relaxed_order", "strict_order"] as const) {
      const [strict] = await run({ iterativeScan }, { scopes: ["project:a"], scopeMode: "strict" });
      expect(strict!.sql).toBe(SEARCH_CANDIDATES_SQL);
      expect(predicateCount(strict!.sql)).toBe(3);
    }
    const [lax] = await run({ iterativeScan: "relaxed_order" }, { scopes: ["project:a"] });
    expect(lax!.sql).toBe(SEARCH_CANDIDATES_ANN_SQL);
  });

  it("reports shape strict to onDenseArmOutcome, so strict traffic never lands in the default or ann series", async () => {
    const shapes: string[] = [];
    const onDenseArmOutcome = (o: { shape: string }) => void shapes.push(o.shape);
    await run({ iterativeScan: "relaxed_order", onDenseArmOutcome }, { scopes: ["project:a"], scopeMode: "strict" });
    await run({ onDenseArmOutcome }, {});
    await run({ iterativeScan: "relaxed_order", onDenseArmOutcome }, {});
    expect(shapes).toEqual(["strict", "default", "ann"]);
  });

  it("applies it in the hybrid lexical arm with the same bound parameter", async () => {
    const calls = await run({ hybridRetrieval: true }, { scopes: ["project:a"], scopeMode: "strict" });
    const lexical = calls.find((c) => c.sql.includes("websearch_to_tsquery"));
    expect(lexical).toBeDefined();
    expect(predicateCount(lexical!.sql)).toBe(2);
    expect(lexical!.params![11]).toEqual(["project:a"]);
  });

  it("excludes summaries in strict mode: the summary arm carries the strict parameter too", async () => {
    const [dense] = await run({}, { scopes: ["project:a"], scopeMode: "strict" });
    const summaryArm = dense!.sql.slice(dense!.sql.indexOf("e.source_type = 'summary'"));
    expect(summaryArm).toContain("$12::text[] IS NULL");
  });

  it("binds NULL when not strict, so default requests are unfiltered", async () => {
    const [dense] = await run({}, {});
    expect(dense!.params![11]).toBeNull();
    const [ignored] = await run({}, { scopes: ["project:a"] }); // scopes without the mode never filter
    expect(ignored!.params![11]).toBeNull();
  });

  it("rejects strict mode with no scopes instead of running unscoped", async () => {
    const q = new PgIndexQuery(recordingPools([]), okTenantResolver, poisonedGraphStore(), true, {});
    await expect(q.searchCandidates({ viewer: null, viewerGroups: [], ...base, scopeMode: "strict" })).rejects.toThrow(/strict/);
    await expect(q.searchCandidates({ viewer: null, viewerGroups: [], ...base, scopeMode: "strict", scopes: [] })).rejects.toThrow(/strict/);
  });
});

// spec-shared-memory.md R5/R8, findings 1 and 10: the viewer predicate is in every arm and detail statement, and is
// never written in a form that could widen scope when the viewer is missing.
describe("PgIndexQuery viewer predicate (SQL text pins)", () => {
  const OWNED_STATEMENTS: Array<[string, string, number]> = [
    ["dense arms", SEARCH_CANDIDATES_SQL, 2],
    ["dense ANN arms", SEARCH_CANDIDATES_ANN_SQL, 2],
    ["lexical arms", LEXICAL_CANDIDATES_SQL, 2],
    ["chunk detail", SELECT_CHUNK_DETAIL_SQL, 1],
    ["proposition detail", SELECT_PROPOSITION_DETAIL_SQL, 1],
    ["document detail", SELECT_DOCUMENT_DETAIL_SQL, 1],
    ["aggregate member chunks", SELECT_SUMMARY_MEMBER_CHUNKS_SQL, 1],
    ["related entities", RELATED_ENTITIES_FOR_SQL, 1],
    ["list documents", LIST_DOCUMENTS_SQL, 1],
  ];

  it("the shared predicate compares to the viewer and nothing else", () => {
    expect(VIEWER_FILTER_SQL).toBe("((d.visibility = 'org' OR d.owner_subject = $13::text\n      OR (d.visibility = 'group' AND d.group_id = ANY($14::uuid[])))\n    AND (d.expires_at IS NULL OR d.expires_at > now()))");
  });

  it.each(OWNED_STATEMENTS)("%s carry the viewer predicate", (_name, sql, times) => {
    const predicates = sql.match(/\(\w+\.visibility = 'org' OR \w+\.owner_subject = \$\d+::text\n\s+OR \(\w+\.visibility = 'group' AND \w+\.group_id = ANY\(\$\d+::uuid\[\]\)\)\)/g) ?? [];
    expect(predicates).toHaveLength(times);
  });

  it("the search arms use the one shared constant, not a copy", () => {
    expect(SEARCH_CANDIDATES_SQL.split(VIEWER_FILTER_SQL)).toHaveLength(3);
    expect(LEXICAL_CANDIDATES_SQL.split(VIEWER_FILTER_SQL)).toHaveLength(3);
  });

  it.each(OWNED_STATEMENTS)("%s never test a viewer column with IS NULL, COALESCE or IS NOT DISTINCT FROM", (_name, sql) => {
    const touching = sql.split("\n").filter((line) => /owner_subject|\.visibility/.test(line));
    expect(touching.length).toBeGreaterThan(0);
    for (const line of touching) expect(line).not.toMatch(/IS\s+(NOT\s+)?NULL|COALESCE|IS NOT DISTINCT FROM/i);
  });

  it("viewerFilterSql binds the given alias and parameter", () => {
    expect(viewerFilterSql("x", "$4", "$5")).toBe("((x.visibility = 'org' OR x.owner_subject = $4::text\n      OR (x.visibility = 'group' AND x.group_id = ANY($5::uuid[])))\n    AND (x.expires_at IS NULL OR x.expires_at > now()))");
  });

  describe("viewer is bound as a parameter on every read", () => {
    const base = { tenantId: TENANT_ID, accessLevel: "public" as const, asOf: "2026-01-01T00:00:00Z" };
    function recorder(rows: unknown[] = []) {
      const calls: Array<{ sql: string; params?: unknown[] }> = [];
      const pools = {
        default: {
          connect: async () => ({
            query: async (sql: string, params?: unknown[]) => {
              calls.push({ sql, params });
              return { rows };
            },
            release: () => {},
          }),
        },
      } as unknown as TenantPoolMap;
      const q = new PgIndexQuery(pools, { resolve: async () => ({ ok: true as const, dbTarget: null }) } as TenantResolver, poisonedGraphStore());
      return { q, calls };
    }
    const find = (calls: Array<{ sql: string; params?: unknown[] }>, needle: string) => calls.find((c) => c.sql.includes(needle))!;

    it.each([["user:a"], [null]])("searchCandidates binds viewer %s as $13", async (viewer) => {
      const { q, calls } = recorder();
      await q.searchCandidates({ ...base, viewer, viewerGroups: [], vector: [0, 0, 0], queryText: "", sourceTypes: ["chunk"], includeSuperseded: false, includeExpired: false, limit: 5 });
      expect(find(calls, "base_score").params![12]).toBe(viewer);
    });

    it("getDetail binds the viewer for document, chunk and proposition", async () => {
      const { q, calls } = recorder();
      for (const type of ["document", "chunk", "proposition"] as const) {
        await q.getDetail({ ...base, viewer: "user:a", viewerGroups: [], ref: { type, id: "x" }, includeSuperseded: false, includeExpired: false });
      }
      expect(find(calls, "SELECT d.id, d.source").params).toEqual(["x", TENANT_ID, 0, "user:a", []]);
      expect(find(calls, "SELECT c.id, c.document_id").params).toEqual(["x", TENANT_ID, "user:a", []]);
      expect(find(calls, "SELECT p.id, p.chunk_id").params).toEqual(["x", TENANT_ID, "user:a", []]);
    });

    it("a denied detail row is null, identical to an absent one", async () => {
      const { q } = recorder([]);
      await expect(q.getDetail({ ...base, viewer: null, viewerGroups: [], ref: { type: "chunk", id: "x" }, includeSuperseded: false, includeExpired: false })).resolves.toBeNull();
    });

    it("relatedEntitiesFor and listDocuments bind the viewer", async () => {
      const { q, calls } = recorder();
      await q.relatedEntitiesFor({ ...base, viewer: "user:a", viewerGroups: [], refs: [{ type: "chunk", id: "x" }] });
      await q.listDocuments({ ...base, viewer: null, viewerGroups: [], limit: 2 });
      expect(find(calls, "unnest($2::uuid[]").params!.at(-2)).toBe("user:a");
      expect(find(calls, "SELECT d.id, d.title").params!.at(-2)).toBeNull();
      expect(find(calls, "unnest($2::uuid[]").params!.at(-1)).toEqual([]);
    });
  });
});
