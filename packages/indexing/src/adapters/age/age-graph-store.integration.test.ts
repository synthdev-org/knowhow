// The AGE `GraphStore` adapter's ONE integration suite — the FIRST AND ONLY
// AGE-touching test suite in the whole build (plan-phase-5.md "The AGE
// GraphStore adapter": "its integration suite is the first and only
// AGE-touching test suite in the whole build" — a genuinely notable
// milestone, called out in this stage's report). Scoped to GRAPH BEHAVIOR
// ONLY, per this stage's brief: the relational `entities`/`links` tables'
// own cross-tenant RLS cases live in `pg-index-query.integration.test.ts`
// (which already seeds richer entity/link fixtures for its own
// resolveEntity/neighbors coverage — extending that suite rather than
// duplicating a second RLS proof here or in
// `postgres-adapters.integration.test.ts`); `communities`' cross-tenant RLS
// case lives in `postgres-adapters.integration.test.ts` (`PgCommunityStore`'s
// own suite). Not duplicated here — this suite's job stays graph behavior
// only.
//
// Proves:
//   1. Schema/graph creation applies cleanly against a real compose Postgres
//      with AGE preloaded (`ENSURE_KB_GRAPH_SQL`'s idempotent
//      `create_graph`, exercised via the adapter itself, not by hand).
//   2. `upsertEntities` correctly mirrors relational entities/links into
//      `kb_graph` (verified by querying the graph directly, independent of
//      the adapter's own `traverse`).
//   3. `traverse` returns correct multi-hop results, respecting `relFilter`.
//   4. Cross-tenant graph isolation: tenant A's `traverse` call can never
//      reach tenant B's nodes/edges even when both exist in the same
//      `kb_graph` — the graph-equivalent of every other table's RLS
//      cross-tenant case, written by hand here since AGE has no native RLS
//      to lean on (this stage's brief: "do not skip this just because it's
//      harder to set up than a bare SQL RLS check").
//
// Requires the `postgres` compose service to be up, with the AGE-enabled
// image built (docker/postgres.Dockerfile):
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { FactContextWrite } from "../../domain/dtos.js";
import { PgIndexQuery } from "../postgres/pg-index-query.js";
import type { TenantPoolMap } from "../postgres/pg-pool.js";
import { AgeGraphStore } from "./age-graph-store.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "0001_create_documents.sql",
  "0002_create_chunks.sql",
  "0003_create_embeddings.sql",
  "0004_create_fact_context.sql",
  "0005_create_propositions.sql",
  "0006_create_fact_supersessions.sql",
  "0007_create_summaries.sql",
  "0008_create_entities.sql",
  "0009_create_links.sql",
  "0010_create_communities.sql",
  "0011_create_graph_tenant_resolution.sql",
  // Decision D1/D2 (2026-08-09, docs/plans/plan-context-intelligence.md):
  // `UPSERT_LINK_FACT_CONTEXT_SQL` binds `components` directly (WP4) — this
  // suite's own INSERTs need the column to exist. 0014 included alongside it
  // for the same sequential-migration reason every other suite applies both.
  "0014_add_fact_context_recurrence.sql",
  "0015_add_fact_context_components.sql",
  "0020_add_document_ingest_fingerprint.sql",
  "0021_create_container_indexing_policy.sql",
  "0022_create_tenant_indexing_default.sql",
  "0023_add_document_container_policy_stamp.sql",
  "0024_create_entity_document_provenance.sql",
  "0027_documents_visibility.sql", "0028_documents_expires_at.sql", "0029_create_memory_costing_settings.sql", "0030_memory_costing_capture_allowed.sql", "0031_documents_group_visibility.sql", "0032_memory_costing_reflect.sql",
].map((f) => path.join(CURRENT_DIR, "../postgres/migrations", f));

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const FACT_CONTEXT: FactContextWrite = {
  scopes: ["global"],
  scopeSource: "inherited",
  assertedAt: "2026-01-01T00:00:00Z",
  trustTier: 2,
  sensitivity: "internal",
  epistemicStatus: "stated",
  components: [],
};

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

async function dropAllTables(client: Client): Promise<void> {
  await client.query("DROP TABLE IF EXISTS communities CASCADE;");
  await client.query("DROP TABLE IF EXISTS links CASCADE;");
  await client.query("DROP TABLE IF EXISTS entity_documents CASCADE;");
  await client.query("DROP TABLE IF EXISTS entities CASCADE;");
  await client.query("DROP TABLE IF EXISTS summaries CASCADE;");
  await client.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
  await client.query("DROP TABLE IF EXISTS propositions CASCADE;");
  await client.query("DROP TABLE IF EXISTS fact_context CASCADE;");
  await client.query("DROP TABLE IF EXISTS embeddings CASCADE;");
  await client.query("DROP TABLE IF EXISTS chunks CASCADE;");
  await client.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
  await client.query("DROP TABLE IF EXISTS documents CASCADE;");
  await client.query("DROP FUNCTION IF EXISTS resolve_document_tenant(UUID);");
  await client.query("DROP FUNCTION IF EXISTS resolve_entity_tenant(UUID);");
  await client.query("DROP FUNCTION IF EXISTS list_entity_tenants();");
}

describe("indexing/adapters/age — AgeGraphStore against real Postgres + Apache AGE", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
  const store = new AgeGraphStore(pools, tenantResolver);

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS age;");

    // JUDGMENT CALL / bug found by actually running this suite (see this
    // stage's report): deliberately NEVER `SET search_path` to include
    // `ag_catalog` on this connection. Doing so BEFORE running the plain
    // relational migrations below silently redirects their unqualified
    // `CREATE TABLE`/`CREATE FUNCTION` statements into the `ag_catalog`
    // schema (the first schema in search_path) instead of `public` - the
    // adapter's own pool connections (default search_path, `public` only)
    // then can't find them at all, failing with "function ... does not
    // exist". Every AGE-specific call in this file and in age-graph-store.ts
    // is schema-qualified (`ag_catalog.cypher(...)`, `ag_catalog.
    // create_graph(...)`, `ag_catalog.drop_graph(...)` below) specifically
    // so `search_path` never needs to be touched at all.
    await dropAllTables(setupClient);
    // Idempotent - safe even if a prior run left the graph behind.
    await setupClient
      .query("SELECT ag_catalog.drop_graph('kb_graph', true);")
      .catch(() => {
        // No pre-existing graph - fine.
      });

    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    // Safe to set AFTER migrations (never before - see the note above): this
    // client is used for this suite's own direct verification `cypher()`
    // calls below, which need `ag_catalog` on search_path for AGE's
    // internally-generated operators to resolve (age-graph-store.ts's
    // `ensureGraph` doc comment has the full writeup) - plain table lookups
    // (e.g. `insertDocument`'s `INSERT INTO documents`) are unaffected since
    // `ag_catalog` has no same-named tables to shadow them with.
    await setupClient.query('SET search_path = ag_catalog, "$user", public;');
  }, 60_000);

  afterAll(async () => {
    await pool.end();
    await setupClient
      .query("SELECT ag_catalog.drop_graph('kb_graph', true);")
      .catch(() => {
        // Nothing to drop - fine.
      });
    await dropAllTables(setupClient);
    await setupClient.end();
  }, 60_000);

  async function insertDocument(tenantId: string): Promise<string> {
    const { rows } = await setupClient.query<{ id: string }>(
      `INSERT INTO documents (tenant_id, source, source_id, content)
       VALUES ($1, 'fixture', $2, 'doc content') RETURNING id;`,
      [tenantId, `doc-${randomUUID()}`],
    );
    return rows[0]!.id;
  }

  async function graphNodeCount(tenantId: string): Promise<number> {
    const { rows } = await setupClient.query<{ n: string }>(
      `SELECT * FROM ag_catalog.cypher('kb_graph', $$
         MATCH (n:Entity {tenant_id: $tenant_id})
         RETURN count(n)
       $$, $1::ag_catalog.agtype) AS (n ag_catalog.agtype);`,
      [JSON.stringify({ tenant_id: tenantId })],
    );
    return Number(rows[0]!.n);
  }

  describe("entity_documents provenance flag refresh (review pass 2 #8)", () => {
    it("re-ingesting a flagged document after it is re-enabled refreshes the copied flag and clears the exclusion", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);
      const write = () => store.upsertEntities({ entities: [{ type: "service", name: "prov-flag-svc" }], relationships: [] }, documentId);
      const flagOf = async (): Promise<boolean> => {
        const { rows } = await setupClient.query<{ llm_enrichment: boolean }>(
          "SELECT llm_enrichment FROM entity_documents WHERE tenant_id = $1 AND document_id = $2",
          [tenantId, documentId],
        );
        expect(rows).toHaveLength(1);
        return rows[0]!.llm_enrichment;
      };

      await setupClient.query("UPDATE documents SET llm_enrichment = false WHERE id = $1", [documentId]);
      await write();
      expect(await flagOf()).toBe(false);

      await setupClient.query("UPDATE documents SET llm_enrichment = true WHERE id = $1", [documentId]);
      await write();
      expect(await flagOf()).toBe(true);
    });
  });

  describe("graph creation + upsertEntities mirrors relational data into kb_graph", () => {
    it("creates entities/links relationally AND mirrors matching nodes/edges into kb_graph", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);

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
              weight: 3,
              factContext: FACT_CONTEXT,
            },
          ],
        },
        documentId,
      );

      const { rows: entityRows } = await setupClient.query<{ name: string }>(
        "SELECT name FROM entities WHERE tenant_id = $1 ORDER BY name",
        [tenantId],
      );
      expect(entityRows.map((r) => r.name)).toEqual(["billing-api", "payments-api"]);

      const { rows: linkRows } = await setupClient.query<{ rel: string; weight: number }>(
        "SELECT rel, weight FROM links WHERE tenant_id = $1",
        [tenantId],
      );
      expect(linkRows).toEqual([{ rel: "calls", weight: 3 }]);

      const { rows: factContextRows } = await setupClient.query(
        "SELECT * FROM fact_context WHERE tenant_id = $1 AND subject_type = 'link'",
        [tenantId],
      );
      expect(factContextRows).toHaveLength(1);

      expect(await graphNodeCount(tenantId)).toBe(2);

      const { rows: edgeRows } = await setupClient.query<{ rel: string; weight: string; sensitivity_rank: string }>(
        `SELECT * FROM ag_catalog.cypher('kb_graph', $$
           MATCH (:Entity {tenant_id: $tenant_id})-[r:RELATES]->(:Entity {tenant_id: $tenant_id})
           RETURN r.rel, r.weight, r.sensitivity_rank
         $$, $1::ag_catalog.agtype) AS (rel ag_catalog.agtype, weight ag_catalog.agtype, sensitivity_rank ag_catalog.agtype);`,
        [JSON.stringify({ tenant_id: tenantId })],
      );
      expect(edgeRows).toHaveLength(1);
      expect(JSON.parse(edgeRows[0]!.rel)).toBe("calls");
      expect(JSON.parse(edgeRows[0]!.weight)).toBe(3);
      // FACT_CONTEXT.sensitivity is "internal" -> sensitivityRank 1 (this
      // fix's mirror onto the edge, read back by traverse()'s hard filter).
      expect(JSON.parse(edgeRows[0]!.sensitivity_rank)).toBe(1);
    });

    it("persists a relationship's recurrence onto its fact_context row (Decision D1 — link facts, not just document facts)", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);

      await store.upsertEntities(
        {
          entities: [
            { type: "concept", name: "holiday-promo" },
            { type: "concept", name: "acme" },
          ],
          relationships: [
            {
              fromEntity: { type: "concept", name: "holiday-promo" },
              toEntity: { type: "concept", name: "acme" },
              rel: "runs_with",
              weight: 1,
              factContext: {
                ...FACT_CONTEXT,
                recurrence: "annual",
                effectiveFrom: "2026-12-01T00:00:00Z",
                effectiveUntil: "2026-12-31T00:00:00Z",
              },
            },
          ],
        },
        documentId,
      );

      const { rows: factContextRows } = await setupClient.query<{ recurrence: string | null }>(
        "SELECT recurrence FROM fact_context WHERE tenant_id = $1 AND subject_type = 'link'",
        [tenantId],
      );
      expect(factContextRows).toEqual([{ recurrence: "annual" }]);
    });

    it("upserting the same entity twice does not duplicate the kb_graph node (MERGE semantics)", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);

      const input = {
        entities: [{ type: "concept" as const, name: "idempotency" }],
        relationships: [],
      };
      await store.upsertEntities(input, documentId);
      await store.upsertEntities(input, documentId);

      expect(await graphNodeCount(tenantId)).toBe(1);
    });
  });

  // docs/plans/plan-code-ast-analysis.md Phase 3, "Entity sensitivity
  // enforcement" — the real write->read round-trip for `sourceSensitivity`
  // (this plan's Security review, "Sensitivity/access-level bypass via
  // direct entity resolution"). Proves the corrected SQL/DTO wiring itself,
  // not just the filter logic (index-query-filters.test.ts already covers
  // that query-independent half against a fake `ResolvedEntity[]`).
  //
  // `indexQuery` here reuses the SAME `store` instance as its (unused)
  // `GraphStore` dependency — `resolveEntity` never delegates to it (only
  // `neighbors`' depth>1 arm does), so this is just a convenient real
  // instance, not a claim this suite exercises traversal here.
  describe("resolveEntity — sourceSensitivity write->read round-trip (Phase 3 'Entity sensitivity enforcement')", () => {
    const indexQuery = new PgIndexQuery(pools, tenantResolver, store);

    it("a written sourceSensitivity survives the merge-based UPSERT_ENTITY_SQL and comes back through the widened SELECT/ResolvedEntity shape intact", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);
      const entityName = `restricted-file-${randomUUID()}`;

      // Passed through a typed variable (not an inline object literal) so
      // TypeScript's excess-property check doesn't fire against
      // `upsertEntities`'s own still-`{type,name}`-only declared parameter
      // type (GraphStore is deliberately left untouched by this phase,
      // Compatibility & rollout) — this is exactly how the real production
      // caller (`buildEntityExtractionWrite`'s `EntityExtractionWrite`)
      // reaches this method too, never via an inline literal.
      const entities: Array<{ type: string; name: string; metadata?: Record<string, unknown> }> = [
        { type: "symbol", name: entityName, metadata: { sourceSensitivity: "restricted" } },
      ];
      await store.upsertEntities({ entities, relationships: [] }, documentId);

      const resolved = await indexQuery.resolveEntity({
        viewer: null, viewerGroups: [],
        tenantId,
        selector: { name: entityName },
        accessLevel: "confidential",
      });

      expect(resolved).toEqual([
        {
          id: expect.any(String),
          name: entityName,
          type: "symbol",
          metadata: expect.objectContaining({ sourceSensitivity: "restricted" }),
        },
      ]);
    });

    it("a second write to the SAME entity with different metadata content but the same sourceSensitivity proves the JSONB merge doesn't silently drop it", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);
      const entityName = `merge-proof-${randomUUID()}`;

      const firstWrite: Array<{ type: string; name: string; metadata?: Record<string, unknown> }> = [
        { type: "symbol", name: entityName, metadata: { sourceSensitivity: "restricted" } },
      ];
      await store.upsertEntities({ entities: firstWrite, relationships: [] }, documentId);

      // A second write from a DIFFERENT document, with different metadata
      // content, same sourceSensitivity — the merge SQL
      // (`metadata = entities.metadata || EXCLUDED.metadata`) must keep
      // BOTH prior and new keys, not overwrite wholesale.
      const secondDocumentId = await insertDocument(tenantId);
      const secondWrite: Array<{ type: string; name: string; metadata?: Record<string, unknown> }> = [
        { type: "symbol", name: entityName, metadata: { sourceSensitivity: "restricted", otherKey: "otherValue" } },
      ];
      await store.upsertEntities({ entities: secondWrite, relationships: [] }, secondDocumentId);

      const { rows } = await setupClient.query<{ metadata: Record<string, unknown> }>(
        "SELECT metadata FROM entities WHERE tenant_id = $1 AND name = $2",
        [tenantId, entityName],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.metadata).toMatchObject({
        sourceSensitivity: "restricted",
        otherKey: "otherValue",
        lastSeenDocumentId: secondDocumentId,
      });

      const resolved = await indexQuery.resolveEntity({
        viewer: null, viewerGroups: [],
        tenantId,
        selector: { name: entityName },
        accessLevel: "confidential",
      });
      expect(resolved[0]!.metadata).toMatchObject({ sourceSensitivity: "restricted", otherKey: "otherValue" });
    });

    it("a caller with accessLevel 'restricted'/'confidential' sees a restricted entity; 'public'/'internal' does not", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);
      const entityName = `access-gated-${randomUUID()}`;

      const entities: Array<{ type: string; name: string; metadata?: Record<string, unknown> }> = [
        { type: "symbol", name: entityName, metadata: { sourceSensitivity: "restricted" } },
      ];
      await store.upsertEntities({ entities, relationships: [] }, documentId);

      for (const accessLevel of ["restricted", "confidential"] as const) {
        const resolved = await indexQuery.resolveEntity({ viewer: null, viewerGroups: [], tenantId, selector: { name: entityName }, accessLevel });
        expect(resolved).toHaveLength(1);
      }

      for (const accessLevel of ["public", "internal"] as const) {
        const resolved = await indexQuery.resolveEntity({ viewer: null, viewerGroups: [], tenantId, selector: { name: entityName }, accessLevel });
        expect(resolved).toEqual([]);
      }
    });

    it("an entity with no sourceSensitivity is present for every access level (backward compatibility)", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);
      const entityName = `legacy-no-sensitivity-${randomUUID()}`;

      // No metadata at all — every entity written before this phase, or one
      // from a non-AST source.
      await store.upsertEntities({ entities: [{ type: "concept", name: entityName }], relationships: [] }, documentId);

      for (const accessLevel of ["public", "internal", "restricted", "confidential"] as const) {
        const resolved = await indexQuery.resolveEntity({ viewer: null, viewerGroups: [], tenantId, selector: { name: entityName }, accessLevel });
        expect(resolved).toHaveLength(1);
      }
    });
  });

  describe("traverse — multi-hop results and relFilter", () => {
    it("returns direct neighbors at depth 1, and transitive neighbors at depth 2, with the closest-hop rel", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);

      await store.upsertEntities(
        {
          entities: [
            { type: "service", name: "hub" },
            { type: "service", name: "n1" },
            { type: "concept", name: "n2" },
            { type: "concept", name: "n3" },
          ],
          relationships: [
            {
              fromEntity: { type: "service", name: "hub" },
              toEntity: { type: "service", name: "n1" },
              rel: "calls",
              factContext: FACT_CONTEXT,
            },
            {
              fromEntity: { type: "service", name: "hub" },
              toEntity: { type: "concept", name: "n2" },
              rel: "depends_on",
              factContext: FACT_CONTEXT,
            },
            {
              fromEntity: { type: "service", name: "n1" },
              toEntity: { type: "concept", name: "n3" },
              rel: "calls",
              factContext: FACT_CONTEXT,
            },
          ],
        },
        documentId,
      );

      const { rows: hubRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1 AND name = 'hub'",
        [tenantId],
      );
      const hubId = hubRows[0]!.id;

      const depth1 = await store.traverse(hubId, 1, undefined, "internal");
      expect(depth1.map((n) => n.name).sort()).toEqual(["n1", "n2"]);
      expect(depth1.every((n) => n.depth === 1)).toBe(true);

      const depth2 = await store.traverse(hubId, 2, undefined, "internal");
      expect(depth2.map((n) => n.name).sort()).toEqual(["n1", "n2", "n3"]);
      const n3 = depth2.find((n) => n.name === "n3")!;
      expect(n3.depth).toBe(2);
      expect(n3.rel).toBe("calls"); // the closest (last) hop reaching n3

      const filtered = await store.traverse(hubId, 2, ["calls"], "internal");
      // Only edges typed 'calls' are walkable - hub->n2 (depends_on) is
      // excluded, and so is anything only reachable through it.
      expect(filtered.map((n) => n.name).sort()).toEqual(["n1", "n3"]);
    });

    it("sensitivity hard filter (2026-09-05 fix): a caller's accessLevel excludes nodes only reachable through a more-restrictive link, at depth > 1, against REAL AGE", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);
      const confidentialContext: FactContextWrite = { ...FACT_CONTEXT, sensitivity: "confidential" };

      await store.upsertEntities(
        {
          entities: [
            { type: "service", name: "hub" },
            { type: "service", name: "public-leaf" },
            { type: "concept", name: "confidential-leaf" },
          ],
          relationships: [
            {
              fromEntity: { type: "service", name: "hub" },
              toEntity: { type: "service", name: "public-leaf" },
              rel: "calls",
              factContext: FACT_CONTEXT, // sensitivity: "internal"
            },
            {
              fromEntity: { type: "service", name: "hub" },
              toEntity: { type: "concept", name: "confidential-leaf" },
              rel: "calls",
              factContext: confidentialContext,
            },
          ],
        },
        documentId,
      );

      const { rows: hubRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1 AND name = 'hub'",
        [tenantId],
      );
      const hubId = hubRows[0]!.id;

      // 'public' accessLevel: neither link is visible ('internal' already
      // exceeds it) - proves the gate applies even to the least-restrictive
      // hop, not just the most-restrictive one.
      const asPublic = await store.traverse(hubId, 1, undefined, "public");
      expect(asPublic).toEqual([]);

      // 'internal' accessLevel: the internal-sensitivity link is visible,
      // the confidential one is not - this is the actual leak this fix
      // closes (previously BOTH would have been returned unfiltered).
      const asInternal = await store.traverse(hubId, 1, undefined, "internal");
      expect(asInternal.map((n) => n.name)).toEqual(["public-leaf"]);

      // 'confidential' accessLevel: both are visible.
      const asConfidential = await store.traverse(hubId, 1, undefined, "confidential");
      expect(asConfidential.map((n) => n.name).sort()).toEqual(["confidential-leaf", "public-leaf"]);
    });

    it("temporal hard filter: an expired relationship fact is excluded at depth > 1 (asOf/includeExpired), against REAL AGE", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);
      const expiredContext: FactContextWrite = {
        ...FACT_CONTEXT,
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveUntil: "2026-02-01T00:00:00Z",
      };

      await store.upsertEntities(
        {
          entities: [
            { type: "service", name: "hub" },
            { type: "service", name: "current-leaf" },
            { type: "concept", name: "expired-leaf" },
          ],
          relationships: [
            {
              fromEntity: { type: "service", name: "hub" },
              toEntity: { type: "service", name: "current-leaf" },
              rel: "calls",
              factContext: FACT_CONTEXT, // no effectiveFrom/effectiveUntil - unbounded
            },
            {
              fromEntity: { type: "service", name: "hub" },
              toEntity: { type: "concept", name: "expired-leaf" },
              rel: "calls",
              factContext: expiredContext,
            },
          ],
        },
        documentId,
      );

      const { rows: hubRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1 AND name = 'hub'",
        [tenantId],
      );
      const hubId = hubRows[0]!.id;

      // asOf well after expired-leaf's effectiveUntil, includeExpired: false
      // - the expired link's target is excluded, but the unbounded one
      // (this fix's PRE-EXISTING behavior for a fact with no window at all)
      // is still returned. Before this fix, BOTH would have been returned
      // unfiltered at depth > 1 regardless of asOf/includeExpired.
      const excludesExpired = await store.traverse(hubId, 1, undefined, "internal", "2026-06-01T00:00:00Z", false, true);
      expect(excludesExpired.map((n) => n.name)).toEqual(["current-leaf"]);

      // includeExpired: true surfaces it again - proves the exclusion above
      // is really driven by the temporal window, not some other filter.
      const includesExpired = await store.traverse(hubId, 1, undefined, "internal", "2026-06-01T00:00:00Z", true, true);
      expect(includesExpired.map((n) => n.name).sort()).toEqual(["current-leaf", "expired-leaf"]);

      // asOf omitted entirely - no temporal filtering at all (back-compat
      // for a caller that doesn't supply it).
      const noAsOf = await store.traverse(hubId, 1, undefined, "internal");
      expect(noAsOf.map((n) => n.name).sort()).toEqual(["current-leaf", "expired-leaf"]);
    });

    it("returns [] for an entity with no relationships", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);
      await store.upsertEntities({ entities: [{ type: "concept", name: "lonely" }], relationships: [] }, documentId);

      const { rows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1 AND name = 'lonely'",
        [tenantId],
      );
      await expect(store.traverse(rows[0]!.id, 3, undefined, "internal")).resolves.toEqual([]);
    });

    it("returns [] for an entity id that does not exist at all", async () => {
      await expect(store.traverse(randomUUID(), 2, undefined, "internal")).resolves.toEqual([]);
    });
  });

  describe("detectCommunities — Louvain over real entities/links, tenant-enumerated via list_entity_tenants()", () => {
    it("detects a community from real relational entities/links seeded via upsertEntities, scoped to one tenant", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId);

      // A single connected component (hub-and-spoke) - real Louvain over
      // real rows should assign every entity written for this tenant to
      // some community.
      await store.upsertEntities(
        {
          entities: [
            { type: "service", name: "community-hub" },
            { type: "service", name: "community-leaf-1" },
            { type: "service", name: "community-leaf-2" },
          ],
          relationships: [
            {
              fromEntity: { type: "service", name: "community-hub" },
              toEntity: { type: "service", name: "community-leaf-1" },
              rel: "calls",
              weight: 5,
              factContext: FACT_CONTEXT,
            },
            {
              fromEntity: { type: "service", name: "community-hub" },
              toEntity: { type: "service", name: "community-leaf-2" },
              rel: "calls",
              weight: 5,
              factContext: FACT_CONTEXT,
            },
          ],
        },
        documentId,
      );

      const { rows: entityRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1",
        [tenantId],
      );
      const seededEntityIds = entityRows.map((r) => r.id);

      const assignments = await store.detectCommunities();

      // Real SQL enumeration (list_entity_tenants()) + real Louvain wiring:
      // every entity this test seeded for this tenant must show up in at
      // least one returned community, proving both the tenant-enumeration
      // function and the SQL loading entities/links for detection actually
      // ran against this tenant's real rows.
      const assignedEntityIds = new Set(assignments.flatMap((a) => a.entityIds));
      for (const id of seededEntityIds) {
        expect(assignedEntityIds.has(id)).toBe(true);
      }

      // Stronger than "assigned to *some* community": this is a connected
      // hub-and-spoke graph, so the hub and BOTH its leaves must land in the
      // SAME community. If the `links` SQL text or the from_id/to_id/weight
      // row-mapping that builds `WeightedEdge[]` were ever broken (e.g. rows
      // silently mapped to `{}`, or the query returned no rows at all), the
      // edges Louvain sees would vanish and every node would degrade to its
      // own singleton community instead - still "assigned", but never
      // grouped together. Only a real, correctly-shaped edge list produces
      // one shared community here.
      const hubCommunity = assignments.find((a) => a.entityIds.includes(seededEntityIds[0]!));
      expect(hubCommunity).toBeDefined();
      for (const id of seededEntityIds) {
        expect(hubCommunity!.entityIds).toContain(id);
      }
    });

    it("keeps two tenants' entities in disjoint communities — proving list_entity_tenants() enumeration and per-tenant scoping, not just single-tenant Louvain correctness", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const docA = await insertDocument(tenantA);
      const docB = await insertDocument(tenantB);

      const graphInput = {
        entities: [
          { type: "service" as const, name: "detect-hub" },
          { type: "service" as const, name: "detect-leaf" },
        ],
        relationships: [
          {
            fromEntity: { type: "service" as const, name: "detect-hub" },
            toEntity: { type: "service" as const, name: "detect-leaf" },
            rel: "calls",
            factContext: FACT_CONTEXT,
          },
        ],
      };
      await store.upsertEntities(graphInput, docA);
      await store.upsertEntities(graphInput, docB);

      const { rows: entityAIdRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1 AND name = 'detect-hub'",
        [tenantA],
      );
      const { rows: entityBIdRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1 AND name = 'detect-hub'",
        [tenantB],
      );
      const entityAId = entityAIdRows[0]!.id;
      const entityBId = entityBIdRows[0]!.id;

      const assignments = await store.detectCommunities();

      // No single returned community mixes tenant A's and tenant B's
      // entities - if `list_entity_tenants()`/`detectCommunitiesForTenant`
      // ever leaked across tenants, some community would contain both ids.
      for (const community of assignments) {
        const hasA = community.entityIds.includes(entityAId);
        const hasB = community.entityIds.includes(entityBId);
        expect(hasA && hasB).toBe(false);
      }
    });
  });

  describe("cross-tenant graph isolation (mandatory) — kb_graph has no native RLS, this is the hand-written proof", () => {
    it("tenant A's traverse never reaches tenant B's nodes, even for identically-named entities in the same kb_graph", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const docA = await insertDocument(tenantA);
      const docB = await insertDocument(tenantB);

      // Structurally identical graphs for both tenants - if tenant scoping
      // were broken, A's traversal could plausibly surface B's "leaf" node.
      const graphInput = {
        entities: [
          { type: "service" as const, name: "hub" },
          { type: "concept" as const, name: "leaf" },
        ],
        relationships: [
          {
            fromEntity: { type: "service" as const, name: "hub" },
            toEntity: { type: "concept" as const, name: "leaf" },
            rel: "mentions",
            factContext: FACT_CONTEXT,
          },
        ],
      };
      await store.upsertEntities(graphInput, docA);
      await store.upsertEntities(graphInput, docB);

      const { rows: hubARows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1 AND name = 'hub'",
        [tenantA],
      );
      const { rows: leafBRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM entities WHERE tenant_id = $1 AND name = 'leaf'",
        [tenantB],
      );
      const hubAId = hubARows[0]!.id;
      const leafBId = leafBRows[0]!.id;

      const result = await store.traverse(hubAId, 3, undefined, "internal");

      expect(result).toHaveLength(1);
      expect(result[0]!.name).toBe("leaf");
      expect(result[0]!.entityId).not.toBe(leafBId);
      expect(result.map((n) => n.entityId)).not.toContain(leafBId);
    });

    it("kb_graph physically contains both tenants' nodes at once (proving the isolation above is a real query-level filter, not an accident of empty data)", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const docA = await insertDocument(tenantA);
      const docB = await insertDocument(tenantB);
      await store.upsertEntities({ entities: [{ type: "concept", name: "shared-name" }], relationships: [] }, docA);
      await store.upsertEntities({ entities: [{ type: "concept", name: "shared-name" }], relationships: [] }, docB);

      const { rows } = await setupClient.query<{ n: string }>(
        `SELECT * FROM ag_catalog.cypher('kb_graph', $$
           MATCH (n:Entity {name: 'shared-name'})
           RETURN count(n)
         $$) AS (n ag_catalog.agtype);`,
      );
      expect(Number(rows[0]!.n)).toBeGreaterThanOrEqual(2);
    });
  });
});
