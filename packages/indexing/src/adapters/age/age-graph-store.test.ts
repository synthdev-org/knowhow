// Unit tests for `AgeGraphStore`'s orchestration logic — validation paths
// that must never touch a connection, and the two-phase (relational-commit-
// then-AGE-mirror) write sequence for the happy path — against fully fake
// pools (rule-testing rule 4: fakes/mocks only at ports; rule 7: "if nothing
// real is involved, it's a unit test, not integration"). Real cypher/RLS/
// tenant-isolation behavior against a live AGE-enabled Postgres is
// age-graph-store.integration.test.ts's job, this adapter's ONE integration
// suite.

import { describe, expect, it, vi } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import type { FactContextWrite } from "../../domain/dtos.js";
import type { PgPoolClient, TenantPoolMap } from "../postgres/pg-pool.js";
import {
  AgeGraphStore,
  UnresolvableDocumentTenantError,
  UnresolvableEntityReferenceError,
  withAgeConcurrencyRetry,
} from "./age-graph-store.js";
import { InvalidTraversalDepthError } from "./kb-graph-cypher.js";
import { InvalidRelationshipRecordError } from "./relationship-record.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const DOCUMENT_ID = "22222222-2222-2222-2222-222222222222";
const ENTITY_ID = "33333333-3333-3333-3333-333333333333";

const FACT_CONTEXT: FactContextWrite = {
  scopes: ["global"],
  scopeSource: "inherited",
  assertedAt: "2026-01-01T00:00:00Z",
  trustTier: 2,
  sensitivity: "internal",
  epistemicStatus: "stated",
  components: [],
};

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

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

function fakeTenantResolver(): TenantResolver {
  return { resolve: async () => ({ ok: true, dbTarget: null }) };
}

/** Builds one `TraverseRow`-shaped fixture row matching AGE's REAL raw wire
 * text for a `relationships(p)`/scalar `agtype` column (confirmed against
 * live AGE 1.6.0-rc0 — see kb-graph-cypher.ts's `parseAgtypeEdgeRels` doc
 * comment) — a quoted-JSON string per scalar, and a JSON-array-like string
 * with a `::edge` suffix per element for the edge list. `sensitivityRanks`
 * (one per hop, same length as `rels`) defaults every hop to `0` ('public') —
 * the "not what this test is about" default that lets every pre-existing
 * happy-path test keep passing an `accessLevel` of `'public'` unaffected;
 * only the dedicated sensitivity-gate tests below pass a real value. */
function edgeRow(
  entityId: string,
  type: string,
  name: string,
  rels: string[],
  depth: number,
  sensitivityRanks?: number[],
) {
  const ranks = sensitivityRanks ?? rels.map(() => 0);
  return {
    entity_id: JSON.stringify(entityId),
    entity_type: JSON.stringify(type),
    entity_name: JSON.stringify(name),
    rels: `[${rels.map((rel, i) => `{"properties": {"rel": ${JSON.stringify(rel)}, "sensitivity_rank": ${ranks[i]}}}::edge`).join(", ")}]`,
    path_depth: String(depth),
  };
}

/** Same shape as {@link edgeRow} but with NO `sensitivity_rank` property on
 * any hop at all — an edge mirrored before this fix existed. Used only by
 * the dedicated "missing sensitivity_rank" fail-closed test below. */
function edgeRowWithoutSensitivity(entityId: string, type: string, name: string, rels: string[], depth: number) {
  return {
    entity_id: JSON.stringify(entityId),
    entity_type: JSON.stringify(type),
    entity_name: JSON.stringify(name),
    rels: `[${rels.map((rel) => `{"properties": {"rel": ${JSON.stringify(rel)}}}::edge`).join(", ")}]`,
    path_depth: String(depth),
  };
}

/** A single-hop {@link edgeRow} variant that also mirrors
 * `effective_from`/`effective_until`/`recurrence` onto its one hop — used
 * only by the dedicated temporal-hard-filter tests below. `window` fields
 * left `undefined` are omitted from the hop's properties entirely (the same
 * "mirrored before this fix existed" shape `edgeRowWithoutSensitivity`
 * exercises for sensitivity_rank). */
function temporalEdgeRow(
  entityId: string,
  type: string,
  name: string,
  rel: string,
  window: { effectiveFrom?: string; effectiveUntil?: string; recurrence?: "annual" },
) {
  // sensitivity_rank: 0 ('public') on every hop - these tests are about the
  // temporal filter specifically; without a mirrored rank at all, the
  // pre-existing sensitivity fail-closed default (MISSING_EDGE_SENSITIVITY_RANK)
  // would exclude every path regardless of the temporal window, for the wrong reason.
  const props: Record<string, string> = { rel: JSON.stringify(rel), sensitivity_rank: "0" };
  if (window.effectiveFrom !== undefined) {
    props.effective_from = JSON.stringify(window.effectiveFrom);
  }
  if (window.effectiveUntil !== undefined) {
    props.effective_until = JSON.stringify(window.effectiveUntil);
  }
  if (window.recurrence !== undefined) {
    props.recurrence = JSON.stringify(window.recurrence);
  }
  const propsText = Object.entries(props)
    .map(([key, value]) => `"${key}": ${value}`)
    .join(", ");
  return {
    entity_id: JSON.stringify(entityId),
    entity_type: JSON.stringify(type),
    entity_name: JSON.stringify(name),
    rels: `[{"properties": {${propsText}}}::edge]`,
    path_depth: "1",
  };
}

/** A single shared fake `default` pool: every `connect()` call returns a
 * fresh client whose `query` calls are all appended to the ONE shared
 * `calls` array (across every connection this test's code path opens),
 * dispatched to `responder` by matching a distinguishing SQL substring —
 * simple, and sufficient for asserting both "what happened" and "in what
 * order" across this adapter's two-phase write. */
function fakePools(responder: (sql: string, params: unknown[]) => { rows: unknown[] }): {
  pools: TenantPoolMap;
  calls: RecordedQuery[];
} {
  const calls: RecordedQuery[] = [];
  const client: PgPoolClient = {
    async query<T = unknown>(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return responder(sql, params) as { rows: T[] };
    },
    release() {},
  };
  return { pools: { default: { connect: async () => client } }, calls };
}

describe("AgeGraphStore — validation failures never touch a connection", () => {
  it("traverse rejects an out-of-range depth before resolving any tenant", async () => {
    const store = new AgeGraphStore(poisonedPools(), poisonedTenantResolver());
    await expect(store.traverse(ENTITY_ID, 0, undefined, "public")).rejects.toThrow(InvalidTraversalDepthError);
  });

  it("upsertEntities rejects a malformed relationship before resolving the document's tenant", async () => {
    const store = new AgeGraphStore(poisonedPools(), poisonedTenantResolver());
    await expect(
      store.upsertEntities({ entities: [], relationships: [{ not: "valid" }] }, DOCUMENT_ID),
    ).rejects.toThrow(InvalidRelationshipRecordError);
  });
});

describe("AgeGraphStore.traverse — degrades to empty for an entity with no resolvable tenant", () => {
  it("returns [] without ever acquiring a tenant-scoped connection", async () => {
    const { pools, calls } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: null }] };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, poisonedTenantResolver());

    await expect(store.traverse(ENTITY_ID, 2, undefined, "public")).resolves.toEqual([]);
    expect(calls).toHaveLength(1); // only the resolve_entity_tenant lookup - no BEGIN/SET LOCAL ever issued
  });

  it("also returns [] when resolve_entity_tenant comes back with no row at all (not just a row with a null tenant_id)", async () => {
    const { pools, calls } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [] }; // wholly empty result set, distinct from [{ tenant_id: null }]
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, poisonedTenantResolver());

    await expect(store.traverse(ENTITY_ID, 2, undefined, "public")).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });
});

describe("AgeGraphStore.upsertEntities — document tenant resolution failure", () => {
  it("throws UnresolvableDocumentTenantError for an unknown document id, before any relational write", async () => {
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_document_tenant")) {
        return { rows: [{ tenant_id: null }] };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, poisonedTenantResolver());

    await expect(
      store.upsertEntities({ entities: [{ type: "service", name: "x" }], relationships: [] }, DOCUMENT_ID),
    ).rejects.toThrow(UnresolvableDocumentTenantError);
  });

  it("UnresolvableDocumentTenantError carries the exact message text (with the document id interpolated) and error name", async () => {
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_document_tenant")) {
        return { rows: [{ tenant_id: null }] };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, poisonedTenantResolver());

    let caught: unknown;
    try {
      await store.upsertEntities({ entities: [{ type: "service", name: "x" }], relationships: [] }, DOCUMENT_ID);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(UnresolvableDocumentTenantError);
    expect((caught as Error).name).toBe("UnresolvableDocumentTenantError");
    expect((caught as Error).message).toBe(
      `indexing/adapters/age: no document found for id "${DOCUMENT_ID}" — cannot resolve its tenant`,
    );
  });

  it("resolveDocumentTenant treats a wholly empty result set (no row at all) the same as a null tenant_id, not a crash", async () => {
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_document_tenant")) {
        return { rows: [] }; // no row, as opposed to a row with a null tenant_id
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, poisonedTenantResolver());

    await expect(
      store.upsertEntities({ entities: [{ type: "service", name: "x" }], relationships: [] }, DOCUMENT_ID),
    ).rejects.toThrow(UnresolvableDocumentTenantError);
  });
});

// Module-scoped (not nested inside a single `describe`) so BOTH the
// happy-path suite below AND this file's Layer 4 supersession suite
// (further down — added this stage) can reuse it as their baseline
// responder, layering their own extra `if` branches on top via the same
// `(sql, params) => responder(sql, params)` fallback pattern already used by
// this file's other describe blocks (e.g. "resolves a relationship's
// endpoint against an already-stored entity...").
function responder(sql: string, params: unknown[]): { rows: unknown[] } {
  if (sql.includes("resolve_document_tenant")) {
    return { rows: [{ tenant_id: TENANT_ID }] };
  }
  if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
    return { rows: [] };
  }
  if (sql.includes("INSERT INTO entities")) {
    return { rows: [{ id: `entity-${params[2]}` }] }; // params: [tenantId, type, name, metadata]
  }
  if (sql.includes("INSERT INTO links")) {
    return { rows: [{ id: "link-1" }] };
  }
  if (sql.includes("INSERT INTO entity_documents")) {
    return { rows: [] };
  }
  if (sql.includes("INSERT INTO fact_context")) {
    return { rows: [{ id: "fc-1" }] }; // RETURNING id — see this file's supersession tests below
  }
  if (sql.includes("DO $$")) {
    return { rows: [] }; // ensure kb_graph
  }
  if (sql.includes("MERGE (n:Entity")) {
    return { rows: [] };
  }
  if (sql.includes("MERGE (a)-[r:RELATES")) {
    return { rows: [] };
  }
  throw new Error(`unexpected query in this test: ${sql}`);
}

describe("AgeGraphStore.upsertEntities — happy path, two-phase write", () => {

  it("upserts both entities relationally, writes the link + its fact_context, THEN mirrors both into kb_graph", async () => {
    const { pools, calls } = fakePools(responder);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await store.upsertEntities(
      {
        entities: [
          { type: "service", name: "billing-api" },
          { type: "service", name: "payments-api" },
        ],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "payments-api" },
            rel: "calls",
            weight: 2,
            factContext: FACT_CONTEXT,
          },
        ],
      },
      DOCUMENT_ID,
    );

    const entityInserts = calls.filter((c) => c.sql.includes("INSERT INTO entities"));
    expect(entityInserts).toHaveLength(2);
    expect(entityInserts.map((c) => c.params[2])).toEqual(["billing-api", "payments-api"]);
    // metadata (params[3]) carries the real documentId this call was passed,
    // not an empty object - what makes `lastSeenDocumentId` meaningful.
    expect(entityInserts.map((c) => c.params[3])).toEqual([
      JSON.stringify({ lastSeenDocumentId: DOCUMENT_ID }),
      JSON.stringify({ lastSeenDocumentId: DOCUMENT_ID }),
    ]);

    const linkInsert = calls.find((c) => c.sql.includes("INSERT INTO links"))!;
    expect(linkInsert.params).toEqual([TENANT_ID, "entity-billing-api", "entity-payments-api", "calls", 2, "{}"]);

    const factContextInsert = calls.find((c) => c.sql.includes("INSERT INTO fact_context"))!;
    expect(factContextInsert.params[0]).toBe(TENANT_ID);
    expect(factContextInsert.params[1]).toBe("link-1");

    // The AGE mirror queries must all come AFTER the relational writes
    // (this file's own "CONSISTENCY MODEL" note: relational commits first).
    const relationalIndices = [...entityInserts, linkInsert, factContextInsert].map((c) => calls.indexOf(c));
    const nodeMerges = calls.filter((c) => c.sql.includes("MERGE (n:Entity"));
    const edgeMerges = calls.filter((c) => c.sql.includes("MERGE (a)-[r:RELATES"));
    expect(nodeMerges).toHaveLength(2);
    expect(edgeMerges).toHaveLength(1);
    const graphIndices = [...nodeMerges, ...edgeMerges].map((c) => calls.indexOf(c));
    expect(Math.max(...relationalIndices)).toBeLessThan(Math.min(...graphIndices));

    // Node-merge params carry the resolved relational id + tenant_id, never
    // a bare name (defense-in-depth tenant tagging on every graph write).
    const firstNodeParams = JSON.parse(nodeMerges[0]!.params[0] as string);
    expect(firstNodeParams).toMatchObject({ tenant_id: TENANT_ID, id: "entity-billing-api", type: "service" });

    const edgeParams = JSON.parse(edgeMerges[0]!.params[0] as string);
    expect(edgeParams).toEqual({
      tenant_id: TENANT_ID,
      from_id: "entity-billing-api",
      to_id: "entity-payments-api",
      rel: "calls",
      weight: 2,
      // FACT_CONTEXT.sensitivity is "internal" -> sensitivityRank 1
      // (domain/index-query-filters.ts) - mirrored onto the edge so
      // traverse()'s per-hop sensitivity hard filter has a real signal to
      // read back (kb-graph-cypher.ts's parseAgtypeEdgeSensitivityRanks).
      sensitivity_rank: 1,
      // FACT_CONTEXT sets none of these - mirrored as null (unbounded),
      // not omitted, so traverse()'s per-hop temporal filter can tell
      // "no window" apart from "not yet mirrored".
      effective_from: null,
      effective_until: null,
      recurrence: null,
    });
  });

  it("records entity -> document provenance once per call, covering relationship endpoints resolved from existing rows", async () => {
    const { pools, calls } = fakePools((sql, params) => {
      if (sql.includes("SELECT id FROM entities")) {
        return { rows: [{ id: "entity-existing" }] };
      }
      return responder(sql, params);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await store.upsertEntities(
      {
        entities: [{ type: "service", name: "billing-api" }],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "existing" },
            rel: "calls",
            factContext: FACT_CONTEXT,
          },
        ],
      },
      DOCUMENT_ID,
    );

    const provenance = calls.filter((c) => c.sql.includes("INSERT INTO entity_documents"));
    expect(provenance).toHaveLength(1);
    expect(provenance[0]!.params).toEqual([TENANT_ID, ["entity-billing-api", "entity-existing"], DOCUMENT_ID]);
    // The flag is copied from the document row at write time so provenance survives document deletion.
    expect(provenance[0]!.sql).toMatch(/llm_enrichment[\s\S]*FROM documents/);
    // Re-ingest refreshes the copied flag (review pass 2 #8); a stale flag is never left behind.
    expect(provenance[0]!.sql).toMatch(/ON CONFLICT \(tenant_id, entity_id, document_id\) DO UPDATE SET llm_enrichment = EXCLUDED\.llm_enrichment/);
  });

  it("resolves a relationship's endpoint against an already-stored entity not present in this call's own entities array", async () => {
    const { pools, calls } = fakePools((sql, params) => {
      if (sql.includes("SELECT id FROM entities")) {
        return { rows: [{ id: "existing-entity-id" }] };
      }
      return responder(sql, params);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await store.upsertEntities(
      {
        entities: [{ type: "service", name: "billing-api" }],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "already-in-db" },
            rel: "calls",
            factContext: FACT_CONTEXT,
          },
        ],
      },
      DOCUMENT_ID,
    );

    const linkInsert = calls.find((c) => c.sql.includes("INSERT INTO links"))!;
    expect(linkInsert.params[2]).toBe("existing-entity-id");

    // The lookup itself must be scoped to this tenant AND the endpoint's
    // real type/name - not a bare/empty params array (would silently match
    // any row for this SQL shape, or crash on a $2/$3 bind mismatch).
    const selectEntityId = calls.find((c) => c.sql.includes("SELECT id FROM entities"))!;
    expect(selectEntityId.params).toEqual([TENANT_ID, "service", "already-in-db"]);
  });

  it("throws UnresolvableEntityReferenceError, with the unresolved entity's type/name in the message and matching error name, when a relationship references an entity that exists nowhere", async () => {
    const { pools } = fakePools((sql, params) => {
      if (sql.includes("SELECT id FROM entities")) {
        return { rows: [] };
      }
      return responder(sql, params);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    let caught: unknown;
    try {
      await store.upsertEntities(
        {
          entities: [],
          relationships: [
            {
              fromEntity: { type: "service", name: "ghost" },
              toEntity: { type: "service", name: "also-ghost" },
              rel: "calls",
              factContext: FACT_CONTEXT,
            },
          ],
        },
        DOCUMENT_ID,
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(UnresolvableEntityReferenceError);
    expect((caught as Error).name).toBe("UnresolvableEntityReferenceError");
    expect((caught as Error).message).toBe(
      "indexing/adapters/age: relationship references entity (type=service, name=ghost) that is neither in this call's own entities nor already stored",
    );
  });

  it("passes through defined effectiveFrom/effectiveUntil/recurrence/environment/region/components values instead of coercing them to null", async () => {
    const { pools, calls } = fakePools(responder);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const fullFactContext: FactContextWrite = {
      ...FACT_CONTEXT,
      effectiveFrom: "2026-02-01T00:00:00Z",
      effectiveUntil: "2026-03-01T00:00:00Z",
      recurrence: "annual",
      environment: "production",
      region: "eu-west-1",
      components: ["billing"],
    };

    await store.upsertEntities(
      {
        entities: [
          { type: "service", name: "billing-api" },
          { type: "service", name: "payments-api" },
        ],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "payments-api" },
            rel: "calls",
            factContext: fullFactContext,
          },
        ],
      },
      DOCUMENT_ID,
    );

    const factContextInsert = calls.find((c) => c.sql.includes("INSERT INTO fact_context"))!;
    // params: [tenantId, linkId, scopes, scopeSource, assertedAt, effectiveFrom,
    //          effectiveUntil, recurrence, epistemicStatus, trustTier, sensitivity, environment, region, components]
    expect(factContextInsert.params[5]).toBe("2026-02-01T00:00:00Z");
    expect(factContextInsert.params[6]).toBe("2026-03-01T00:00:00Z");
    // Decision D1 (2026-08-09) — a relationship's recurrence must reach the
    // link's fact_context row, not just a document proposition's.
    expect(factContextInsert.params[7]).toBe("annual");
    expect(factContextInsert.params[11]).toBe("production");
    expect(factContextInsert.params[12]).toBe("eu-west-1");
    // Decision D2 (2026-08-09) — threaded exactly like environment/region above.
    expect(factContextInsert.params[13]).toEqual(["billing"]);
  });

  it("binds a null recurrence when the relationship's factContext omits it", async () => {
    const { pools, calls } = fakePools(responder);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await store.upsertEntities(
      {
        entities: [
          { type: "service", name: "billing-api" },
          { type: "service", name: "payments-api" },
        ],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "payments-api" },
            rel: "calls",
            factContext: FACT_CONTEXT,
          },
        ],
      },
      DOCUMENT_ID,
    );

    const factContextInsert = calls.find((c) => c.sql.includes("INSERT INTO fact_context"))!;
    expect(factContextInsert.params[7]).toBeNull();
  });

  it("mirrors defined effectiveFrom/effectiveUntil/recurrence onto the kb_graph edge, not just the fact_context row", async () => {
    const { pools, calls } = fakePools(responder);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await store.upsertEntities(
      {
        entities: [
          { type: "service", name: "billing-api" },
          { type: "service", name: "payments-api" },
        ],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "payments-api" },
            rel: "calls",
            factContext: {
              ...FACT_CONTEXT,
              effectiveFrom: "2026-02-01T00:00:00Z",
              effectiveUntil: "2026-03-01T00:00:00Z",
              recurrence: "annual",
            },
          },
        ],
      },
      DOCUMENT_ID,
    );

    const edgeMerge = calls.find((c) => c.sql.includes("MERGE (a)-[r:RELATES"))!;
    const edgeParams = JSON.parse(edgeMerge.params[0] as string);
    // traverse()'s per-hop temporal hard filter (parseAgtypeEdgeTemporalWindows)
    // reads these back — without this mirror, an expired relationship fact
    // would be traversed and returned as current forever at depth > 1.
    expect(edgeParams).toMatchObject({
      effective_from: "2026-02-01T00:00:00Z",
      effective_until: "2026-03-01T00:00:00Z",
      recurrence: "annual",
    });
  });
});

describe("AgeGraphStore.upsertEntities — Layer 4 in-text supersession (plan-phase-5.md 'indexing/'s WRITE PATH ONLY')", () => {
  it("does NOT query supersession candidates when the relationship has no supersedesRef", async () => {
    const { pools, calls } = fakePools(responder);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await store.upsertEntities(
      {
        entities: [
          { type: "service", name: "billing-api" },
          { type: "service", name: "payments-api" },
        ],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "payments-api" },
            rel: "calls",
            factContext: FACT_CONTEXT,
          },
        ],
      },
      DOCUMENT_ID,
    );

    expect(calls.some((c) => c.sql.includes("FROM fact_context fc"))).toBe(false);
    expect(calls.some((c) => c.sql.includes("INSERT INTO fact_supersessions"))).toBe(false);
  });

  it("resolves supersedesRef and writes fact_supersessions AFTER inserting the relationship's own fact_context row", async () => {
    const { pools, calls } = fakePools((sql, params) => {
      if (sql.includes("FROM fact_context fc")) {
        return { rows: [{ fact_context_id: "fc-target", content: "the December 2025 integration doc" }] };
      }
      if (sql.includes("INSERT INTO fact_supersessions")) {
        return { rows: [] };
      }
      return responder(sql, params);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await store.upsertEntities(
      {
        entities: [
          { type: "service", name: "billing-api" },
          { type: "service", name: "payments-api" },
        ],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "payments-api" },
            rel: "calls",
            factContext: FACT_CONTEXT,
            supersedesRef: "the December 2025 integration doc",
          },
        ],
      },
      DOCUMENT_ID,
    );

    const factContextInsertIdx = calls.findIndex((c) => c.sql.includes("INSERT INTO fact_context"));
    const candidatesQueryIdx = calls.findIndex((c) => c.sql.includes("FROM fact_context fc"));
    const supersessionInsertIdx = calls.findIndex((c) => c.sql.includes("INSERT INTO fact_supersessions"));

    expect(candidatesQueryIdx).toBeGreaterThan(factContextInsertIdx);
    expect(supersessionInsertIdx).toBeGreaterThan(candidatesQueryIdx);

    const supersessionInsert = calls[supersessionInsertIdx]!;
    expect(supersessionInsert.params).toEqual([TENANT_ID, "fc-1", "fc-target", "in_text"]);
  });

  it("skips writing fact_supersessions (never fails the call) when supersedesRef matches no candidate", async () => {
    const { pools, calls } = fakePools((sql, params) => {
      if (sql.includes("FROM fact_context fc")) {
        return { rows: [] }; // no candidates match
      }
      return responder(sql, params);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await expect(
      store.upsertEntities(
        {
          entities: [
            { type: "service", name: "billing-api" },
            { type: "service", name: "payments-api" },
          ],
          relationships: [
            {
              fromEntity: { type: "service", name: "billing-api" },
              toEntity: { type: "service", name: "payments-api" },
              rel: "calls",
              factContext: FACT_CONTEXT,
              supersedesRef: "nothing matches this",
            },
          ],
        },
        DOCUMENT_ID,
      ),
    ).resolves.toBeUndefined();

    expect(calls.some((c) => c.sql.includes("INSERT INTO fact_supersessions"))).toBe(false);
  });
});

describe("AgeGraphStore.traverse — happy path, min-depth dedup + last-hop rel", () => {
  it("keeps only the shortest path per reachable entity, reporting the last hop's rel", async () => {
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return {
          rows: [
            // Same entity reached at depth 1 (via "calls") and depth 2 (via
            // "calls" then "depends_on") - only the depth-1 row should
            // survive. `rels` mirrors AGE's real (confirmed by running the
            // integration suite against live AGE 1.6.0-rc0) raw wire text
            // for `relationships(p)`: a JSON-array-like string with a
            // `::edge` suffix per element, NOT valid JSON as-is -
            // `parseAgtypeEdgeRels` (kb-graph-cypher.ts) is what strips that
            // suffix before parsing.
            edgeRow("e2", "service", "payments-api", ["calls"], 1),
            edgeRow("e2", "service", "payments-api", ["calls", "depends_on"], 2),
            edgeRow("e3", "concept", "billing", ["mentions"], 1),
          ],
        };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 3, undefined, "public");

    expect(result).toHaveLength(2);
    const e2 = result.find((n) => n.entityId === "e2")!;
    expect(e2).toMatchObject({ type: "service", name: "payments-api", rel: "calls", depth: 1 });
    const e3 = result.find((n) => n.entityId === "e3")!;
    expect(e3).toMatchObject({ type: "concept", name: "billing", rel: "mentions", depth: 1 });
  });

  it("applies relFilter in JS against every hop of a path — excludes a path with even one non-matching hop", async () => {
    // relFilter enforcement moved out of the cypher query into JS (see
    // TRAVERSE_CYPHER_SQL_TEMPLATE's own comment: AGE has no working
    // ALL()/list-comprehension path for this) - this test is what actually
    // proves that JS-side logic, since the SQL-level unit tests above never
    // exercise a non-empty relFilter.
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return {
          rows: [
            edgeRow("allowed", "service", "n1", ["calls"], 1),
            // Two hops - one matches the filter, one doesn't - the WHOLE
            // path must be excluded, not just the non-matching hop.
            edgeRow("partially-allowed", "service", "n2", ["calls", "depends_on"], 2),
            edgeRow("excluded", "service", "n3", ["depends_on"], 1),
          ],
        };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 3, ["calls"], "public");

    expect(result.map((n) => n.entityId).sort()).toEqual(["allowed"]);
  });

  it("treats an empty relFilter array as no filter at all — every path is kept", async () => {
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return { rows: [edgeRow("e1", "service", "n1", ["depends_on"], 1)] };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, [], "public");

    expect(result.map((n) => n.entityId)).toEqual(["e1"]);
  });

  it("defaults rel to the empty string for a path with zero parsed hops", async () => {
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return { rows: [edgeRow("e1", "service", "n1", [], 0)] };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, undefined, "public");

    expect(result).toEqual([{ entityId: "e1", type: "service", name: "n1", rel: "", depth: 0 }]);
  });

  it("overwrites an earlier-seen entity when a LATER row reports a strictly smaller depth", async () => {
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return {
          rows: [
            // Same entity, seen FIRST at the deeper depth, then again at a
            // strictly SHALLOWER depth via a different rel - the shallower
            // row must win, proving the comparison is a real `<`, not just
            // "keep whatever was seen first".
            edgeRow("e1", "service", "n1", ["depends_on", "calls"], 2),
            edgeRow("e1", "service", "n1", ["mentions"], 1),
          ],
        };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 3, undefined, "public");

    expect(result).toEqual([{ entityId: "e1", type: "service", name: "n1", rel: "mentions", depth: 1 }]);
  });

  it("keeps the FIRST-seen row (does not overwrite) when a later row reports the SAME depth, not a smaller one", async () => {
    const { pools } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return {
          rows: [
            edgeRow("e1", "service", "n1", ["first-rel"], 1),
            edgeRow("e1", "service", "n1", ["second-rel"], 1), // same depth - must NOT overwrite
          ],
        };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 3, undefined, "public");

    expect(result).toEqual([{ entityId: "e1", type: "service", name: "n1", rel: "first-rel", depth: 1 }]);
  });
});

describe("AgeGraphStore.traverse — sensitivity hard filter (2026-09-05 fix: depth>1 used to leak every reachable node regardless of the caller's accessLevel)", () => {
  function poolsForRows(rows: unknown[]) {
    return fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return { rows };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    }).pools;
  }

  it("excludes a path whose only hop is more restrictive than the caller's accessLevel", async () => {
    const pools = poolsForRows([edgeRow("confidential-entity", "service", "n1", ["calls"], 1, [3])]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, undefined, "internal");

    expect(result).toEqual([]);
  });

  it("includes a path whose hop sensitivity is within the caller's accessLevel", async () => {
    const pools = poolsForRows([edgeRow("internal-entity", "service", "n1", ["calls"], 1, [1])]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, undefined, "internal");

    expect(result.map((n) => n.entityId)).toEqual(["internal-entity"]);
  });

  it("excludes the WHOLE path when even one of several hops exceeds accessLevel, even if the LAST hop (the one whose rel is reported) is within it", async () => {
    const pools = poolsForRows([
      edgeRow("e2", "service", "n2", ["calls", "depends_on"], 2, [0, 3]),
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 2, undefined, "internal");

    expect(result).toEqual([]);
  });

  it("fails closed for an edge with no mirrored sensitivity_rank at all (a pre-fix AGE mirror), regardless of accessLevel", async () => {
    const pools = poolsForRows([edgeRowWithoutSensitivity("e1", "service", "n1", ["calls"], 1)]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    // Even the MOST permissive accessLevel must not let a missing-signal
    // edge through - "no recorded sensitivity" must never mean "public".
    const result = await store.traverse(ENTITY_ID, 1, undefined, "confidential");

    expect(result).toEqual([]);
  });

  it("prefers a longer but permitted path over a shorter but forbidden one to the same entity", async () => {
    const pools = poolsForRows([
      // Shortest path (depth 1) is too sensitive; a longer path (depth 2)
      // to the SAME entity is within accessLevel and must still surface.
      edgeRow("e1", "service", "n1", ["calls"], 1, [3]),
      edgeRow("e1", "service", "n1", ["calls", "mentions"], 2, [0, 0]),
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 2, undefined, "public");

    expect(result).toEqual([{ entityId: "e1", type: "service", name: "n1", rel: "mentions", depth: 2 }]);
  });
});

describe("AgeGraphStore.traverse — temporal hard filter (closes the 'temporal/supersession hard-filtering at depth>1 remains a known, separate gap' note)", () => {
  function poolsForRows(rows: unknown[]) {
    return fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return { rows };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    }).pools;
  }

  it("excludes a path whose only hop's mirrored window has already lapsed by asOf", async () => {
    const pools = poolsForRows([
      temporalEdgeRow("expired-entity", "service", "n1", "calls", { effectiveUntil: "2026-01-01T00:00:00Z" }),
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, undefined, "public", "2026-06-01T00:00:00Z", false, true);

    expect(result).toEqual([]);
  });

  it("includes a path whose hop is currently within its mirrored window", async () => {
    const pools = poolsForRows([
      temporalEdgeRow("current-entity", "service", "n1", "calls", {
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveUntil: "2026-12-31T00:00:00Z",
      }),
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, undefined, "public", "2026-06-01T00:00:00Z", false, true);

    expect(result.map((n) => n.entityId)).toEqual(["current-entity"]);
  });

  it("includes an otherwise-expired hop when includeExpired is true", async () => {
    const pools = poolsForRows([
      temporalEdgeRow("expired-entity", "service", "n1", "calls", { effectiveUntil: "2026-01-01T00:00:00Z" }),
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, undefined, "public", "2026-06-01T00:00:00Z", true, true);

    expect(result.map((n) => n.entityId)).toEqual(["expired-entity"]);
  });

  it("applies NO temporal filtering at all when asOf is omitted — the exact pre-fix behavior, for callers that don't supply it", async () => {
    const pools = poolsForRows([
      temporalEdgeRow("expired-entity", "service", "n1", "calls", { effectiveUntil: "2026-01-01T00:00:00Z" }),
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, undefined, "public");

    expect(result.map((n) => n.entityId)).toEqual(["expired-entity"]);
  });

  it("treats a hop with no mirrored temporal properties at all as unbounded (always in-window), unlike sensitivity's fail-closed default", async () => {
    const pools = poolsForRows([edgeRow("no-window-entity", "service", "n1", ["calls"], 1)]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 1, undefined, "public", "2026-06-01T00:00:00Z", false, true);

    expect(result.map((n) => n.entityId)).toEqual(["no-window-entity"]);
  });

  it("excludes the WHOLE path when even one of several hops is out of window, even if the LAST hop (the one whose rel is reported) is in-window", async () => {
    const pools = poolsForRows([
      {
        entity_id: JSON.stringify("e2"),
        entity_type: JSON.stringify("service"),
        entity_name: JSON.stringify("n2"),
        rels:
          `[{"properties": {"rel": "calls", "effective_until": ${JSON.stringify("2026-01-01T00:00:00Z")}}}::edge, ` +
          `{"properties": {"rel": "depends_on"}}::edge]`,
        path_depth: "2",
      },
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    const result = await store.traverse(ENTITY_ID, 2, undefined, "public", "2026-06-01T00:00:00Z", false, true);

    expect(result).toEqual([]);
  });

  it("honors a mirrored annual recurrence when recurringWindowsEnabled is true — an in-season asOf is included even though the anchor year (2020) is long past", async () => {
    const pools = poolsForRows([
      temporalEdgeRow("seasonal-entity", "service", "n1", "calls", {
        effectiveFrom: "2020-12-01T00:00:00Z",
        effectiveUntil: "2020-12-31T00:00:00Z",
        recurrence: "annual",
      }),
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    // Same month-day span (Dec 1-31) as the anchor, just a later year -
    // in-season under the recurring reading regardless of the anchor's own
    // year.
    const result = await store.traverse(ENTITY_ID, 1, undefined, "public", "2026-12-15T00:00:00Z", false, true);

    expect(result.map((n) => n.entityId)).toEqual(["seasonal-entity"]);
  });

  it("falls back to plain fixed-window semantics (ignores the mirrored recurrence) when recurringWindowsEnabled is false — the SAME asOf that recurrence includes above is excluded here", async () => {
    const pools = poolsForRows([
      temporalEdgeRow("seasonal-entity", "service", "n1", "calls", {
        effectiveFrom: "2020-12-01T00:00:00Z",
        effectiveUntil: "2020-12-31T00:00:00Z",
        recurrence: "annual",
      }),
    ]);
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    // Identical fixture and asOf to the test above, only the flag differs -
    // under the FIXED-window reading, the window ended in 2020, so a 2026
    // asOf is simply expired, proving the flag genuinely switches which
    // predicate is applied rather than being a no-op.
    const result = await store.traverse(ENTITY_ID, 1, undefined, "public", "2026-12-15T00:00:00Z", false, false);

    expect(result).toEqual([]);
  });
});

describe("AgeGraphStore — ensureGraph's create-graph round-trip is issued once per store instance, not once per call", () => {
  it("does not re-issue the idempotent create_graph statement on a second traverse call once the graph has been ensured", async () => {
    const { pools, calls } = fakePools((sql) => {
      if (sql.includes("resolve_entity_tenant")) {
        return { rows: [{ tenant_id: TENANT_ID }] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("set_config") || sql.includes("search_path")) {
        return { rows: [] };
      }
      if (sql.includes("DO $$")) {
        return { rows: [] };
      }
      if (sql.includes("MATCH p = (start:Entity")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in this test: ${sql}`);
    });
    const store = new AgeGraphStore(pools, fakeTenantResolver());

    await store.traverse(ENTITY_ID, 1, undefined, "public");
    await store.traverse(ENTITY_ID, 1, undefined, "public");

    const ensureCalls = calls.filter((c) => c.sql.includes("DO $$"));
    expect(ensureCalls).toHaveLength(1);
  });
});

describe("AgeGraphStore.upsertEntities — AGE concurrent-vertex-update retry", () => {
  const input = { entities: [{ type: "tool", name: "pnpm" }], relationships: [] };

  it("retries the idempotent mirror when AGE reports 'Entity failed to be updated', then succeeds", async () => {
    let failuresLeft = 2;
    const { pools, calls } = fakePools((sql, params) => {
      if (sql.includes("MERGE (n:Entity") && failuresLeft-- > 0) throw new Error("Entity failed to be updated: 3");
      return responder(sql, params);
    });
    await new AgeGraphStore(pools, fakeTenantResolver()).upsertEntities(input, DOCUMENT_ID);
    expect(calls.filter((c) => c.sql.includes("MERGE (n:Entity"))).toHaveLength(3);
    // the relational write is not repeated by a mirror retry
    expect(calls.filter((c) => c.sql.includes("INSERT INTO entities"))).toHaveLength(1);
  });

  it("forwards the retry-event callback given to the store when the mirror is contended", async () => {
    let failuresLeft = 1;
    const { pools } = fakePools((sql, params) => {
      if (sql.includes("MERGE (n:Entity") && failuresLeft-- > 0) throw new Error("Entity failed to be updated: 3");
      return responder(sql, params);
    });
    const events: string[] = [];
    await new AgeGraphStore(pools, fakeTenantResolver(), (e) => events.push(e)).upsertEntities(input, DOCUMENT_ID);
    expect(events).toEqual(["retried"]);
  });

  it("does not retry an unrelated mirror error", async () => {
    const { pools, calls } = fakePools((sql, params) => {
      if (sql.includes("MERGE (n:Entity")) throw new Error("syntax error");
      return responder(sql, params);
    });
    await expect(new AgeGraphStore(pools, fakeTenantResolver()).upsertEntities(input, DOCUMENT_ID)).rejects.toThrow(
      "syntax error",
    );
    expect(calls.filter((c) => c.sql.includes("MERGE (n:Entity"))).toHaveLength(1);
  });

  it("reports each retry and a final exhausted event when the cap is hit", async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const result = withAgeConcurrencyRetry(async () => {
        throw new Error("Entity failed to be updated: 3");
      }, (e) => events.push(e));
      const assertion = expect(result).rejects.toThrow("Entity failed to be updated");
      await vi.advanceTimersByTimeAsync(60_000);
      await assertion;
      expect(events).toEqual([...Array(9).fill("retried"), "exhausted"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports no event for a non-contention error", async () => {
    const events: string[] = [];
    await expect(withAgeConcurrencyRetry(async () => { throw new Error("syntax error"); }, (e) => events.push(e))).rejects.toThrow("syntax error");
    expect(events).toEqual([]);
  });

  it("gives up and rethrows after the attempt cap", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const result = withAgeConcurrencyRetry(async () => {
        attempts++;
        throw new Error("Entity failed to be updated: 3");
      });
      const assertion = expect(result).rejects.toThrow("Entity failed to be updated");
      await vi.advanceTimersByTimeAsync(60_000);
      await assertion;
      expect(attempts).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });
});
