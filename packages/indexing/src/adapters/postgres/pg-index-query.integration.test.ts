// indexing's SECOND (and, per plan-phase-4.md, LAST Phase-4-owned)
// integration suite — the one per-adapter suite for `PgIndexQuery`
// (docs/rules/rule-testing.md rule 7 — real dependency only, never a mock).
// Connects to the actual compose Postgres container and applies indexing/'s
// OWN real migration files verbatim, same convention as
// postgres-adapters.integration.test.ts (this module's Phase-2 suite).
//
// Proves, per plan-phase-4.md's "Testing requirements — indexing/
// IndexQuery" list:
//   1. Hard filters actually filter: sensitivity (narrow-only) and temporal
//      window, each independently. Supersession exclusion (RESOLVED
//      2026-08-06, spec-reconciliation.md final verification pass —
//      pg-index-query.ts's own header comment on `CONFLICT_LATERAL_JOIN`/
//      `SEARCH_CANDIDATES_SQL` has the full history): a superseded chunk is
//      excluded from both `searchCandidates` and `getDetail` by default, and
//      included when `includeSuperseded` is true — no longer a documented
//      no-op.
//   2. FORCE ROW LEVEL SECURITY blocks a cross-tenant read (tenancy's
//      Phase-1 template, reused) — via a disposable, non-owner role, same
//      reason every other module's suite does this (the compose/CI role is
//      a superuser and always bypasses RLS regardless of FORCE).
//   3. getDetail returns null for a filtered row INDISTINGUISHABLY from an
//      absent one — asserted as strict equality of the two results, not
//      merely "both are falsy".
//   4. Base-score monotonicity holds for a realistic query (closer fixture
//      embeddings score higher, in strictly descending order).
//
// Layer 4, this stage (plan-phase-5.md "Search-side arm unlocked — P3"):
// additively proves resolveEntity's 0/1/many cases (incl. cross-tenant
// non-resolution) and depth-1 neighbors' relational lookup + RLS, against
// real seeded `entities`/`links` rows. The depth>1-via-AGE case is ALREADY
// covered by adapters/age/age-graph-store.integration.test.ts — not
// duplicated here (this suite's job is the relational depth-1 path and the
// resolveEntity/relatedEntitiesFor logic that sits ABOVE the GraphStore
// delegation, per this stage's brief). `neighbors`/`relatedEntitiesFor` are
// exercised here with a poisoned `GraphStore` (throws if ever called) —
// proving depth-1 and the batched lookup never delegate to it, same
// discipline pg-index-query.test.ts's unit suite already applies.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { GraphStore } from "../../domain/ports.js";
import { RECURRING_WINDOW_FIXTURES } from "../../domain/recurring-window-fixtures.js";
import { pgVectorLiteral } from "./embedding-row.js";
import { PgDocumentCatalog } from "./pg-document-catalog.js";
import { PgHitSourceLookup } from "./pg-hit-source-lookup.js";
import { PgIndexQuery, SEARCH_CANDIDATES_ANN_SQL } from "./pg-index-query.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_documents.sql",
  "migrations/0002_create_chunks.sql",
  "migrations/0003_create_embeddings.sql",
  "migrations/0004_create_fact_context.sql",
  "migrations/0005_create_propositions.sql",
  "migrations/0006_create_fact_supersessions.sql",
  "migrations/0007_create_summaries.sql",
  "migrations/0008_create_entities.sql",
  "migrations/0009_create_links.sql",
  // Phase 6, this stage: communities joins the suite so listCommunities has
  // real data to enumerate (the only inventory-arm table not already
  // migrated here by an earlier phase).
  "migrations/0010_create_communities.sql",
  // "Wire conflictFlag through search/ and mcp-server/" stage: fact_conflicts
  // joins the suite so searchCandidates/getDetail have a real table to join
  // against. This file maintains its OWN migration list, separate from
  // pg-reconciliation-source.integration.test.ts's (which already includes
  // 0012) — confirmed by inspection before adding this line.
  "migrations/0012_create_fact_conflicts.sql",
  "migrations/0013_add_fact_conflicts_narrowed_fact_id.sql",
  // Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md, WP3):
  // fact_context.recurrence + its anchor-window CHECK — this suite's own
  // "hard filters" section gains the recurring-window JS/SQL parity cases.
  "migrations/0014_add_fact_context_recurrence.sql",
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4):
  // fact_context.components — this suite's own "components survives the
  // candidate read path" case exercises it.
  "migrations/0015_add_fact_context_components.sql",
  // docs/plans/plan-workstream-3.md Phase 3/5: chunks.fts / propositions.fts
  // generated columns — the hybrid lexical arm's "hybrid retrieval" section
  // below reads them.
  "migrations/0019_add_chunk_proposition_fts.sql",
  // plan-container-indexing-policy.md Phase 5: documents.llm_enrichment (the
  // policy stamp the query-time read path carries). 0023 only ALTERs documents
  // and builds indexes, so it needs none of 0021/0022.
  "migrations/0023_add_document_container_policy_stamp.sql",
  // spec-shared-memory.md R1: documents.visibility / owner_subject (the viewer predicate reads them).
  "migrations/0027_documents_visibility.sql",
  "migrations/0028_documents_expires_at.sql",
  // plan-memory-groups.md G2: documents.group_id and the widened visibility CHECKs (the group arm of the viewer predicate).
  "migrations/0029_create_memory_costing_settings.sql", "migrations/0030_memory_costing_capture_allowed.sql", // 0032 alters memory_costing_settings
  "migrations/0031_documents_group_visibility.sql", "migrations/0032_memory_costing_reflect.sql",
].map((p) => path.join(CURRENT_DIR, p));

// Depth > 1 delegates to GraphStore — never exercised by this suite (the AGE
// adapter has its own integration suite). Throws if ever invoked, proving
// this suite's depth-1/resolveEntity/relatedEntitiesFor calls never reach it.
function poisonedGraphStore(): GraphStore {
  return {
    upsertEntities: () => {
      throw new Error("upsertEntities should never be called by this suite");
    },
    detectCommunities: () => {
      throw new Error("detectCommunities should never be called by this suite");
    },
    traverse: () => {
      throw new Error("traverse (depth > 1) is covered by adapters/age's own integration suite, not this one");
    },
  };
}

const ROLE = "indexing_index_query_rls_test_role";
const ASOF = "2026-06-01T00:00:00Z";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

/** A fixed-width fixture vector — `vector(384)` requires an exact width match. */
function fixtureEmbedding(seed: number): number[] {
  return Array.from({ length: 384 }, (_, i) => (i + seed) / 1000);
}

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

describe("indexing/adapters/postgres — PgIndexQuery against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
  const indexQuery = new PgIndexQuery(pools, tenantResolver, poisonedGraphStore());

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");

    // indexing/ owns exactly these eleven tables (architecture rule 11) —
    // drop only its own tables for idempotency across repeated local runs.
    // `links` before `entities` (FK-free, but mirrors dependency order
    // anyway); both before the tables their migrations don't depend on.
    // `fact_conflicts` FK-references `fact_context`, so it drops first.
    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS communities CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS links CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entities CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS summaries CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");

    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    // Disposable, NOLOGIN role for the RLS-enforcement section below —
    // reached only via SET LOCAL ROLE from this superuser connection, same
    // convention as postgres-adapters.integration.test.ts.
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(
      `GRANT SELECT ON documents, chunks, embeddings, fact_context, propositions, fact_supersessions, summaries, entities, links, communities, fact_conflicts TO ${ROLE};`,
    );
  });

  afterAll(async () => {
    await pool.end();
    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS communities CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS links CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entities CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS summaries CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  async function insertDocument(tenantId: string, sourceID: string, owner?: string): Promise<string> {
    // `owner` makes the document private to that subject (spec-shared-memory.md R1); omitted = org.
    const { rows } = await setupClient.query<{ id: string }>(
      `INSERT INTO documents (tenant_id, source, source_id, content, visibility, owner_subject)
       VALUES ($1, 'fixture', $2, 'doc content', $3, $4) RETURNING id;`,
      [tenantId, sourceID, owner === undefined ? "org" : "private", owner ?? null],
    );
    return rows[0]!.id;
  }

  async function insertChunk(opts: {
    tenantId: string;
    documentId: string;
    content: string;
    embeddingSeed: number;
    sensitivity: string;
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
    assertedAt?: string;
    // Decision D1 (2026-08-09) — 'annual' turns effectiveFrom/effectiveUntil
    // above into the anchor window; undefined/null on every other test row
    // in this file (pre-D1 behavior, unaffected).
    recurrence?: string | null;
    // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4)
    // — defaults to `[]`, matching the column's own NOT NULL DEFAULT '{}'.
    components?: string[];
  }): Promise<string> {
    const chunkId = randomUUID();
    await setupClient.query(
      `INSERT INTO chunks (id, tenant_id, document_id, content, chunk_index, metadata)
       VALUES ($1, $2, $3, $4, 0, '{"summary":"a summary"}'::jsonb);`,
      [chunkId, opts.tenantId, opts.documentId, opts.content],
    );
    await setupClient.query(
      `INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model)
       VALUES ($1, 'chunk', $2, $3, 'test-model');`,
      [opts.tenantId, chunkId, pgVectorLiteral(fixtureEmbedding(opts.embeddingSeed))],
    );
    await setupClient.query(
      `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at, effective_from, effective_until, recurrence, components)
       VALUES ($1, 'chunk', $2, $3, $4, $5, $6, $7, $8);`,
      [
        opts.tenantId,
        chunkId,
        opts.sensitivity,
        opts.assertedAt ?? "2026-01-01T00:00:00Z",
        opts.effectiveFrom ?? null,
        opts.effectiveUntil ?? null,
        opts.recurrence ?? null,
        opts.components ?? [],
      ],
    );
    return chunkId;
  }

  async function insertProposition(opts: {
    tenantId: string;
    chunkId: string;
    documentId: string;
    content: string;
    embeddingSeed: number;
    sensitivity: string;
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
    assertedAt?: string;
  }): Promise<string> {
    const propositionId = randomUUID();
    await setupClient.query(
      `INSERT INTO propositions (id, tenant_id, chunk_id, document_id, content)
       VALUES ($1, $2, $3, $4, $5);`,
      [propositionId, opts.tenantId, opts.chunkId, opts.documentId, opts.content],
    );
    await setupClient.query(
      `INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model)
       VALUES ($1, 'proposition', $2, $3, 'test-model');`,
      [opts.tenantId, propositionId, pgVectorLiteral(fixtureEmbedding(opts.embeddingSeed))],
    );
    await setupClient.query(
      `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at, effective_from, effective_until)
       VALUES ($1, 'proposition', $2, $3, $4, $5, $6);`,
      [
        opts.tenantId,
        propositionId,
        opts.sensitivity,
        opts.assertedAt ?? "2026-01-01T00:00:00Z",
        opts.effectiveFrom ?? null,
        opts.effectiveUntil ?? null,
      ],
    );
    return propositionId;
  }

  async function insertSummary(opts: {
    tenantId: string;
    content: string;
    embeddingSeed: number;
    sensitivity?: string;
    level?: number;
    // plan-workstream-4.md Phase 2 — member chunk ids (defaults to none).
    chunkIds?: string[];
  }): Promise<string> {
    const { rows } = await setupClient.query<{ id: string }>(
      `INSERT INTO summaries (tenant_id, level, content, chunk_ids, metadata)
       VALUES ($1, $2, $3, $5::uuid[], $4::jsonb) RETURNING id;`,
      [
        opts.tenantId,
        opts.level ?? 0,
        opts.content,
        JSON.stringify(opts.sensitivity === undefined ? {} : { sensitivity: opts.sensitivity }),
        opts.chunkIds ?? [],
      ],
    );
    const summaryId = rows[0]!.id;
    await setupClient.query(
      `INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model)
       VALUES ($1, 'summary', $2, $3, 'test-model');`,
      [opts.tenantId, summaryId, pgVectorLiteral(fixtureEmbedding(opts.embeddingSeed))],
    );
    return summaryId;
  }

  // Layer 4 fixture helpers (plan-phase-5.md "entities / links tables").
  async function insertEntity(opts: { tenantId: string; type: string; name: string }): Promise<string> {
    const { rows } = await setupClient.query<{ id: string }>(
      `INSERT INTO entities (tenant_id, type, name) VALUES ($1, $2, $3) RETURNING id;`,
      [opts.tenantId, opts.type, opts.name],
    );
    return rows[0]!.id;
  }

  // Mirrors adapters/age/age-graph-store.ts's own UPSERT_LINK_SQL +
  // UPSERT_LINK_FACT_CONTEXT_SQL pair — a real Layer-4 link ALWAYS gets
  // exactly one fact_context row alongside it (a link IS a claim).
  // `fromType`/`toType` default to 'entity' (Layer 4's only current
  // producer, `extractEntities`, always writes entity-entity — 0009's own
  // header comment) but are overridable so relatedEntitiesFor's tests below
  // can seed a chunk/proposition-to-entity link, the shape 0009's header
  // comment names as a plausible future producer.
  async function insertLink(opts: {
    tenantId: string;
    fromType?: string;
    fromId: string;
    toType?: string;
    toId: string;
    rel: string;
    weight?: number;
    sensitivity?: string;
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
  }): Promise<string> {
    const { rows } = await setupClient.query<{ id: string }>(
      `INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel, weight)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id;`,
      [
        opts.tenantId,
        opts.fromType ?? "entity",
        opts.fromId,
        opts.toType ?? "entity",
        opts.toId,
        opts.rel,
        opts.weight ?? 1,
      ],
    );
    const linkId = rows[0]!.id;
    await setupClient.query(
      `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at, effective_from, effective_until)
       VALUES ($1, 'link', $2, $3, $4, $5, $6);`,
      [
        opts.tenantId,
        linkId,
        opts.sensitivity ?? "public",
        "2026-01-01T00:00:00Z",
        opts.effectiveFrom ?? null,
        opts.effectiveUntil ?? null,
      ],
    );
    return linkId;
  }

  // Phase 6, this stage: mirrors insertSummary's `metadata.sensitivity`
  // convention exactly (0010_create_communities.sql's own header comment:
  // "metadata MUST still record the max member sensitivity... the same rule
  // summaries.metadata and BuildRaptorTree already follow").
  async function insertCommunity(opts: {
    tenantId: string;
    title?: string | null;
    content: string;
    entityIds?: string[];
    sensitivity?: string;
    level?: number;
  }): Promise<string> {
    const { rows } = await setupClient.query<{ id: string }>(
      `INSERT INTO communities (tenant_id, level, community_id, title, content, entity_ids, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING id;`,
      [
        opts.tenantId,
        opts.level ?? 0,
        `community-${randomUUID()}`,
        opts.title ?? null,
        opts.content,
        opts.entityIds ?? [],
        JSON.stringify(opts.sensitivity === undefined ? {} : { sensitivity: opts.sensitivity }),
      ],
    );
    return rows[0]!.id;
  }

  // "Wire conflictFlag through search/ and mcp-server/" stage: seeds an
  // active, unresolved `fact_conflicts` row between two already-created
  // fact_context ids (identified by their SUBJECT ref, since insertChunk/
  // insertProposition return the chunk/proposition id, not the fact_context
  // row's own id — this helper resolves it the same way the real
  // ReconciliationSource adapter's callers would, via subject_type/subject_id).
  async function insertFactConflict(opts: {
    tenantId: string;
    factASubjectType: "chunk" | "proposition";
    factASubjectId: string;
    factBSubjectType: "chunk" | "proposition";
    factBSubjectId: string;
  }): Promise<void> {
    const { rows: aRows } = await setupClient.query<{ id: string }>(
      `SELECT id FROM fact_context WHERE tenant_id = $1 AND subject_type = $2 AND subject_id = $3;`,
      [opts.tenantId, opts.factASubjectType, opts.factASubjectId],
    );
    const { rows: bRows } = await setupClient.query<{ id: string }>(
      `SELECT id FROM fact_context WHERE tenant_id = $1 AND subject_type = $2 AND subject_id = $3;`,
      [opts.tenantId, opts.factBSubjectType, opts.factBSubjectId],
    );
    const factAId = aRows[0]!.id;
    const factBId = bRows[0]!.id;
    // fact_conflicts' own CHECK (fact_a_id < fact_b_id) — canonical
    // ordering, same convention pg-reconciliation-source.ts's adapter itself
    // uses via LEAST/GREATEST.
    const [lo, hi] = factAId < factBId ? [factAId, factBId] : [factBId, factAId];
    await setupClient.query(
      `INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning)
       VALUES ($1, $2, $3, 'unresolved', 'active', 'fixture: two facts disagree');`,
      [opts.tenantId, lo, hi],
    );
  }

  describe("Inventory arm — listDocuments (plan-phase-6.md)", () => {
    const tenantId = randomUUID();
    let oldDocumentId: string;
    let newDocumentId: string;

    beforeAll(async () => {
      oldDocumentId = await insertDocument(tenantId, `doc-old-${randomUUID()}`);
      await setupClient.query(`UPDATE documents SET updated_at = '2020-01-01T00:00:00Z' WHERE id = $1;`, [
        oldDocumentId,
      ]);
      newDocumentId = await insertDocument(tenantId, `doc-new-${randomUUID()}`);
      await setupClient.query(`UPDATE documents SET updated_at = '2026-06-01T00:00:00Z' WHERE id = $1;`, [
        newDocumentId,
      ]);
    });

    it("returns DocumentSummary shapes for the tenant's documents", async () => {
      const page = await indexQuery.listDocuments({ viewer: null, viewerGroups: [], tenantId, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      const found = page.items.find((d) => d.id === newDocumentId);
      expect(found).toMatchObject({ id: newDocumentId, source: "fixture" });
      // toIso must convert node-pg's real `Date` object (this file's own
      // header comment: "node-pg returns timestamptz columns as Date by
      // default") into an ISO 8601 STRING — a raw Date object fails this
      // string-shaped match, unlike the real converted value.
      expect(found?.updatedAt).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/));
    });

    it("updatedSince filters out a document updated before the given timestamp", async () => {
      const page = await indexQuery.listDocuments({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        updatedSince: "2025-01-01T00:00:00Z",
        limit: 50,
      });
      const ids = page.items.map((d) => d.id);
      expect(ids).toContain(newDocumentId);
      expect(ids).not.toContain(oldDocumentId);
    });

    it("pages via nextCursor — a limit of 1 returns exactly one item plus a cursor that yields the rest", async () => {
      const firstPage = await indexQuery.listDocuments({ viewer: null, viewerGroups: [], tenantId, accessLevel: "confidential", asOf: ASOF, limit: 1 });
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();

      const secondPage = await indexQuery.listDocuments({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        limit: 50,
        cursor: firstPage.nextCursor,
      });
      const combinedIds = new Set([...firstPage.items.map((d) => d.id), ...secondPage.items.map((d) => d.id)]);
      expect(combinedIds.has(oldDocumentId)).toBe(true);
      expect(combinedIds.has(newDocumentId)).toBe(true);
      // No overlap between the two pages.
      expect(secondPage.items.map((d) => d.id)).not.toContain(firstPage.items[0]!.id);
    });

    it("a full-limit page (no more rows) carries no nextCursor", async () => {
      const page = await indexQuery.listDocuments({ viewer: null, viewerGroups: [], tenantId, accessLevel: "confidential", asOf: ASOF, limit: 1000 });
      expect(page.nextCursor).toBeUndefined();
    });
  });

  describe("Inventory arm — listEntities (plan-phase-6.md)", () => {
    const tenantId = randomUUID();
    let entityId: string;
    let newerEntityId: string;

    beforeAll(async () => {
      entityId = await insertEntity({ tenantId, type: "person", name: "Inventory Alice" });
      await setupClient.query(`UPDATE entities SET created_at = '2020-01-01T00:00:00Z' WHERE id = $1;`, [entityId]);
      newerEntityId = await insertEntity({ tenantId, type: "person", name: "Inventory Bob" });
      await setupClient.query(`UPDATE entities SET created_at = '2026-06-01T00:00:00Z' WHERE id = $1;`, [
        newerEntityId,
      ]);
    });

    it("returns EntitySummary shapes for the tenant's entities", async () => {
      const page = await indexQuery.listEntities({ viewer: null, viewerGroups: [], tenantId, accessLevel: "public", asOf: ASOF, limit: 50 });
      expect(page.items).toContainEqual({ id: entityId, name: "Inventory Alice", type: "person" });
    });

    it("updatedSince filters out an entity created before the given timestamp", async () => {
      const page = await indexQuery.listEntities({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "public",
        asOf: ASOF,
        updatedSince: "2025-01-01T00:00:00Z",
        limit: 50,
      });
      const ids = page.items.map((e) => e.id);
      expect(ids).toContain(newerEntityId);
      expect(ids).not.toContain(entityId);
    });

    it("pages via nextCursor — a limit of 1 returns exactly one item plus a cursor that yields the rest", async () => {
      const firstPage = await indexQuery.listEntities({ viewer: null, viewerGroups: [], tenantId, accessLevel: "public", asOf: ASOF, limit: 1 });
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();

      const secondPage = await indexQuery.listEntities({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "public",
        asOf: ASOF,
        limit: 50,
        cursor: firstPage.nextCursor,
      });
      const combinedIds = new Set([...firstPage.items.map((e) => e.id), ...secondPage.items.map((e) => e.id)]);
      expect(combinedIds.has(entityId)).toBe(true);
      expect(combinedIds.has(newerEntityId)).toBe(true);
      expect(secondPage.items.map((e) => e.id)).not.toContain(firstPage.items[0]!.id);
    });
  });

  describe("Inventory arm — listSummaries (plan-phase-6.md)", () => {
    const tenantId = randomUUID();
    let publicSummaryId: string;
    let confidentialSummaryId: string;

    beforeAll(async () => {
      publicSummaryId = await insertSummary({
        tenantId,
        content: "an inventory-visible summary",
        embeddingSeed: 900,
        sensitivity: "public",
        level: 1,
      });
      confidentialSummaryId = await insertSummary({
        tenantId,
        content: "an inventory-hidden summary",
        embeddingSeed: 901,
        sensitivity: "confidential",
        level: 1,
      });
      await setupClient.query(`UPDATE summaries SET created_at = '2020-01-01T00:00:00Z' WHERE id = $1;`, [
        publicSummaryId,
      ]);
      await setupClient.query(`UPDATE summaries SET created_at = '2026-06-01T00:00:00Z' WHERE id = $1;`, [
        confidentialSummaryId,
      ]);
    });

    it("applies the narrow-only sensitivity hard filter, read from metadata", async () => {
      const page = await indexQuery.listSummaries({ viewer: null, viewerGroups: [], tenantId, accessLevel: "internal", asOf: ASOF, limit: 50 });
      const ids = page.items.map((s) => s.id);
      expect(ids).toContain(publicSummaryId);
      expect(ids).not.toContain(confidentialSummaryId);
    });

    it("returns SummaryArtifactSummary shapes with chunkIDs", async () => {
      const page = await indexQuery.listSummaries({ viewer: null, viewerGroups: [], tenantId, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      const found = page.items.find((s) => s.id === publicSummaryId)!;
      expect(found).toMatchObject({ id: publicSummaryId, level: 1, content: "an inventory-visible summary" });
      expect(found.chunkIDs).toEqual([]);
    });

    it("updatedSince filters out a summary created before the given timestamp", async () => {
      const page = await indexQuery.listSummaries({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        updatedSince: "2025-01-01T00:00:00Z",
        limit: 50,
      });
      const ids = page.items.map((s) => s.id);
      expect(ids).toContain(confidentialSummaryId);
      expect(ids).not.toContain(publicSummaryId);
    });

    it("pages via nextCursor — a limit of 1 returns exactly one item plus a cursor that yields the rest", async () => {
      const firstPage = await indexQuery.listSummaries({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        limit: 1,
      });
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();

      const secondPage = await indexQuery.listSummaries({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        limit: 50,
        cursor: firstPage.nextCursor,
      });
      const combinedIds = new Set([...firstPage.items.map((s) => s.id), ...secondPage.items.map((s) => s.id)]);
      expect(combinedIds.has(publicSummaryId)).toBe(true);
      expect(combinedIds.has(confidentialSummaryId)).toBe(true);
      expect(secondPage.items.map((s) => s.id)).not.toContain(firstPage.items[0]!.id);
    });
  });

  describe("Inventory arm — listCommunities (plan-phase-6.md)", () => {
    const tenantId = randomUUID();
    let publicCommunityId: string;
    let confidentialCommunityId: string;

    beforeAll(async () => {
      publicCommunityId = await insertCommunity({
        tenantId,
        title: "Billing domain",
        content: "an inventory-visible community",
        sensitivity: "public",
      });
      confidentialCommunityId = await insertCommunity({
        tenantId,
        title: "Secret domain",
        content: "an inventory-hidden community",
        sensitivity: "confidential",
      });
      await setupClient.query(`UPDATE communities SET created_at = '2020-01-01T00:00:00Z' WHERE id = $1;`, [
        publicCommunityId,
      ]);
      await setupClient.query(`UPDATE communities SET created_at = '2026-06-01T00:00:00Z' WHERE id = $1;`, [
        confidentialCommunityId,
      ]);
    });

    it("applies the narrow-only sensitivity hard filter, read from metadata", async () => {
      const page = await indexQuery.listCommunities({ viewer: null, viewerGroups: [], tenantId, accessLevel: "internal", asOf: ASOF, limit: 50 });
      const ids = page.items.map((c) => c.id);
      expect(ids).toContain(publicCommunityId);
      expect(ids).not.toContain(confidentialCommunityId);
    });

    it("returns CommunitySummary shapes with title/entityIDs", async () => {
      const page = await indexQuery.listCommunities({ viewer: null, viewerGroups: [], tenantId, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      const found = page.items.find((c) => c.id === publicCommunityId)!;
      expect(found).toMatchObject({ id: publicCommunityId, title: "Billing domain" });
      expect(found.entityIDs).toEqual([]);
    });

    it("updatedSince filters out a community created before the given timestamp", async () => {
      const page = await indexQuery.listCommunities({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        updatedSince: "2025-01-01T00:00:00Z",
        limit: 50,
      });
      const ids = page.items.map((c) => c.id);
      expect(ids).toContain(confidentialCommunityId);
      expect(ids).not.toContain(publicCommunityId);
    });

    it("pages via nextCursor — a limit of 1 returns exactly one item plus a cursor that yields the rest", async () => {
      const firstPage = await indexQuery.listCommunities({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        limit: 1,
      });
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();

      const secondPage = await indexQuery.listCommunities({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        limit: 50,
        cursor: firstPage.nextCursor,
      });
      const combinedIds = new Set([...firstPage.items.map((c) => c.id), ...secondPage.items.map((c) => c.id)]);
      expect(combinedIds.has(publicCommunityId)).toBe(true);
      expect(combinedIds.has(confidentialCommunityId)).toBe(true);
      expect(secondPage.items.map((c) => c.id)).not.toContain(firstPage.items[0]!.id);
    });
  });

  describe("Inventory arm — listLinks (plan-phase-6.md)", () => {
    const tenantId = randomUUID();
    let fromEntityId: string;
    let toEntityId: string;
    let publicLinkId: string;
    let confidentialLinkId: string;
    let expiredLinkId: string;

    beforeAll(async () => {
      fromEntityId = await insertEntity({ tenantId, type: "person", name: "Inventory Link Source" });
      toEntityId = await insertEntity({ tenantId, type: "service", name: "Inventory Link Target" });
      const confidentialTarget = await insertEntity({ tenantId, type: "service", name: "Inventory Secret Target" });
      const expiredTarget = await insertEntity({ tenantId, type: "service", name: "Inventory Expired Target" });

      publicLinkId = await insertLink({ tenantId, fromId: fromEntityId, toId: toEntityId, rel: "inventory-rel" });
      confidentialLinkId = await insertLink({
        tenantId,
        fromId: fromEntityId,
        toId: confidentialTarget,
        rel: "inventory-secret-rel",
        sensitivity: "confidential",
      });
      expiredLinkId = await insertLink({
        tenantId,
        fromId: fromEntityId,
        toId: expiredTarget,
        rel: "inventory-expired-rel",
        effectiveUntil: "2020-01-01T00:00:00Z",
      });
      await setupClient.query(`UPDATE links SET created_at = '2020-01-01T00:00:00Z' WHERE id = $1;`, [
        confidentialLinkId,
      ]);
      await setupClient.query(`UPDATE links SET created_at = '2026-06-01T00:00:00Z' WHERE id = $1;`, [
        publicLinkId,
      ]);
    });

    it("returns LinkSummary shapes with fromRef/toRef/rel/weight/factContext", async () => {
      const page = await indexQuery.listLinks({ viewer: null, viewerGroups: [], tenantId, accessLevel: "public", asOf: ASOF, limit: 50 });
      const found = page.items.find((l) => l.id === publicLinkId)!;
      expect(found).toMatchObject({
        id: publicLinkId,
        fromRef: { type: "entity", id: fromEntityId },
        toRef: { type: "entity", id: toEntityId },
        rel: "inventory-rel",
        weight: 1,
      });
      expect(found.factContext).not.toBeNull();
      expect(found.factContext?.sensitivity).toBe("public");
    });

    it("applies the narrow-only sensitivity hard filter to the link's own factContext", async () => {
      const page = await indexQuery.listLinks({ viewer: null, viewerGroups: [], tenantId, accessLevel: "public", asOf: ASOF, limit: 50 });
      const ids = page.items.map((l) => l.id);
      expect(ids).toContain(publicLinkId);
      expect(ids).not.toContain(confidentialLinkId);
    });

    it("applies the temporal-window hard filter vs. asOf (ListReq has no includeExpired — always excluded)", async () => {
      const page = await indexQuery.listLinks({ viewer: null, viewerGroups: [], tenantId, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      const ids = page.items.map((l) => l.id);
      expect(ids).toContain(publicLinkId);
      expect(ids).not.toContain(expiredLinkId);
    });

    it("updatedSince filters out a link created before the given timestamp", async () => {
      const page = await indexQuery.listLinks({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        updatedSince: "2025-01-01T00:00:00Z",
        limit: 50,
      });
      const ids = page.items.map((l) => l.id);
      expect(ids).toContain(publicLinkId);
      expect(ids).not.toContain(confidentialLinkId);
    });

    it("pages via nextCursor — a limit of 1 returns exactly one item plus a cursor that yields the rest", async () => {
      // Scoped to accessLevel "confidential" so both publicLinkId and
      // confidentialLinkId pass the sensitivity hard filter (expiredLinkId
      // is excluded regardless — the temporal-window filter always applies)
      // — exactly 2 eligible rows for this tenant.
      const firstPage = await indexQuery.listLinks({ viewer: null, viewerGroups: [], tenantId, accessLevel: "confidential", asOf: ASOF, limit: 1 });
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();

      const secondPage = await indexQuery.listLinks({
        viewer: null, viewerGroups: [],
        tenantId,
        accessLevel: "confidential",
        asOf: ASOF,
        limit: 50,
        cursor: firstPage.nextCursor,
      });
      const combinedIds = new Set([...firstPage.items.map((l) => l.id), ...secondPage.items.map((l) => l.id)]);
      expect(combinedIds.has(publicLinkId)).toBe(true);
      expect(combinedIds.has(confidentialLinkId)).toBe(true);
      expect(secondPage.items.map((l) => l.id)).not.toContain(firstPage.items[0]!.id);
    });
  });

  describe("Inventory arm — cross-tenant isolation (plan-phase-6.md: 'a wiki reader couldn't see it either')", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    it("listDocuments never returns another tenant's document", async () => {
      await insertDocument(tenantA, `doc-a-${randomUUID()}`);
      const otherDocId = await insertDocument(tenantB, `doc-b-${randomUUID()}`);

      const page = await indexQuery.listDocuments({ viewer: null, viewerGroups: [], tenantId: tenantA, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      expect(page.items.map((d) => d.id)).not.toContain(otherDocId);
    });

    it("listEntities never returns another tenant's entity", async () => {
      await insertEntity({ tenantId: tenantA, type: "person", name: "Tenant A Only" });
      const otherEntityId = await insertEntity({ tenantId: tenantB, type: "person", name: "Tenant B Only" });

      const page = await indexQuery.listEntities({ viewer: null, viewerGroups: [], tenantId: tenantA, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      expect(page.items.map((e) => e.id)).not.toContain(otherEntityId);
    });

    it("listSummaries never returns another tenant's summary", async () => {
      await insertSummary({ tenantId: tenantA, content: "tenant a summary", embeddingSeed: 910, sensitivity: "public" });
      const otherSummaryId = await insertSummary({
        tenantId: tenantB,
        content: "tenant b summary",
        embeddingSeed: 911,
        sensitivity: "public",
      });

      const page = await indexQuery.listSummaries({ viewer: null, viewerGroups: [], tenantId: tenantA, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      expect(page.items.map((s) => s.id)).not.toContain(otherSummaryId);
    });

    it("listCommunities never returns another tenant's community", async () => {
      await insertCommunity({ tenantId: tenantA, content: "tenant a community", sensitivity: "public" });
      const otherCommunityId = await insertCommunity({ tenantId: tenantB, content: "tenant b community", sensitivity: "public" });

      const page = await indexQuery.listCommunities({ viewer: null, viewerGroups: [], tenantId: tenantA, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      expect(page.items.map((c) => c.id)).not.toContain(otherCommunityId);
    });

    it("listLinks never returns another tenant's link", async () => {
      const aFrom = await insertEntity({ tenantId: tenantA, type: "person", name: "A From" });
      const aTo = await insertEntity({ tenantId: tenantA, type: "person", name: "A To" });
      await insertLink({ tenantId: tenantA, fromId: aFrom, toId: aTo, rel: "tenant-a-inventory-rel" });

      const bFrom = await insertEntity({ tenantId: tenantB, type: "person", name: "B From" });
      const bTo = await insertEntity({ tenantId: tenantB, type: "person", name: "B To" });
      const otherLinkId = await insertLink({ tenantId: tenantB, fromId: bFrom, toId: bTo, rel: "tenant-b-inventory-rel" });

      const page = await indexQuery.listLinks({ viewer: null, viewerGroups: [], tenantId: tenantA, accessLevel: "confidential", asOf: ASOF, limit: 50 });
      expect(page.items.map((l) => l.id)).not.toContain(otherLinkId);
    });
  });

  describe("hard filters — sensitivity and temporal window", () => {
    const tenantId = randomUUID();
    let documentId: string;
    let publicChunkId: string;
    let confidentialChunkId: string;
    let expiredChunkId: string;
    let futureChunkId: string;
    let currentWindowChunkId: string;

    beforeAll(async () => {
      documentId = await insertDocument(tenantId, `doc-${randomUUID()}`);
      publicChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "public chunk",
        embeddingSeed: 1,
        sensitivity: "public",
      });
      confidentialChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "confidential chunk",
        embeddingSeed: 2,
        sensitivity: "confidential",
      });
      expiredChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "expired chunk",
        embeddingSeed: 3,
        sensitivity: "public",
        effectiveUntil: "2020-01-01T00:00:00Z",
      });
      futureChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "future chunk",
        embeddingSeed: 4,
        sensitivity: "public",
        effectiveFrom: "2999-01-01T00:00:00Z",
      });
      currentWindowChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "current window chunk",
        embeddingSeed: 5,
        sensitivity: "public",
        effectiveFrom: "2020-01-01T00:00:00Z",
        effectiveUntil: "2999-01-01T00:00:00Z",
      });
    });

    it("excludes a confidential chunk when the caller's accessLevel is internal, and includes a public one", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(1),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "internal",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      const ids = hits.map((h) => h.ref.id);
      expect(ids).toContain(publicChunkId);
      expect(ids).not.toContain(confidentialChunkId);
    });

    it("the internal source allowlist narrows before the limit: a matching source keeps its rows, another source or [] returns none, absent is unrestricted", async () => {
      const search = (sources?: readonly string[]) =>
        indexQuery.searchCandidates({
          viewer: null, viewerGroups: [], tenantId, vector: fixtureEmbedding(1), queryText: "", sourceTypes: ["chunk"], accessLevel: "internal",
          asOf: ASOF, includeSuperseded: false, includeExpired: false, limit: 50, ...(sources !== undefined ? { sources } : {}),
        });
      expect((await search(["fixture"])).map((h) => h.ref.id)).toContain(publicChunkId);
      expect(await search(["agent-notes"])).toEqual([]);
      expect(await search([])).toEqual([]);
      expect((await search()).map((h) => h.ref.id)).toContain(publicChunkId);
    });

    it("searchCandidates includes the chunk's Layer 1 summary prefix, read from metadata", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(1),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      const hit = hits.find((h) => h.ref.id === publicChunkId)!;
      expect(hit.summary).toBe("a summary");
    });

    it("excludes a chunk outside its effective window unless includeExpired covers it", async () => {
      const excluded = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(3),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      const excludedIds = excluded.map((h) => h.ref.id);
      expect(excludedIds).not.toContain(expiredChunkId);
      expect(excludedIds).not.toContain(futureChunkId);
      expect(excludedIds).toContain(currentWindowChunkId);

      const included = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(3),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: true,
        limit: 50,
      });
      expect(included.map((h) => h.ref.id)).toContain(expiredChunkId);
    });

    // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
    // Assumption A8.1) — the internal-only, past-only widening: admits a
    // PAST-expired chunk but never a not-yet-effective (future) one, the
    // asymmetry `include_expired`'s full bypass deliberately does NOT have
    // (ground truth: `include_expired` bypasses both bounds).
    it("includePastExpired admits a past-expired chunk but never a not-yet-effective (future) one", async () => {
      const withPastExpired = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(3),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        includePastExpired: true,
        limit: 50,
      });
      const ids = withPastExpired.map((h) => h.ref.id);
      expect(ids).toContain(expiredChunkId); // past-expired -> admitted
      expect(ids).not.toContain(futureChunkId); // not-yet-effective -> still excluded
      expect(ids).toContain(currentWindowChunkId); // in-window -> unaffected
    });

    it("includePastExpired defaults to false when omitted from the request (backward compatible with every pre-D3 caller)", async () => {
      const withoutField = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(3),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      expect(withoutField.map((h) => h.ref.id)).not.toContain(expiredChunkId);
    });

    it("excludes a superseded chunk from searchCandidates by default, includes it when includeSuperseded is true (spec-reconciliation.md AC3/AC10 — pg-index-query.ts's resolved 2026-08-06 JUDGMENT CALL)", async () => {
      const supersededChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "superseded chunk",
        embeddingSeed: 6,
        sensitivity: "public",
      });
      const supersedingChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "superseding chunk",
        embeddingSeed: 7,
        sensitivity: "public",
      });

      const { rows: factIdRows } = await setupClient.query<{ subject_id: string; id: string }>(
        "SELECT subject_id, id FROM fact_context WHERE subject_id = ANY($1::uuid[]);",
        [[supersededChunkId, supersedingChunkId]],
      );
      const supersededFactId = factIdRows.find((r) => r.subject_id === supersededChunkId)!.id;
      const supersedingFactId = factIdRows.find((r) => r.subject_id === supersedingChunkId)!.id;

      await setupClient.query(
        `INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by)
         VALUES ($1, $2, $3, 'in_text');`,
        [tenantId, supersedingFactId, supersededFactId],
      );

      const excluded = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(6),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: true,
        limit: 50,
      });
      expect(excluded.map((h) => h.ref.id)).not.toContain(supersededChunkId);
      // The superseding fact itself is never excluded — only the SUPERSEDED
      // side is filtered.
      expect(excluded.map((h) => h.ref.id)).toContain(supersedingChunkId);

      const included = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(6),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: true,
        includeExpired: true,
        limit: 50,
      });
      expect(included.map((h) => h.ref.id)).toContain(supersededChunkId);
    });

    it("getDetail returns null for a superseded chunk by default, indistinguishable from an absent ref, and returns it when includeSuperseded is true", async () => {
      const supersededChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "another superseded chunk",
        embeddingSeed: 8,
        sensitivity: "public",
      });
      const supersedingChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "another superseding chunk",
        embeddingSeed: 9,
        sensitivity: "public",
      });

      const { rows: factIdRows } = await setupClient.query<{ subject_id: string; id: string }>(
        "SELECT subject_id, id FROM fact_context WHERE subject_id = ANY($1::uuid[]);",
        [[supersededChunkId, supersedingChunkId]],
      );
      const supersededFactId = factIdRows.find((r) => r.subject_id === supersededChunkId)!.id;
      const supersedingFactId = factIdRows.find((r) => r.subject_id === supersedingChunkId)!.id;

      await setupClient.query(
        `INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by)
         VALUES ($1, $2, $3, 'in_text');`,
        [tenantId, supersedingFactId, supersededFactId],
      );

      const filtered = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: supersededChunkId },
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      const absent = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: randomUUID() },
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(filtered).toStrictEqual(absent);
      expect(filtered).toBeNull();

      const revealed = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: supersededChunkId },
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: true,
        includeExpired: false,
      });
      expect(revealed?.ref).toEqual({ type: "chunk", id: supersededChunkId });
    });

    it("getDetail returns null for a filtered (over-sensitive) chunk, indistinguishable from an absent ref", async () => {
      const filtered = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: confidentialChunkId },
        accessLevel: "internal",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      const absent = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: randomUUID() },
        accessLevel: "internal",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });

      expect(filtered).toBeNull();
      expect(absent).toBeNull();
      // Strict equality, not merely "both falsy in some different way".
      expect(filtered).toBe(absent);
    });

    it("getDetail returns the chunk detail when hard filters pass", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: publicChunkId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(detail).toMatchObject({
        ref: { type: "chunk", id: publicChunkId },
        documentRef: { type: "document", id: documentId },
        content: "public chunk",
        summary: "a summary",
      });
    });

    it("getDetail gates a document ref on the MAX sensitivity of its chunks (fail closed), with a denial identical to an absent ref", async () => {
      const docId = await insertDocument(tenantId, `doc-${randomUUID()}`);
      await insertChunk({ tenantId, documentId: docId, content: "pub", embeddingSeed: 1, sensitivity: "public" });
      await insertChunk({ tenantId, documentId: docId, content: "conf", embeddingSeed: 2, sensitivity: "confidential" });
      const emptyDocId = await insertDocument(tenantId, `doc-${randomUUID()}`);
      const get = (id: string, accessLevel: "public" | "internal" | "restricted" | "confidential") =>
        indexQuery.getDetail({
          viewer: null, viewerGroups: [],
          tenantId,
          ref: { type: "document", id },
          accessLevel,
          asOf: ASOF,
          includeSuperseded: false,
          includeExpired: false,
        });
      const absent = await get(randomUUID(), "public");

      expect(await get(docId, "restricted")).toStrictEqual(absent);
      expect(absent).toBeNull();
      expect(await get(docId, "confidential")).toMatchObject({ ref: { type: "document", id: docId } });
      // No chunks => no evidence of sensitivity => most restrictive.
      expect(await get(emptyDocId, "restricted")).toBeNull();
      expect(await get(emptyDocId, "confidential")).toMatchObject({ ref: { type: "document", id: emptyDocId } });
    });

    it("getDetail returns null for an absent document id, indistinguishable from an absent chunk ref", async () => {
      const filtered = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "document", id: randomUUID() },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      const absent = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: randomUUID() },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });

      expect(filtered).toBeNull();
      expect(absent).toBeNull();
      // Strict equality, not merely "both falsy in some different way" — the
      // same null-equals-absent invariant already proven for chunk refs
      // above must hold for document refs too (both are new logic this
      // phase: distinct tenant-scoped SELECT, zero-rows -> null).
      expect(filtered).toBe(absent);
    });

    it("getDetail excludes a chunk that fails ONLY the temporal-window check (sensitivity: public) unless includeExpired covers it", async () => {
      const excluded = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: expiredChunkId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(excluded).toBeNull();

      const excludedFuture = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: futureChunkId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(excludedFuture).toBeNull();

      const included = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: expiredChunkId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: true,
      });
      expect(included).toMatchObject({ content: "expired chunk" });
    });

    it("getDetail degrades to null for an absent proposition ref (Layer 2 real query — no row, not an error)", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "proposition", id: randomUUID() },
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(detail).toBeNull();
    });
  });

  // Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md, WP3) —
  // annual recurring windows. searchCandidates' SQL twin
  // (temporalWindowPredicateSql in pg-index-query.ts) is exercised here
  // against the SAME shared fixture table isWithinRecurringWindow's own unit
  // suite uses (index-query-filters.test.ts) — Assumption A7's "generated
  // from the pure function's own fixture table... an edit to either side
  // fails CI together" requirement.
  describe("dense arm plan + HNSW settings (plan-workstream-5.md Phase 3)", () => {
    const knobSets = [
      { name: "efSearch + relaxed_order", options: { efSearch: 200, iterativeScan: "relaxed_order" as const } },
      { name: "iterativeScan relaxed_order", options: { iterativeScan: "relaxed_order" as const } },
      { name: "iterativeScan strict_order", options: { iterativeScan: "strict_order" as const } },
    ];

    // Plans `sql` against a transaction-local, ROLLED-BACK embeddings
    // population (never committed). The planner switches answer "CAN this
    // statement be driven from idx_embeddings_hnsw": the test DB's other
    // tables are empty, so left to cost the planner drives from fact_context
    // and never reaches the HNSW index under ANY statement shape. The
    // natural cost-based choice was measured on a 200k-chunk scratch DB
    // (Workstream 5 Phase 3, 2026-10-15). The pre-change statement does NOT plan
    // the index under the same switches (recorded in the plan's Phase 3 note).
    async function explain(sql: string, bigTable = true, forceIndex = true): Promise<string> {
      const tenant = randomUUID();
      await setupClient.query("BEGIN");
      try {
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
        if (bigTable) {
          await setupClient.query(
            `INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model)
             SELECT $1, 'chunk', gen_random_uuid(),
                    -- g * 0 correlates the subquery so random() is drawn per row
                    ARRAY(SELECT (random() + g * 0)::real FROM generate_series(1, 384))::vector(384),
                    'plan-shape'
               FROM generate_series(1, 5000) g`,
            [tenant],
          );
          await setupClient.query("ANALYZE embeddings");
        }
        if (forceIndex) {
          await setupClient.query("SET LOCAL enable_seqscan = off");
          await setupClient.query("SET LOCAL enable_bitmapscan = off");
          await setupClient.query("SET LOCAL enable_sort = off");
        }
        const params = [pgVectorLiteral(fixtureEmbedding(1)), 3, false, ASOF, 10, tenant, ["chunk", "proposition"], false, true, false, 101, null, null, [], null];
        const { rows } = await setupClient.query<Record<string, string>>(`EXPLAIN ${sql}`, params);
        return rows.map((r) => r["QUERY PLAN"]).join("\n");
      } finally {
        await setupClient.query("ROLLBACK");
      }
    }

    it("the ANN-ordered statement plans idx_embeddings_hnsw (ORDER BY reachable from the index)", async () => {
      expect(await explain(SEARCH_CANDIDATES_ANN_SQL)).toContain("idx_embeddings_hnsw");
    });

    describe.each(knobSets)("with $name", ({ options }) => {
      it("never returns a more-sensitive, expired, not-yet-effective, superseded or other-tenant row, and matches the unset result", async () => {
        const tenantA = randomUUID();
        const tenantB = randomUUID();
        const docA = await insertDocument(tenantA, `doc-${randomUUID()}`);
        const docB = await insertDocument(tenantB, `doc-${randomUUID()}`);
        // Every "bad" row sits at distance 0 from the query (seed 7), nearer
        // than the legitimate rows (seeds 8, 9).
        const bad = {
          confidential: await insertChunk({ tenantId: tenantA, documentId: docA, content: "c", embeddingSeed: 7, sensitivity: "confidential" }),
          expired: await insertChunk({ tenantId: tenantA, documentId: docA, content: "e", embeddingSeed: 7, sensitivity: "public", effectiveUntil: "2020-01-01T00:00:00Z" }),
          future: await insertChunk({ tenantId: tenantA, documentId: docA, content: "f", embeddingSeed: 7, sensitivity: "public", effectiveFrom: "2999-01-01T00:00:00Z" }),
          superseded: await insertChunk({ tenantId: tenantA, documentId: docA, content: "s", embeddingSeed: 7, sensitivity: "public" }),
          otherTenant: await insertChunk({ tenantId: tenantB, documentId: docB, content: "b", embeddingSeed: 7, sensitivity: "public" }),
        };
        const pub = await insertChunk({ tenantId: tenantA, documentId: docA, content: "p", embeddingSeed: 8, sensitivity: "public" });
        const superseding = await insertChunk({ tenantId: tenantA, documentId: docA, content: "n", embeddingSeed: 9, sensitivity: "public" });
        const { rows: facts } = await setupClient.query<{ subject_id: string; id: string }>(
          "SELECT subject_id, id FROM fact_context WHERE subject_id = ANY($1::uuid[]);",
          [[bad.superseded, superseding]],
        );
        await setupClient.query(
          `INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by) VALUES ($1, $2, $3, 'in_text');`,
          [tenantA, facts.find((r) => r.subject_id === superseding)!.id, facts.find((r) => r.subject_id === bad.superseded)!.id],
        );
        const request = {
          tenantId: tenantA,
          viewer: null, viewerGroups: [],
          vector: fixtureEmbedding(7),
          queryText: "",
          accessLevel: "public" as const,
          includeExpired: false,
          asOf: ASOF,
          limit: 10,
          sourceTypes: ["chunk" as const],
          includeSuperseded: false,
        };
        const q = new PgIndexQuery({ default: pool as unknown as TenantPoolMap["default"] }, tenantResolver, poisonedGraphStore(), true, options);
        const ids = (await q.searchCandidates(request)).map((h) => h.ref.id);
        for (const id of Object.values(bad)) {
          expect(ids).not.toContain(id);
        }
        expect(ids).toEqual([pub, superseding]);
        expect(ids).toEqual((await indexQuery.searchCandidates(request)).map((h) => h.ref.id));
      });
    });

    it("hnsw settings are transaction-local: a later query on a pooled connection sees the defaults", async () => {
      const single = new Pool({ ...PG_CONNECTION, max: 1 });
      try {
        const q = new PgIndexQuery(
          { default: single as unknown as TenantPoolMap["default"] },
          tenantResolver,
          poisonedGraphStore(),
          true,
          { efSearch: 123, iterativeScan: "relaxed_order" },
        );
        await q.searchCandidates({
          viewer: null, viewerGroups: [],
          tenantId: randomUUID(),
          vector: fixtureEmbedding(1),
          queryText: "",
          accessLevel: "internal",
          includeExpired: false,
          asOf: ASOF,
          limit: 10,
          sourceTypes: ["chunk"],
          includeSuperseded: false,
        });
        // max: 1 guarantees the same physical connection is reused.
        expect((await single.query("SHOW hnsw.ef_search")).rows[0]["hnsw.ef_search"]).toBe("40");
        expect((await single.query("SHOW hnsw.iterative_scan")).rows[0]["hnsw.iterative_scan"]).toBe("off");
      } finally {
        await single.end();
      }
    });
  });

  describe("recurring windows — Decision D1 (JS/SQL parity, shared fixture table)", () => {
    const tenantId = randomUUID();
    let documentId: string;
    // Flag OFF (A9): a second PgIndexQuery instance sharing the same
    // pools/tenantResolver/graphStore, proving the kill switch is threaded
    // to the adapter's constructor and actually changes SQL behavior, not
    // just JS behavior.
    const indexQueryFlagOff = new PgIndexQuery(pools, tenantResolver, poisonedGraphStore(), false);
    const fixtureChunkIds = new Map<string, string>();

    beforeAll(async () => {
      documentId = await insertDocument(tenantId, `doc-recurring-${randomUUID()}`);
      for (const [i, fixture] of RECURRING_WINDOW_FIXTURES.entries()) {
        const chunkId = await insertChunk({
          tenantId,
          documentId,
          content: `recurring fixture: ${fixture.label}`,
          embeddingSeed: 1000 + i,
          sensitivity: "public",
          effectiveFrom: fixture.effectiveFrom,
          effectiveUntil: fixture.effectiveUntil,
          recurrence: "annual",
        });
        fixtureChunkIds.set(fixture.label, chunkId);
      }
    });

    it.each(RECURRING_WINDOW_FIXTURES.map((f, i) => [f.label, f, i] as const))(
      "%s — searchCandidates matches isWithinRecurringWindow's JS result",
      async (label, fixture, i) => {
        const chunkId = fixtureChunkIds.get(label)!;
        const hits = await indexQuery.searchCandidates({
          viewer: null, viewerGroups: [],
          tenantId,
          vector: fixtureEmbedding(1000 + i),
          queryText: "",
          sourceTypes: ["chunk"],
          accessLevel: "public",
          asOf: fixture.asOf,
          includeSuperseded: false,
          includeExpired: false,
          limit: 50,
        });
        const included = hits.map((h) => h.ref.id).includes(chunkId);
        expect(included).toBe(fixture.expected);
      },
    );

    it("surfaces recurrence='annual' on a matched candidate's factContext", async () => {
      const inSeason = RECURRING_WINDOW_FIXTURES.find((f) => f.label === "mid-window-in")!;
      const i = RECURRING_WINDOW_FIXTURES.indexOf(inSeason);
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(1000 + i),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: inSeason.asOf,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      const hit = hits.find((h) => h.ref.id === fixtureChunkIds.get("mid-window-in"));
      expect(hit?.factContext?.recurrence).toBe("annual");
    });

    it("out-of-season recurring fact is reachable via includeExpired (full bypass, unchanged)", async () => {
      const outOfSeason = RECURRING_WINDOW_FIXTURES.find((f) => f.label === "out-of-window")!;
      const i = RECURRING_WINDOW_FIXTURES.indexOf(outOfSeason);
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(1000 + i),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: outOfSeason.asOf,
        includeSuperseded: false,
        includeExpired: true,
        limit: 50,
      });
      expect(hits.map((h) => h.ref.id)).toContain(fixtureChunkIds.get("out-of-window"));
    });

    it("flag off (INDEXING_RECURRING_WINDOWS=false, A9): falls back to plain fixed-window semantics — the literal anchor year matches, any other December does not", async () => {
      const anchor = RECURRING_WINDOW_FIXTURES.find((f) => f.label === "mid-window-in")!;
      const i = RECURRING_WINDOW_FIXTURES.indexOf(anchor);
      const chunkId = fixtureChunkIds.get("mid-window-in")!;

      // The anchor's OWN literal year (2026-12-*) — still matches as a plain
      // one-time window even with recurrence support disabled.
      const withinLiteralYear = await indexQueryFlagOff.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(1000 + i),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: "2026-12-10T00:00:00Z",
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      expect(withinLiteralYear.map((h) => h.ref.id)).toContain(chunkId);

      // Fixture's own asOf is a LATER year's December (2030) — with the flag
      // on this is in-season (asserted above); with the flag off it must be
      // excluded, since plain fixed-window semantics never repeat annually.
      const laterYearFlagOff = await indexQueryFlagOff.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(1000 + i),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: anchor.asOf,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      expect(laterYearFlagOff.map((h) => h.ref.id)).not.toContain(chunkId);
    });
  });

  describe("recurring windows — Decision D1 (DB CHECK negative cases)", () => {
    const tenantId = randomUUID();

    it("rejects an insert with recurrence='annual' and a NULL effective_until (anchor-required)", async () => {
      await expect(
        setupClient.query(
          `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at, effective_from, effective_until, recurrence)
           VALUES ($1, 'chunk', $2, 'public', '2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z', NULL, 'annual');`,
          [tenantId, randomUUID()],
        ),
      ).rejects.toThrow(/violates check constraint/i);
    });

    it("rejects an insert with recurrence='annual' and a NULL effective_from (anchor-required)", async () => {
      await expect(
        setupClient.query(
          `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at, effective_from, effective_until, recurrence)
           VALUES ($1, 'chunk', $2, 'public', '2026-01-01T00:00:00Z', NULL, '2026-12-26T00:00:00Z', 'annual');`,
          [tenantId, randomUUID()],
        ),
      ).rejects.toThrow(/violates check constraint/i);
    });

    it("rejects an insert with recurrence='annual' and a >= 1 year span", async () => {
      await expect(
        setupClient.query(
          `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at, effective_from, effective_until, recurrence)
           VALUES ($1, 'chunk', $2, 'public', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2027-06-01T00:00:00Z', 'annual');`,
          [tenantId, randomUUID()],
        ),
      ).rejects.toThrow(/violates check constraint/i);
    });

    it("rejects an insert with recurrence outside the closed enum ('annual' only)", async () => {
      await expect(
        setupClient.query(
          `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at, effective_from, effective_until, recurrence)
           VALUES ($1, 'chunk', $2, 'public', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-15T00:00:00Z', 'monthly');`,
          [tenantId, randomUUID()],
        ),
      ).rejects.toThrow(/violates check constraint/i);
    });

    it("accepts a well-formed recurring anchor (positive control for the negative cases above)", async () => {
      await expect(
        setupClient.query(
          `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at, effective_from, effective_until, recurrence)
           VALUES ($1, 'chunk', $2, 'public', '2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-26T00:00:00Z', 'annual');`,
          [tenantId, randomUUID()],
        ),
      ).resolves.toBeDefined();
    });
  });

  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4;
  // spec-fact-context.md axis 11) — proves `components` survives the real
  // candidate read path into `CandidateHit.factContext` (WP4's one
  // integration case).
  describe("components — Decision D2", () => {
    const tenantId = randomUUID();
    let documentId: string;

    beforeAll(async () => {
      documentId = await insertDocument(tenantId, `doc-components-${randomUUID()}`);
    });

    it("surfaces components on a matched candidate's factContext, in insertion order, unmodified", async () => {
      const chunkId = await insertChunk({
        tenantId,
        documentId,
        content: "component-tagged chunk",
        embeddingSeed: 2000,
        sensitivity: "public",
        components: ["billing", "auth"],
      });

      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(2000),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const hit = hits.find((h) => h.ref.id === chunkId);
      expect(hit?.factContext?.components).toEqual(["billing", "auth"]);
    });

    it("defaults to [] (never null) when no components were ever set", async () => {
      const chunkId = await insertChunk({
        tenantId,
        documentId,
        content: "untagged chunk",
        embeddingSeed: 2010,
        sensitivity: "public",
      });

      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(2010),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const hit = hits.find((h) => h.ref.id === chunkId);
      expect(hit?.factContext?.components).toEqual([]);
    });

    it("surfaces components via getDetail too (chunk detail read path)", async () => {
      const chunkId = await insertChunk({
        tenantId,
        documentId,
        content: "component-tagged detail chunk",
        embeddingSeed: 2020,
        sensitivity: "public",
        components: ["pricing-engine"],
      });

      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: chunkId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });

      expect(detail && "factContext" in detail ? detail.factContext?.components : undefined).toEqual([
        "pricing-engine",
      ]);
    });
  });

  describe("Layer 2 — proposition candidates and detail (plan-phase-5.md)", () => {
    const tenantId = randomUUID();
    let documentId: string;
    let chunkId: string;
    let publicPropositionId: string;
    let confidentialPropositionId: string;

    beforeAll(async () => {
      documentId = await insertDocument(tenantId, `doc-${randomUUID()}`);
      chunkId = await insertChunk({
        tenantId,
        documentId,
        content: "parent chunk",
        embeddingSeed: 500,
        sensitivity: "public",
      });
      publicPropositionId = await insertProposition({
        tenantId,
        chunkId,
        documentId,
        content: "a public proposition",
        embeddingSeed: 501,
        sensitivity: "public",
      });
      confidentialPropositionId = await insertProposition({
        tenantId,
        chunkId,
        documentId,
        content: "a confidential proposition",
        embeddingSeed: 502,
        sensitivity: "confidential",
      });
    });

    it("searchCandidates returns proposition candidates when 'proposition' is requested, with their own factContext", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(501),
        queryText: "",
        sourceTypes: ["proposition"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const ids = hits.map((h) => h.ref.id);
      expect(ids).toContain(publicPropositionId);
      expect(ids).toContain(confidentialPropositionId);
      const publicHit = hits.find((h) => h.ref.id === publicPropositionId)!;
      expect(publicHit.ref.type).toBe("proposition");
      expect(publicHit.summary).toBeNull(); // propositions have no Layer 1 prefix of their own
    });

    it("searchCandidates applies the narrow-only sensitivity hard filter to propositions too", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(501),
        queryText: "",
        sourceTypes: ["proposition"],
        accessLevel: "internal",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const ids = hits.map((h) => h.ref.id);
      expect(ids).toContain(publicPropositionId);
      expect(ids).not.toContain(confidentialPropositionId);
    });

    it("searchCandidates requesting both chunk and proposition returns candidates of both ref types", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(501),
        queryText: "",
        sourceTypes: ["chunk", "proposition"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const refTypes = new Set(hits.map((h) => h.ref.type));
      expect(refTypes.has("chunk")).toBe(true);
      expect(refTypes.has("proposition")).toBe(true);
    });

    it("getDetail returns PropositionDetail (no summary field) when hard filters pass", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "proposition", id: publicPropositionId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });

      expect(detail).toMatchObject({
        ref: { type: "proposition", id: publicPropositionId },
        chunkRef: { type: "chunk", id: chunkId },
        documentRef: { type: "document", id: documentId },
        content: "a public proposition",
      });
      expect(detail).not.toHaveProperty("summary");
    });

    it("getDetail returns null for an over-sensitive proposition, indistinguishable from an absent one", async () => {
      const filtered = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "proposition", id: confidentialPropositionId },
        accessLevel: "internal",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      const absent = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "proposition", id: randomUUID() },
        accessLevel: "internal",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });

      expect(filtered).toBeNull();
      expect(absent).toBeNull();
      expect(filtered).toBe(absent);
    });
  });

  describe("Layer 3 — summary candidates (plan-phase-5.md)", () => {
    const tenantId = randomUUID();
    let publicSummaryId: string;
    let confidentialSummaryId: string;
    let unsetSensitivitySummaryId: string;

    beforeAll(async () => {
      publicSummaryId = await insertSummary({
        tenantId,
        content: "a public cluster summary",
        embeddingSeed: 600,
        sensitivity: "public",
      });
      confidentialSummaryId = await insertSummary({
        tenantId,
        content: "a confidential cluster summary",
        embeddingSeed: 601,
        sensitivity: "confidential",
      });
      // No metadata.sensitivity set at all — proves the SQL's own
      // COALESCE(..., 'confidential') fallback (A4; FALLBACK_SENSITIVITY).
      unsetSensitivitySummaryId = await insertSummary({
        tenantId,
        content: "a summary with no recorded sensitivity",
        embeddingSeed: 602,
      });
    });

    it("searchCandidates returns summary candidates when 'summary' is requested, with a null factContext", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(600),
        queryText: "",
        sourceTypes: ["summary"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const ids = hits.map((h) => h.ref.id);
      expect(ids).toContain(publicSummaryId);
      expect(ids).toContain(confidentialSummaryId);
      const publicHit = hits.find((h) => h.ref.id === publicSummaryId)!;
      expect(publicHit.ref.type).toBe("summary");
      expect(publicHit.factContext).toBeNull();
      expect(publicHit.summary).toBeNull(); // summaries have no Layer 1 prefix field of their own
    });

    it("applies the max-member-sensitivity hard filter to summaries, read from metadata", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(600),
        queryText: "",
        sourceTypes: ["summary"],
        accessLevel: "internal",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const ids = hits.map((h) => h.ref.id);
      expect(ids).toContain(publicSummaryId);
      expect(ids).not.toContain(confidentialSummaryId);
    });

    const searchSummaries = (seed: number, accessLevel: "public" | "internal" | "restricted" | "confidential") =>
      indexQuery
        .searchCandidates({
          viewer: null, viewerGroups: [],
          tenantId,
          vector: fixtureEmbedding(seed),
          queryText: "",
          sourceTypes: ["summary"],
          accessLevel,
          asOf: ASOF,
          includeSuperseded: false,
          includeExpired: false,
          limit: 50,
        })
        .then((hits) => hits.map((h) => h.ref.id));

    // plan-workstream-4.md A4: a MISSING key now fails closed to
    // 'confidential' (was 'internal'), matching what the RAPTOR store writes.
    it("hides a summary with no recorded sensitivity from an 'internal' caller and shows it to 'confidential'", async () => {
      expect(await searchSummaries(602, "internal")).not.toContain(unsetSensitivitySummaryId);
      expect(await searchSummaries(602, "public")).not.toContain(unsetSensitivitySummaryId);
      expect(await searchSummaries(602, "confidential")).toContain(unsetSensitivitySummaryId);
    });

    it("hides a summary whose sensitivity is an unknown tier or an empty string from every non-error level", async () => {
      const unknownId = await insertSummary({
        tenantId,
        content: "a summary with an unknown tier",
        embeddingSeed: 603,
        sensitivity: "top-secret",
      });
      const emptyId = await insertSummary({
        tenantId,
        content: "a summary with an empty tier",
        embeddingSeed: 604,
        sensitivity: "",
      });
      for (const level of ["public", "internal", "restricted", "confidential"] as const) {
        const ids = await searchSummaries(603, level);
        expect(ids).not.toContain(unknownId);
        expect(ids).not.toContain(emptyId);
      }
    });

    it("applies the public/internal boundary to explicitly tiered summaries", async () => {
      const internalId = await insertSummary({
        tenantId,
        content: "an internal summary",
        embeddingSeed: 605,
        sensitivity: "internal",
      });
      expect(await searchSummaries(605, "public")).not.toContain(internalId);
      expect(await searchSummaries(605, "internal")).toContain(internalId);
    });

    it("requesting chunk/proposition/summary together returns candidates of all three ref types", async () => {
      const documentId = await insertDocument(tenantId, `doc-${randomUUID()}`);
      const chunkId = await insertChunk({
        tenantId,
        documentId,
        content: "a chunk near the summary vector",
        embeddingSeed: 600,
        sensitivity: "public",
      });
      await insertProposition({
        tenantId,
        chunkId,
        documentId,
        content: "a proposition near the summary vector",
        embeddingSeed: 600,
        sensitivity: "public",
      });

      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(600),
        queryText: "",
        sourceTypes: ["chunk", "proposition", "summary"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const refTypes = new Set(hits.map((h) => h.ref.type));
      expect(refTypes.has("chunk")).toBe(true);
      expect(refTypes.has("proposition")).toBe(true);
      expect(refTypes.has("summary")).toBe(true);
    });
  });

  describe("getAggregateDetail (plan-workstream-4.md Phase 2, A1/A4/A7/A8)", () => {
    const tenantId = randomUUID();
    const otherTenantId = randomUUID();
    let documentId: string;
    let otherDocumentId: string;

    const request = (id: string, accessLevel: "public" | "internal" | "restricted" | "confidential" = "internal", tenant = tenantId) => ({
      tenantId: tenant,
      viewer: null, viewerGroups: [],
      ref: { type: "summary" as const, id },
      accessLevel,
    });

    beforeAll(async () => {
      documentId = await insertDocument(tenantId, `agg-doc-${randomUUID()}`);
      otherDocumentId = await insertDocument(otherTenantId, `agg-doc-${randomUUID()}`);
    });

    async function chunk(sensitivity = "internal", extra: { effectiveUntil?: string; effectiveFrom?: string } = {}) {
      return insertChunk({ tenantId, documentId, content: "member", embeddingSeed: 700, sensitivity, ...extra });
    }

    it("returns content, level and visible member refs for an allowed summary", async () => {
      const c1 = await chunk();
      const id = await insertSummary({ tenantId, content: "agg", embeddingSeed: 700, sensitivity: "internal", level: 1, chunkIds: [c1] });
      expect(await indexQuery.getAggregateDetail(request(id))).toEqual({
        ref: { type: "summary", id },
        level: 1,
        content: "agg",
        memberRefs: [{ type: "chunk", id: c1 }],
        llmEnrichment: true,
      });
    });

    it("returns null identically for an absent id, a sensitivity-filtered summary and a cross-tenant id", async () => {
      const hidden = await insertSummary({ tenantId, content: "secret", embeddingSeed: 701, sensitivity: "confidential" });
      const own = await insertSummary({ tenantId, content: "mine", embeddingSeed: 702, sensitivity: "public" });
      const absent = await indexQuery.getAggregateDetail(request(randomUUID()));
      expect(absent).toBeNull();
      expect(await indexQuery.getAggregateDetail(request(hidden, "internal"))).toEqual(absent);
      expect(await indexQuery.getAggregateDetail(request(own, "public", otherTenantId))).toEqual(absent);
      expect(await indexQuery.getAggregateDetail(request(hidden, "confidential"))).not.toBeNull();
    });

    it("fails closed on a keyless, unknown-tier and empty-tier sensitivity", async () => {
      const keyless = await insertSummary({ tenantId, content: "k", embeddingSeed: 703 });
      const unknown = await insertSummary({ tenantId, content: "u", embeddingSeed: 704, sensitivity: "top-secret" });
      const empty = await insertSummary({ tenantId, content: "e", embeddingSeed: 705, sensitivity: "" });
      expect(await indexQuery.getAggregateDetail(request(keyless, "restricted"))).toBeNull();
      expect(await indexQuery.getAggregateDetail(request(keyless, "confidential"))).not.toBeNull();
      expect(await indexQuery.getAggregateDetail(request(unknown, "confidential"))).toBeNull();
      expect(await indexQuery.getAggregateDetail(request(empty, "confidential"))).toBeNull();
    });

    it("hides a level-2 summary whose derived (max) sensitivity exceeds the caller's level", async () => {
      const id = await insertSummary({ tenantId, content: "l2", embeddingSeed: 706, sensitivity: "restricted", level: 2 });
      expect(await indexQuery.getAggregateDetail(request(id, "internal"))).toBeNull();
      expect(await indexQuery.getAggregateDetail(request(id, "restricted"))).not.toBeNull();
    });

    it("emits an empty memberRefs for an empty chunk_ids", async () => {
      const id = await insertSummary({ tenantId, content: "empty", embeddingSeed: 707, sensitivity: "public" });
      expect((await indexQuery.getAggregateDetail(request(id)))?.memberRefs).toEqual([]);
    });

    it("excludes superseded, expired, not-yet-effective, over-sensitive, no-fact_context, deleted and cross-tenant members", async () => {
      const visible = await chunk();
      const expired = await chunk("internal", { effectiveUntil: "2000-01-01T00:00:00Z" });
      const future = await chunk("internal", { effectiveFrom: "2999-01-01T00:00:00Z" });
      const confidential = await chunk("confidential");
      const superseded = await chunk();
      const superseding = await chunk();
      const { rows } = await setupClient.query<{ subject_id: string; id: string }>(
        "SELECT subject_id, id FROM fact_context WHERE subject_id = ANY($1::uuid[]);",
        [[superseded, superseding]],
      );
      await setupClient.query(
        `INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by) VALUES ($1, $2, $3, 'in_text');`,
        [tenantId, rows.find((r) => r.subject_id === superseding)!.id, rows.find((r) => r.subject_id === superseded)!.id],
      );
      const noContext = randomUUID();
      await setupClient.query(
        `INSERT INTO chunks (id, tenant_id, document_id, content, chunk_index, metadata) VALUES ($1, $2, $3, 'x', 9, '{}'::jsonb);`,
        [noContext, tenantId, documentId],
      );
      const crossTenant = await insertChunk({
        tenantId: otherTenantId,
        documentId: otherDocumentId,
        content: "x",
        embeddingSeed: 708,
        sensitivity: "public",
      });
      const id = await insertSummary({
        tenantId,
        content: "mixed",
        embeddingSeed: 709,
        sensitivity: "public",
        chunkIds: [visible, expired, future, confidential, superseded, superseding, noContext, crossTenant, randomUUID()],
      });

      const detail = await indexQuery.getAggregateDetail(request(id, "internal"));

      expect(detail?.memberRefs.map((r) => r.id).sort()).toEqual([visible, superseding].sort());
    });

    it("caps member refs at 200 (exactly 200 visible -> 200; 201 visible -> 200)", async () => {
      const ids: string[] = [];
      for (const count of [200, 201]) {
        const { rows } = await setupClient.query<{ id: string }>(
          `INSERT INTO chunks (id, tenant_id, document_id, content, chunk_index, metadata)
           SELECT gen_random_uuid(), $1, $2, 'bulk', 1000 + g, '{}'::jsonb FROM generate_series(1, $3::int) g RETURNING id;`,
          [tenantId, documentId, count],
        );
        await setupClient.query(
          `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at)
           SELECT $1, 'chunk', u, 'internal', '2026-01-01T00:00:00Z' FROM unnest($2::uuid[]) u;`,
          [tenantId, rows.map((r) => r.id)],
        );
        ids.push(
          await insertSummary({
            tenantId,
            content: `bulk-${count}`,
            embeddingSeed: 710,
            sensitivity: "public",
            chunkIds: rows.map((r) => r.id),
          }),
        );
      }
      expect((await indexQuery.getAggregateDetail(request(ids[0]!)))?.memberRefs).toHaveLength(200);
      expect((await indexQuery.getAggregateDetail(request(ids[1]!)))?.memberRefs).toHaveLength(200);
    });

    // T15 / R2: records the stale-sensitivity window (O2, accepted). A member
    // reclassified after the build leaves the summary's own sensitivity
    // unchanged until the next batch run, but the member REF is filtered.
    it("keeps a summary visible after a member is reclassified, while hiding that member ref", async () => {
      const member = await chunk("public");
      const id = await insertSummary({ tenantId, content: "stale", embeddingSeed: 711, sensitivity: "public", chunkIds: [member] });
      await setupClient.query(
        `UPDATE fact_context SET sensitivity = 'confidential' WHERE tenant_id = $1 AND subject_type = 'chunk' AND subject_id = $2;`,
        [tenantId, member],
      );

      const detail = await indexQuery.getAggregateDetail(request(id, "public"));

      expect(detail?.content).toBe("stale");
      expect(detail?.memberRefs).toEqual([]);
    });

    // R-4: with the summary source type not requested, summaries never appear
    // regardless of what the tenant holds.
    it("returns no summary candidates when 'summary' is not requested", async () => {
      await insertSummary({ tenantId, content: "present", embeddingSeed: 712, sensitivity: "public" });
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(712),
        queryText: "",
        sourceTypes: ["chunk", "proposition"],
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      expect(hits.filter((h) => h.ref.type === "summary")).toEqual([]);
    });

    // R-4 (real statement): the default set ranks exactly as the same query
    // with summaries also requested, minus the summary rows; an empty tenant
    // yields nothing under either.
    it("ranks the default set identically to the summary-enabled set minus summaries", async () => {
      await insertSummary({ tenantId, content: "present-r4", embeddingSeed: 713, sensitivity: "public" });
      const run = (tid: string, sourceTypes: ("chunk" | "proposition" | "summary")[]) =>
        indexQuery.searchCandidates({
          viewer: null, viewerGroups: [],
          tenantId: tid,
          vector: fixtureEmbedding(713),
          queryText: "",
          sourceTypes,
          accessLevel: "confidential",
          asOf: ASOF,
          includeSuperseded: false,
          includeExpired: false,
          limit: 50,
        });
      const off = await run(tenantId, ["chunk", "proposition"]);
      const on = await run(tenantId, ["chunk", "proposition", "summary"]);
      expect(on.some((h) => h.ref.type === "summary")).toBe(true);
      expect(off.map((h) => h.ref)).toEqual(on.filter((h) => h.ref.type !== "summary").map((h) => h.ref));
      expect(await run(randomUUID(), ["chunk", "proposition"])).toEqual([]);
    });
  });

  describe("Layer 4 — resolveEntity (plan-phase-5.md 'Search-side arm unlocked — P3')", () => {
    const tenantId = randomUUID();
    let aliceId: string;
    let personBobId: string;
    let conceptBobId: string;

    beforeAll(async () => {
      aliceId = await insertEntity({ tenantId, type: "person", name: "Alice" });
      // Two DIFFERENT entities sharing a bare name across `entities.type` —
      // the UNIQUE (tenant_id, type, name) constraint permits this; a bare
      // name lookup for "Bob" must return BOTH (ambiguous), a
      // type-disambiguated lookup must return exactly one.
      personBobId = await insertEntity({ tenantId, type: "person", name: "Bob" });
      conceptBobId = await insertEntity({ tenantId, type: "concept", name: "Bob" });
    });

    it("0 matches -> empty array for an absent id", async () => {
      const resolved = await indexQuery.resolveEntity({ viewer: null, viewerGroups: [], tenantId, selector: { id: randomUUID() }, accessLevel: "public" });
      expect(resolved).toEqual([]);
    });

    it("0 matches -> empty array for an absent bare name", async () => {
      const resolved = await indexQuery.resolveEntity({
        viewer: null, viewerGroups: [],
        tenantId,
        selector: { name: "nobody-by-this-name" },
        accessLevel: "public",
      });
      expect(resolved).toEqual([]);
    });

    it("exactly 1 match -> single-element array, by id", async () => {
      const resolved = await indexQuery.resolveEntity({ viewer: null, viewerGroups: [], tenantId, selector: { id: aliceId }, accessLevel: "public" });
      expect(resolved).toEqual([{ id: aliceId, name: "Alice", type: "person", metadata: {} }]);
    });

    it("exactly 1 match -> single-element array, by unambiguous bare name", async () => {
      const resolved = await indexQuery.resolveEntity({ viewer: null, viewerGroups: [], tenantId, selector: { name: "Alice" }, accessLevel: "public" });
      expect(resolved).toEqual([{ id: aliceId, name: "Alice", type: "person", metadata: {} }]);
    });

    it(">1 match -> every match, for a bare name ambiguous across entities.type", async () => {
      const resolved = await indexQuery.resolveEntity({ viewer: null, viewerGroups: [], tenantId, selector: { name: "Bob" }, accessLevel: "public" });
      expect(resolved).toHaveLength(2);
      expect(resolved.map((e) => e.id).sort()).toEqual([personBobId, conceptBobId].sort());
    });

    it("a disambiguating type narrows an otherwise-ambiguous bare name to exactly 1 match", async () => {
      const resolved = await indexQuery.resolveEntity({
        viewer: null, viewerGroups: [],
        tenantId,
        selector: { name: "Bob", type: "concept" },
        accessLevel: "public",
      });
      expect(resolved).toEqual([{ id: conceptBobId, name: "Bob", type: "concept", metadata: {} }]);
    });
  });

  describe("Layer 4 — neighbors depth 1 (relational entities/links lookup, no GraphStore)", () => {
    const tenantId = randomUUID();
    let aliceId: string;
    let bobId: string;
    let billingApiId: string;
    let aliceKnowsBobLinkId: string;
    let bobWorksOnBillingApiLinkId: string;
    let confidentialLinkNeighborId: string;

    beforeAll(async () => {
      aliceId = await insertEntity({ tenantId, type: "person", name: "Alice" });
      bobId = await insertEntity({ tenantId, type: "person", name: "Bob" });
      billingApiId = await insertEntity({ tenantId, type: "service", name: "billing-api" });
      const confidentialNeighbor = await insertEntity({ tenantId, type: "service", name: "secret-service" });
      confidentialLinkNeighborId = confidentialNeighbor;

      // Undirected traversal: Alice is the `to_id` here, Bob the `from_id` —
      // neighbors(aliceId) must still find Bob.
      aliceKnowsBobLinkId = await insertLink({ tenantId, fromId: bobId, toId: aliceId, rel: "knows" });
      bobWorksOnBillingApiLinkId = await insertLink({ tenantId, fromId: bobId, toId: billingApiId, rel: "works_on" });
      await insertLink({
        tenantId,
        fromId: bobId,
        toId: confidentialNeighbor,
        rel: "knows",
        sensitivity: "confidential",
      });
      void aliceKnowsBobLinkId;
      void bobWorksOnBillingApiLinkId;
    });

    it("finds a neighbor reachable via EITHER side of the links row (undirected)", async () => {
      const edges = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId,
        entityID: aliceId,
        depth: 1,
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(edges.map((e) => e.entity.id)).toContain(bobId);
    });

    it("returns the OTHER side's entity with its own name/type, the link's rel/weight, and the link's real factContext", async () => {
      const edges = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId,
        entityID: bobId,
        depth: 1,
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      const toAlice = edges.find((e) => e.entity.id === aliceId)!;
      expect(toAlice).toMatchObject({
        entity: { id: aliceId, name: "Alice", type: "person" },
        rel: "knows",
        weight: 1,
        pathDepth: 1,
      });
      expect(toAlice.factContext).not.toBeNull();
      expect(toAlice.factContext?.sensitivity).toBe("public");
    });

    it("applies relFilter, excluding a real edge whose rel is not in the allowed set", async () => {
      const filtered = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId,
        entityID: bobId,
        depth: 1,
        relFilter: ["works_on"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(filtered.map((e) => e.entity.id)).toContain(billingApiId);
      expect(filtered.map((e) => e.entity.id)).not.toContain(aliceId);
    });

    it("an empty relFilter behaves like no filter at all (never excludes every edge)", async () => {
      const edges = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId,
        entityID: bobId,
        depth: 1,
        relFilter: [],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      const ids = edges.map((e) => e.entity.id);
      expect(ids).toContain(aliceId);
      expect(ids).toContain(billingApiId);
    });

    it("applies the narrow-only sensitivity hard filter to the link's own factContext", async () => {
      const atPublic = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId,
        entityID: bobId,
        depth: 1,
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(atPublic.map((e) => e.entity.id)).not.toContain(confidentialLinkNeighborId);

      const atConfidential = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId,
        entityID: bobId,
        depth: 1,
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(atConfidential.map((e) => e.entity.id)).toContain(confidentialLinkNeighborId);
    });

    it("returns [] for an entity with no links, never throws", async () => {
      const lonelyId = await insertEntity({ tenantId, type: "person", name: "Nobody Links To Me" });
      const edges = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId,
        entityID: lonelyId,
        depth: 1,
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(edges).toEqual([]);
    });
  });

  describe("Layer 4 — relatedEntitiesFor (one batched call for a set of chunk/proposition refs)", () => {
    const tenantId = randomUUID();
    let documentId: string;
    let chunkId: string;
    let propositionId: string;
    let mentionedEntityId: string;

    beforeAll(async () => {
      documentId = await insertDocument(tenantId, `doc-${randomUUID()}`);
      chunkId = await insertChunk({
        tenantId,
        documentId,
        content: "a chunk that mentions an entity",
        embeddingSeed: 700,
        sensitivity: "public",
      });
      propositionId = await insertProposition({
        tenantId,
        chunkId,
        documentId,
        content: "a proposition with no linked entity",
        embeddingSeed: 701,
        sensitivity: "public",
      });
      mentionedEntityId = await insertEntity({ tenantId, type: "service", name: "billing-api" });
      // A `links` row from the chunk to the entity — a future ingest-path
      // producer's shape (0009_create_links.sql's own header comment: "a
      // future producer linking e.g. a chunk to an entity needs no migration
      // to this table"); relatedEntitiesFor's query is written generically
      // against `links.from_type`/`to_type` so it needs no change once that
      // producer lands, only real rows to find.
      await insertLink({ tenantId, fromType: "chunk", fromId: chunkId, toId: mentionedEntityId, rel: "mentions" });
    });

    it("returns the linked entity for a chunk ref, and an explicit empty array for a proposition ref with none", async () => {
      const result = await indexQuery.relatedEntitiesFor({
        viewer: null, viewerGroups: [],
        tenantId,
        refs: [
          { type: "chunk", id: chunkId },
          { type: "proposition", id: propositionId },
        ],
        accessLevel: "public",
      });

      expect(result[chunkId]).toEqual([{ entity: { id: mentionedEntityId, name: "billing-api", type: "service" }, rel: "mentions" }]);
      expect(result[propositionId]).toEqual([]);
    });

    it("is exactly ONE batched call covering both refs (proven by the single query above returning both keys)", async () => {
      // The previous test's single `relatedEntitiesFor` call already
      // resolved BOTH refs' keys in one round trip — restated here as its
      // own assertion so the batching guarantee has a dedicated test, not
      // just an implicit side effect of the case above.
      const result = await indexQuery.relatedEntitiesFor({
        viewer: null, viewerGroups: [],
        tenantId,
        refs: [
          { type: "chunk", id: chunkId },
          { type: "proposition", id: propositionId },
        ],
        accessLevel: "public",
      });
      expect(Object.keys(result).sort()).toEqual([chunkId, propositionId].sort());
    });
  });

  describe("conflictFlag — real fact_conflicts join (spec-reconciliation.md decision 6)", () => {
    const tenantId = randomUUID();
    let documentId: string;
    let chunkAId: string;
    let chunkBId: string;
    let unconflictedChunkId: string;
    let propositionId: string;

    beforeAll(async () => {
      documentId = await insertDocument(tenantId, `doc-conflict-${randomUUID()}`);
      chunkAId = await insertChunk({
        tenantId,
        documentId,
        content: "the API timeout is 30s",
        embeddingSeed: 800,
        sensitivity: "public",
      });
      chunkBId = await insertChunk({
        tenantId,
        documentId,
        content: "the API timeout is 10s",
        embeddingSeed: 801,
        sensitivity: "public",
      });
      unconflictedChunkId = await insertChunk({
        tenantId,
        documentId,
        content: "an entirely unrelated fact",
        embeddingSeed: 802,
        sensitivity: "public",
      });
      propositionId = await insertProposition({
        tenantId,
        chunkId: chunkAId,
        documentId,
        content: "a proposition that conflicts with chunk B",
        embeddingSeed: 803,
        sensitivity: "public",
      });

      // chunkA <-> chunkB: active, unresolved.
      await insertFactConflict({
        tenantId,
        factASubjectType: "chunk",
        factASubjectId: chunkAId,
        factBSubjectType: "chunk",
        factBSubjectId: chunkBId,
      });
      // propositionId <-> chunkB: active, unresolved — proves the join also
      // works across ref types (proposition's other side is a chunk).
      await insertFactConflict({
        tenantId,
        factASubjectType: "proposition",
        factASubjectId: propositionId,
        factBSubjectType: "chunk",
        factBSubjectId: chunkBId,
      });
    });

    it("searchCandidates populates conflictFlag for both sides of an active unresolved conflict", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(800),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const hitA = hits.find((h) => h.ref.id === chunkAId)!;
      const hitB = hits.find((h) => h.ref.id === chunkBId)!;
      // chunkA has exactly ONE active-unresolved partner (chunkB) — unambiguous.
      expect(hitA.conflictFlag).toEqual({
        conflictsWith: { type: "chunk", id: chunkBId },
        detectedAt: expect.any(String),
      });
      // chunkB has TWO active-unresolved partners (chunkA and propositionId)
      // — the LATERAL join caps at one (most-recently-detected); either
      // valid partner is an acceptable pick, so assert only that SOME
      // populated flag came back, not which one (same convention as the
      // getDetail case below for the identical fixture).
      expect(hitB.conflictFlag).not.toBeNull();
      expect(hitB.conflictFlag?.detectedAt).toEqual(expect.any(String));
      expect(["chunk", "proposition"]).toContain(hitB.conflictFlag?.conflictsWith.type);
      expect([chunkAId, propositionId]).toContain(hitB.conflictFlag?.conflictsWith.id);
    });

    it("searchCandidates leaves conflictFlag null for a fact with no active unresolved conflict", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(802),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      const hit = hits.find((h) => h.ref.id === unconflictedChunkId)!;
      expect(hit.conflictFlag).toBeNull();
    });

    it("getDetail populates conflictFlag on ChunkDetail for both sides", async () => {
      const detailA = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: chunkAId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      const detailB = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: chunkBId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });

      expect(detailA).toMatchObject({
        conflictFlag: { conflictsWith: { type: "chunk", id: chunkBId } },
      });
      // chunkB has TWO active-unresolved partners (chunkA and propositionId)
      // — the LATERAL join caps at one (most-recently-detected); either
      // valid partner is an acceptable pick, so assert only that SOME
      // populated flag came back, not which one.
      expect(detailB?.conflictFlag).not.toBeNull();
      expect(["chunk", "proposition"]).toContain(detailB?.conflictFlag?.conflictsWith.type);
    });

    it("getDetail populates conflictFlag on PropositionDetail", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "proposition", id: propositionId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(detail).toMatchObject({
        conflictFlag: { conflictsWith: { type: "chunk", id: chunkBId } },
      });
    });

    it("getDetail leaves conflictFlag null for a fact with no active unresolved conflict", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "chunk", id: unconflictedChunkId },
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(detail?.conflictFlag).toBeNull();
    });

    it("getDetail leaves conflictFlag null for a document ref unconditionally (documents carry no fact_context)", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId,
        ref: { type: "document", id: documentId },
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(detail?.conflictFlag).toBeNull();
    });
  });

  describe("base-score monotonicity", () => {
    it("ranks the closest fixture embedding highest, in strictly descending baseScore order", async () => {
      const tenantId = randomUUID();
      const documentId = await insertDocument(tenantId, `doc-${randomUUID()}`);
      const near = await insertChunk({
        tenantId,
        documentId,
        content: "near",
        embeddingSeed: 100,
        sensitivity: "public",
      });
      const mid = await insertChunk({
        tenantId,
        documentId,
        content: "mid",
        embeddingSeed: 130,
        sensitivity: "public",
      });
      const far = await insertChunk({
        tenantId,
        documentId,
        content: "far",
        embeddingSeed: 400,
        sensitivity: "public",
      });

      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(100),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });

      const order = hits.map((h) => h.ref.id);
      expect(order.indexOf(near)).toBeLessThan(order.indexOf(mid));
      expect(order.indexOf(mid)).toBeLessThan(order.indexOf(far));

      const scores = hits.map((h) => h.baseScore);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
    });
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 1 (spec-axi.md R4.1, Unit 1
  // acceptance criterion) — the real-Postgres-backed proof `has_more`'s
  // derivation actually depends on: `search/app`'s `Search.execute` calls
  // `searchCandidates` with an OVERFETCHED `limit` (computeOverfetchLimit),
  // then compares `remaining.length > [the caller's requested] limit` after
  // ranking (search.ts:322) to decide `hasMore`. That comparison is only
  // trustworthy if `searchCandidates`'s own `limit` param genuinely caps
  // (and does not silently under-return) the returned row count when more
  // matching candidates exist in the DB than were asked for — this is
  // exactly that guarantee, proven against a real Postgres LIMIT clause
  // rather than assumed. Deliberately homed here (the `IndexQuery` adapter
  // boundary), not duplicated inside mcp-server's own integration test
  // (which fakes the Query port entirely — see that file's header comment).
  describe("has_more's overfetch-margin foundation — searchCandidates' limit vs. a larger real candidate set (docs/plans/plan-axi-mcp-adaptation.md Phase 1)", () => {
    const tenantId = randomUUID();
    let documentId: string;
    const seededChunkCount = 7;
    const requestedLimit = 5;

    beforeAll(async () => {
      documentId = await insertDocument(tenantId, `doc-hasmore-${randomUUID()}`);
      for (let i = 0; i < seededChunkCount; i++) {
        await insertChunk({
          tenantId,
          documentId,
          content: `has_more fixture chunk ${i}`,
          embeddingSeed: 3000 + i,
          sensitivity: "public",
        });
      }
    });

    it("returns exactly `limit` candidates (not fewer) when strictly more matching rows exist in Postgres than were requested", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        // Close to the first seeded fixture's embedding so ordering doesn't
        // matter for this assertion — every seeded row is an equally valid
        // match, only the COUNT returned is under test.
        vector: fixtureEmbedding(3000),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: requestedLimit,
      });

      // 7 seeded rows > requestedLimit (5) -> the LIMIT clause must cap the
      // result at exactly 5, proving `remaining.length > limit`'s overfetch
      // comparison in search/app's Search.execute is reading a real,
      // honestly-capped candidate count, not an accidentally-truncated one.
      expect(hits).toHaveLength(requestedLimit);
    });

    it("returns every matching candidate (fewer than `limit`) when the real candidate set is smaller than what was requested — the hasMore: false counterpart", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(3000),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: seededChunkCount + 10,
      });

      expect(hits).toHaveLength(seededChunkCount);
    });
  });

  describe("cross-tenant RLS (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    let docAId: string;
    let docBId: string;
    let chunkAId: string;
    let chunkBId: string;
    let propositionAId: string;
    let propositionBId: string;
    let entityAId: string;
    let entityBId: string;
    let entityANeighborId: string;

    beforeAll(async () => {
      docAId = await insertDocument(tenantA, `doc-a-${randomUUID()}`);
      docBId = await insertDocument(tenantB, `doc-b-${randomUUID()}`);
      chunkAId = await insertChunk({
        tenantId: tenantA,
        documentId: docAId,
        content: "tenant a content",
        embeddingSeed: 200,
        sensitivity: "public",
      });
      chunkBId = await insertChunk({
        tenantId: tenantB,
        documentId: docBId,
        content: "tenant b content",
        embeddingSeed: 201,
        sensitivity: "public",
      });
      propositionAId = await insertProposition({
        tenantId: tenantA,
        chunkId: chunkAId,
        documentId: docAId,
        content: "tenant a proposition",
        embeddingSeed: 210,
        sensitivity: "public",
      });
      propositionBId = await insertProposition({
        tenantId: tenantB,
        chunkId: chunkBId,
        documentId: docBId,
        content: "tenant b proposition",
        embeddingSeed: 211,
        sensitivity: "public",
      });

      // Layer 4, this stage: the SAME entity name in TWO different tenants —
      // the exact case this stage's brief calls out by name ("an entity
      // named identically in two tenants must not resolve across tenant
      // boundaries"). `entities.UNIQUE (tenant_id, type, name)` permits this
      // (tenant_id is part of the key), so both rows legitimately coexist.
      entityAId = await insertEntity({ tenantId: tenantA, type: "person", name: "Shared Name" });
      entityBId = await insertEntity({ tenantId: tenantB, type: "person", name: "Shared Name" });
      entityANeighborId = await insertEntity({ tenantId: tenantA, type: "service", name: "tenant-a-service" });
      await insertLink({ tenantId: tenantA, fromId: entityAId, toId: entityANeighborId, rel: "owns" });
    });

    it("FORCE ROW LEVEL SECURITY blocks a cross-tenant read at the RLS layer, via a disposable non-owner role", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ content: string }>(
          "SELECT content FROM chunks WHERE id = ANY($1::uuid[]) ORDER BY content;",
          [[chunkAId, chunkBId]],
        );

        expect(rows).toEqual([{ content: "tenant a content" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("PgIndexQuery.searchCandidates never returns another tenant's chunk even when it matches the vector query", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId: tenantA,
        vector: fixtureEmbedding(201),
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      expect(hits.map((h) => h.ref.id)).not.toContain(chunkBId);
    });

    it("PgIndexQuery.getDetail never returns another tenant's chunk even by id", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId: tenantA,
        ref: { type: "chunk", id: chunkBId },
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(detail).toBeNull();
    });

    it("FORCE ROW LEVEL SECURITY blocks a cross-tenant read of propositions at the RLS layer", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ content: string }>(
          "SELECT content FROM propositions WHERE id = ANY($1::uuid[]) ORDER BY content;",
          [[propositionAId, propositionBId]],
        );

        expect(rows).toEqual([{ content: "tenant a proposition" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("PgIndexQuery.searchCandidates never returns another tenant's proposition even when it matches the vector query", async () => {
      const hits = await indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId: tenantA,
        vector: fixtureEmbedding(211),
        queryText: "",
        sourceTypes: ["proposition"],
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
      expect(hits.map((h) => h.ref.id)).not.toContain(propositionBId);
    });

    it("PgIndexQuery.getDetail never returns another tenant's proposition even by id", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId: tenantA,
        ref: { type: "proposition", id: propositionBId },
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(detail).toBeNull();
    });

    it("PgIndexQuery.getDetail never returns another tenant's document even by id", async () => {
      const detail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId: tenantA,
        ref: { type: "document", id: docBId },
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(detail).toBeNull();
    });

    it("FORCE ROW LEVEL SECURITY blocks a cross-tenant read of entities at the RLS layer", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ id: string }>(
          "SELECT id FROM entities WHERE id = ANY($1::uuid[]) ORDER BY id;",
          [[entityAId, entityBId]],
        );

        expect(rows).toEqual([{ id: entityAId }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("FORCE ROW LEVEL SECURITY blocks a cross-tenant read of links at the RLS layer", async () => {
      // Self-contained (its own dedicated rows, distinguishable by `rel`),
      // same convention as the summaries/communities RLS cases in
      // postgres-adapters.integration.test.ts — rather than relying on
      // `beforeAll`'s single tenant-A-only link fixture.
      const linkAId = await insertLink({ tenantId: tenantA, fromId: entityAId, toId: entityANeighborId, rel: "rls-tenant-a" });
      const linkBId = await insertLink({ tenantId: tenantB, fromId: entityBId, toId: entityBId, rel: "rls-tenant-b" });

      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ id: string }>(
          "SELECT id FROM links WHERE id = ANY($1::uuid[]) ORDER BY id;",
          [[linkAId, linkBId]],
        );

        expect(rows).toEqual([{ id: linkAId }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("PgIndexQuery.resolveEntity never resolves another tenant's entity by id, even a valid id in that other tenant", async () => {
      const resolved = await indexQuery.resolveEntity({ viewer: null, viewerGroups: [], tenantId: tenantA, selector: { id: entityBId }, accessLevel: "public" });
      expect(resolved).toEqual([]);
    });

    it("PgIndexQuery.resolveEntity by bare name returns ONLY the calling tenant's entity, never the other tenant's identically-named one", async () => {
      const resolved = await indexQuery.resolveEntity({
        viewer: null, viewerGroups: [],
        tenantId: tenantA,
        selector: { name: "Shared Name" },
        accessLevel: "public",
      });
      expect(resolved).toEqual([{ id: entityAId, name: "Shared Name", type: "person", metadata: {} }]);

      const resolvedB = await indexQuery.resolveEntity({
        viewer: null, viewerGroups: [],
        tenantId: tenantB,
        selector: { name: "Shared Name" },
        accessLevel: "public",
      });
      expect(resolvedB).toEqual([{ id: entityBId, name: "Shared Name", type: "person", metadata: {} }]);
    });

    it("PgIndexQuery.neighbors never returns another tenant's entity even when queried with that tenant's own valid entityID", async () => {
      // tenantB has no link at all for entityBId, so a same-tenant query
      // legitimately returns []; the cross-tenant guarantee under test is
      // that passing tenantA's context can never surface tenantA's real
      // neighbor of entityAId when scoped (by construction, RLS + the
      // explicit tenant_id predicate) to a DIFFERENT resolved tenant. Proven
      // directly: tenantA's own neighbors call still finds its real
      // neighbor, and that neighbor's tenant-A-only entity id never leaks
      // into a tenantB-scoped call for any entity.
      const edgesForTenantA = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId: tenantA,
        entityID: entityAId,
        depth: 1,
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(edgesForTenantA.map((e) => e.entity.id)).toContain(entityANeighborId);

      const edgesForTenantB = await indexQuery.neighbors({
        viewer: null, viewerGroups: [],
        tenantId: tenantB,
        entityID: entityAId,
        depth: 1,
        accessLevel: "public",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
      });
      expect(edgesForTenantB).toEqual([]);
    });
  });
  // docs/plans/plan-workstream-3.md Phase 5 — hybrid retrieval (lexical arm +
  // RRF fusion) against real Postgres. Fusion math, the guard and the
  // lexical-error fallback are unit-tested (reciprocal-rank-fusion.test.ts,
  // pg-index-query.test.ts); this block proves only what needs a database:
  // the lexical SQL's hard filters, tenant isolation, the flag-off path, and
  // the empty-tsquery case.
  describe("hybrid retrieval — lexical arm (INDEXING_HYBRID_RETRIEVAL)", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const hybrid = new PgIndexQuery(pools, tenantResolver, poisonedGraphStore(), true, { hybridRetrieval: true });
    // Flag-off twin: identical construction minus the option.
    const dense = new PgIndexQuery(pools, tenantResolver, poisonedGraphStore(), true);
    const TOKEN = "zxqvortexid42";
    let docA: string;
    let docB: string;

    function req(overrides: Partial<Parameters<PgIndexQuery["searchCandidates"]>[0]> = {}) {
      return {
        tenantId: tenantA,
        viewer: null as string | null,
        // Far from every fixture vector: the dense arm can't be what finds the
        // lexical-only row at a small limit.
        vector: fixtureEmbedding(9000),
        queryText: TOKEN,
        sourceTypes: ["chunk", "proposition"] as Array<"chunk" | "proposition">,
        accessLevel: "public" as const,
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
        viewerGroups: [],
        ...overrides,
      };
    }

    beforeAll(async () => {
      docA = await insertDocument(tenantA, `doc-hybrid-a-${randomUUID()}`);
      docB = await insertDocument(tenantB, `doc-hybrid-b-${randomUUID()}`);
    });

    async function ids(q: PgIndexQuery, r: ReturnType<typeof req>): Promise<string[]> {
      return (await q.searchCandidates(r)).map((h) => h.ref.id);
    }

    it("returns a row whose identifier matches only lexically with hybrid on, and omits it with hybrid off", async () => {
      // Dense limit 1: the nearer decoy fills it, so the lexical-only row
      // cannot come from the dense arm.
      await insertChunk({
        tenantId: tenantA, documentId: docA, content: "unrelated decoy prose", embeddingSeed: 9000, sensitivity: "public",
      });
      const target = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `config key ${TOKEN} controls retries`, embeddingSeed: 100, sensitivity: "public",
      });

      expect(await ids(dense, req({ limit: 1 }))).not.toContain(target);
      const hits = await hybrid.searchCandidates(req({ limit: 5 }));
      expect(hits.map((h) => h.ref.id)).toContain(target);
      const hit = hits.find((h) => h.ref.id === target)!;
      expect(hit.baseScore).toBeGreaterThan(0);
      expect(hit.baseScore).toBeLessThanOrEqual(1);
      expect(hit.factContext).not.toBeNull();
    });

    it("lexical arm: a restricted chunk is invisible to a public caller and visible to a confidential one", async () => {
      const token = `restrictedtok${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const chunk = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `secret ${token}`, embeddingSeed: 101, sensitivity: "restricted",
      });

      expect(await ids(hybrid, req({ queryText: token, limit: 1, vector: fixtureEmbedding(9000) }))).not.toContain(chunk);
      expect(await ids(hybrid, req({ queryText: token, accessLevel: "confidential" }))).toContain(chunk);
    });

    it("lexical arm: a superseded fact is excluded unless includeSuperseded", async () => {
      const token = `supersededtok${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const oldChunk = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `old ${token}`, embeddingSeed: 102, sensitivity: "public",
      });
      const newChunk = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `new ${token}`, embeddingSeed: 103, sensitivity: "public",
      });
      await setupClient.query(
        `INSERT INTO fact_supersessions (tenant_id, superseded_id, superseding_id, detected_by)
         SELECT $1, o.id, n.id, 'in_text'
         FROM fact_context o, fact_context n
         WHERE o.subject_id = $2 AND n.subject_id = $3 AND o.tenant_id = $1 AND n.tenant_id = $1;`,
        [tenantA, oldChunk, newChunk],
      );

      const noSuperseded = await ids(hybrid, req({ queryText: token }));
      expect(noSuperseded).toContain(newChunk);
      expect(noSuperseded).not.toContain(oldChunk);
      expect(await ids(hybrid, req({ queryText: token, includeSuperseded: true }))).toContain(oldChunk);
    });

    it("lexical arm: an expired fact is excluded unless includeExpired", async () => {
      const token = `expiredtok${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const chunk = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `lapsed ${token}`, embeddingSeed: 104, sensitivity: "public",
        effectiveFrom: "2020-01-01T00:00:00Z", effectiveUntil: "2021-01-01T00:00:00Z",
      });

      expect(await ids(hybrid, req({ queryText: token }))).not.toContain(chunk);
      expect(await ids(hybrid, req({ queryText: token, includeExpired: true }))).toContain(chunk);
    });

    it("lexical arm: includePastExpired admits a past-expired chunk but never a not-yet-effective one", async () => {
      // Pins the shared-temporal-predicate invariant: the lexical SQL must
      // carry the same $10/$11 widening semantics as the dense SQL, so a
      // future edit giving it its own temporal fragment fails here.
      const token = `pastexpiredtok${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const past = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `lapsed ${token}`, embeddingSeed: 110, sensitivity: "public",
        effectiveFrom: "2020-01-01T00:00:00Z", effectiveUntil: "2021-01-01T00:00:00Z",
      });
      const future = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `upcoming ${token}`, embeddingSeed: 111, sensitivity: "public",
        effectiveFrom: "2030-01-01T00:00:00Z", effectiveUntil: "2031-01-01T00:00:00Z",
      });

      const withoutWidening = await ids(hybrid, req({ queryText: token }));
      expect(withoutWidening).not.toContain(past);
      expect(withoutWidening).not.toContain(future);

      const widened = await ids(hybrid, req({ queryText: token, includePastExpired: true }));
      expect(widened).toContain(past);
      expect(widened).not.toContain(future);
    });

    it("lexical arm: an annual recurring window admits an in-season chunk and hides an out-of-season one", async () => {
      // ASOF is 2026-06-01: a Jan-Dec window of any year contains it, a
      // Nov-Dec window does not.
      const token = `recurringtok${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const inSeason = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `summer ${token}`, embeddingSeed: 112, sensitivity: "public",
        effectiveFrom: "2020-05-01T00:00:00Z", effectiveUntil: "2020-07-31T00:00:00Z", recurrence: "annual",
      });
      const outOfSeason = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `winter ${token}`, embeddingSeed: 113, sensitivity: "public",
        effectiveFrom: "2020-11-01T00:00:00Z", effectiveUntil: "2020-12-31T00:00:00Z", recurrence: "annual",
      });

      const got = await ids(hybrid, req({ queryText: token }));
      expect(got).toContain(inSeason);
      expect(got).not.toContain(outOfSeason);
    });

    it("lexical arm: another tenant's chunk matching the same term is never returned", async () => {
      const token = `crosstenanttok${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const own = await insertChunk({
        tenantId: tenantA, documentId: docA, content: `mine ${token}`, embeddingSeed: 105, sensitivity: "public",
      });
      const foreign = await insertChunk({
        tenantId: tenantB, documentId: docB, content: `theirs ${token}`, embeddingSeed: 106, sensitivity: "public",
      });

      const got = await ids(hybrid, req({ queryText: token }));
      expect(got).toContain(own);
      expect(got).not.toContain(foreign);
    });

    it("lexical arm also reaches propositions", async () => {
      const token = `proptok${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const parent = await insertChunk({
        tenantId: tenantA, documentId: docA, content: "parent chunk text", embeddingSeed: 107, sensitivity: "public",
      });
      const prop = await insertProposition({
        tenantId: tenantA, chunkId: parent, documentId: docA, content: `atomic fact ${token}`, embeddingSeed: 108, sensitivity: "public",
      });

      const hits = await hybrid.searchCandidates(req({ queryText: token }));
      expect(hits.find((h) => h.ref.id === prop)?.ref.type).toBe("proposition");
    });

    it("an explicit hybridRetrieval:false option takes the same dense path as no options object at all", async () => {
      // NOT a pre-change equivalence proof — both sides run the current dense
      // path. The refactor's equivalence (shared SQL fragments interpolated
      // into SEARCH_CANDIDATES_SQL) is covered by the dense hard-filter cases
      // elsewhere in this file, which all exercise that same constant.
      const baseline = await dense.searchCandidates(req({ queryText: "unrelated decoy prose", vector: fixtureEmbedding(9000), limit: 10 }));
      const explicitOff = await new PgIndexQuery(pools, tenantResolver, poisonedGraphStore(), true, {
        hybridRetrieval: false,
      }).searchCandidates(req({ queryText: "unrelated decoy prose", vector: fixtureEmbedding(9000), limit: 10 }));

      expect(explicitOff).toEqual(baseline);
      // Dense baseScore is cosine similarity: strictly descending, as before.
      const scores = baseline.map((h) => h.baseScore);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    });

    it("a stopword-only query yields the dense order without error and reports outcome empty", async () => {
      const outcomes: string[] = [];
      const withCallback = new PgIndexQuery(pools, tenantResolver, poisonedGraphStore(), true, {
        hybridRetrieval: true,
        onLexicalArmOutcome: (o) => outcomes.push(o),
      });
      const request = req({ queryText: "the and of", vector: fixtureEmbedding(9000), limit: 10 });

      const denseIds = (await dense.searchCandidates(request)).map((h) => h.ref.id);
      const hybridIds = (await withCallback.searchCandidates(request)).map((h) => h.ref.id);

      expect(hybridIds).toEqual(denseIds);
      expect(outcomes).toEqual(["empty"]);
    });
    // R-7: a summary has no `fts` column, so it can never have a lexical rank;
    // with hybrid on it must still arrive via the dense arm with a finite score.
    it("keeps a summary candidate (no lexical rank) with a finite score when hybrid is on", async () => {
      const summaryId = await insertSummary({
        tenantId: tenantA, content: "hybrid summary", embeddingSeed: 9000, sensitivity: "public",
      });
      const hits = await hybrid.searchCandidates(req({ sourceTypes: ["chunk", "proposition", "summary"], limit: 50 }));
      const hit = hits.find((h) => h.ref.id === summaryId);
      expect(hit).toBeDefined();
      expect(Number.isFinite(hit!.baseScore)).toBe(true);
    });

  });

  // plan-container-indexing-policy.md Phase 5: the document stamp
  // (`documents.llm_enrichment`) rides every read DTO so query-time synthesis
  // can drop flagged sources. A derived artifact carries the MOST RESTRICTIVE
  // stamp of its members; unresolvable members fail closed.
  describe("container-policy stamp on the read path (Phase 5)", () => {
    const tenantId = randomUUID();
    let openDoc: string;
    let flaggedDoc: string;

    const search = (seed: number, sourceTypes: Array<"chunk" | "proposition" | "summary">) =>
      indexQuery.searchCandidates({
        viewer: null, viewerGroups: [],
        tenantId,
        vector: fixtureEmbedding(seed),
        queryText: "",
        sourceTypes,
        accessLevel: "confidential",
        asOf: ASOF,
        includeSuperseded: false,
        includeExpired: false,
        limit: 50,
      });
    const stampOf = (hits: Awaited<ReturnType<typeof search>>, id: string) => hits.find((hit) => hit.ref.id === id)?.llmEnrichment;

    beforeAll(async () => {
      openDoc = await insertDocument(tenantId, `stamp-open-${randomUUID()}`);
      flaggedDoc = await insertDocument(tenantId, `stamp-flagged-${randomUUID()}`);
      await setupClient.query("UPDATE documents SET llm_enrichment = false WHERE id = $1", [flaggedDoc]);
    });

    it("stamps chunk candidates and chunk detail from their document", async () => {
      const open = await insertChunk({ tenantId, documentId: openDoc, content: "open", embeddingSeed: 8100, sensitivity: "public" });
      const flagged = await insertChunk({ tenantId, documentId: flaggedDoc, content: "flagged", embeddingSeed: 8101, sensitivity: "public" });

      const hits = await search(8100, ["chunk"]);
      expect(stampOf(hits, open)).toBe(true);
      expect(stampOf(hits, flagged)).toBe(false);

      const detailArgs = { tenantId, accessLevel: "confidential" as const, asOf: ASOF, includeSuperseded: false, includeExpired: false };
      expect((await indexQuery.getDetail({ viewer: null, viewerGroups: [], ...detailArgs, ref: { type: "chunk", id: open } }))).toMatchObject({ llmEnrichment: true });
      expect((await indexQuery.getDetail({ viewer: null, viewerGroups: [], ...detailArgs, ref: { type: "chunk", id: flagged } }))).toMatchObject({ llmEnrichment: false });
    });

    it("stamps proposition candidates and detail from the proposition's own document", async () => {
      const parent = await insertChunk({ tenantId, documentId: openDoc, content: "parent", embeddingSeed: 8110, sensitivity: "public" });
      const open = await insertProposition({ tenantId, chunkId: parent, documentId: openDoc, content: "p open", embeddingSeed: 8111, sensitivity: "public" });
      const flagged = await insertProposition({ tenantId, chunkId: parent, documentId: flaggedDoc, content: "p flagged", embeddingSeed: 8112, sensitivity: "public" });

      const hits = await search(8111, ["proposition"]);
      expect(stampOf(hits, open)).toBe(true);
      expect(stampOf(hits, flagged)).toBe(false);

      const detailArgs = { tenantId, accessLevel: "confidential" as const, asOf: ASOF, includeSuperseded: false, includeExpired: false };
      expect((await indexQuery.getDetail({ viewer: null, viewerGroups: [], ...detailArgs, ref: { type: "proposition", id: flagged } }))).toMatchObject({ llmEnrichment: false });
    });

    it("stamps a document detail from documents.llm_enrichment", async () => {
      await insertChunk({ tenantId, documentId: openDoc, content: "doc chunk a", embeddingSeed: 8120, sensitivity: "public" });
      await insertChunk({ tenantId, documentId: flaggedDoc, content: "doc chunk b", embeddingSeed: 8121, sensitivity: "public" });
      const detailArgs = { tenantId, accessLevel: "confidential" as const, asOf: ASOF, includeSuperseded: false, includeExpired: false };
      expect(await indexQuery.getDetail({ viewer: null, viewerGroups: [], ...detailArgs, ref: { type: "document", id: openDoc } })).toMatchObject({ llmEnrichment: true });
      expect(await indexQuery.getDetail({ viewer: null, viewerGroups: [], ...detailArgs, ref: { type: "document", id: flaggedDoc } })).toMatchObject({ llmEnrichment: false });
    });

    it("a summary carries the most restrictive stamp of its member chunks, and fails closed on unresolved members", async () => {
      const a = await insertChunk({ tenantId, documentId: openDoc, content: "m a", embeddingSeed: 8130, sensitivity: "public" });
      const b = await insertChunk({ tenantId, documentId: openDoc, content: "m b", embeddingSeed: 8131, sensitivity: "public" });
      const flagged = await insertChunk({ tenantId, documentId: flaggedDoc, content: "m f", embeddingSeed: 8132, sensitivity: "public" });

      const allOpen = await insertSummary({ tenantId, content: "s open", embeddingSeed: 8133, sensitivity: "public", chunkIds: [a, b] });
      const mixed = await insertSummary({ tenantId, content: "s mixed", embeddingSeed: 8134, sensitivity: "public", chunkIds: [a, flagged] });
      const empty = await insertSummary({ tenantId, content: "s empty", embeddingSeed: 8135, sensitivity: "public", chunkIds: [] });
      const dangling = await insertSummary({ tenantId, content: "s dangling", embeddingSeed: 8136, sensitivity: "public", chunkIds: [a, randomUUID()] });

      const hits = await search(8133, ["summary"]);
      expect(stampOf(hits, allOpen)).toBe(true);
      expect(stampOf(hits, mixed)).toBe(false);
      expect(stampOf(hits, empty)).toBe(false);
      expect(stampOf(hits, dangling)).toBe(false);

      const detail = (id: string) => indexQuery.getAggregateDetail({ viewer: null, viewerGroups: [], tenantId, ref: { type: "summary", id }, accessLevel: "confidential" });
      expect(await detail(allOpen)).toMatchObject({ llmEnrichment: true });
      expect(await detail(mixed)).toMatchObject({ llmEnrichment: false });
      expect(await detail(dangling)).toMatchObject({ llmEnrichment: false });
    });

    it("sees a stamp flip immediately (no caching): flipping the document off flips its chunk's stamp", async () => {
      const doc = await insertDocument(tenantId, `stamp-flip-${randomUUID()}`);
      const chunk = await insertChunk({ tenantId, documentId: doc, content: "flip", embeddingSeed: 8140, sensitivity: "public" });
      expect(stampOf(await search(8140, ["chunk"]), chunk)).toBe(true);
      await setupClient.query("UPDATE documents SET llm_enrichment = false WHERE id = $1", [doc]);
      expect(stampOf(await search(8140, ["chunk"]), chunk)).toBe(false);
    });
  });

  // spec-shared-memory.md R5/R8, findings 1 and 10: person B cannot find, fetch, list, count or reach by related
  // person A's private note; a null viewer reads org rows only. Real SQL, real rows, two owners.
  describe("viewer visibility (private / org, two owners)", () => {
    const tenant = randomUUID();
    const A = "user:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const B = "user:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const TOKEN = "zebrafishquux";
    const hybrid = new PgIndexQuery(pools, tenantResolver, poisonedGraphStore(), true, { hybridRetrieval: true });
    const ids = {} as Record<"org" | "a" | "b", { doc: string; chunk: string; prop: string }>;
    let entityId: string;
    let summaryId: string;

    const request = (viewer: string | null, over: Partial<Parameters<PgIndexQuery["searchCandidates"]>[0]> = {}) => ({
      tenantId: tenant,
      viewer,
      vector: fixtureEmbedding(5),
      queryText: TOKEN,
      sourceTypes: ["chunk" as const, "proposition" as const],
      accessLevel: "public" as const,
      asOf: "2026-06-01T00:00:00Z",
      includeSuperseded: false,
      includeExpired: false,
      limit: 50,
      viewerGroups: [],
      ...over,
    });
    const detail = (viewer: string | null, type: "document" | "chunk" | "proposition", id: string) =>
      indexQuery.getDetail({ tenantId: tenant, viewer, viewerGroups: [], ref: { type, id }, accessLevel: "public", asOf: "2026-06-01T00:00:00Z", includeSuperseded: false, includeExpired: false });

    beforeAll(async () => {
      for (const [key, owner] of [["org", undefined], ["a", A], ["b", B]] as const) {
        const doc = await insertDocument(tenant, `viewer-${key}`, owner);
        const chunk = await insertChunk({ tenantId: tenant, documentId: doc, content: `${TOKEN} chunk ${key}`, embeddingSeed: 5, sensitivity: "public" });
        const prop = await insertProposition({ tenantId: tenant, chunkId: chunk, documentId: doc, content: `${TOKEN} fact ${key}`, embeddingSeed: 5, sensitivity: "public" });
        ids[key] = { doc, chunk, prop };
      }
      entityId = await insertEntity({ tenantId: tenant, type: "concept", name: `viewer-entity-${randomUUID()}` });
      await insertLink({ tenantId: tenant, fromType: "chunk", fromId: ids.a.chunk, toType: "entity", toId: entityId, rel: "mentions" });
      summaryId = await insertSummary({ tenantId: tenant, content: "summary", embeddingSeed: 5, sensitivity: "public", chunkIds: [ids.org.chunk, ids.a.chunk] });
    });

    const refIds = (hits: Array<{ ref: { id: string } }>) => hits.map((h) => h.ref.id).sort();
    const visible = (...keys: Array<"org" | "a" | "b">) => keys.flatMap((k) => [ids[k].chunk, ids[k].prop]).sort();

    it.each([
      ["owner A", A, ["org", "a"]],
      ["owner B", B, ["org", "b"]],
      ["no viewer", null, ["org"]],
      ["a stranger", "user:cccccccc-cccc-cccc-cccc-cccccccccccc", ["org"]],
    ] as const)("dense arm, %s sees exactly the org rows plus their own", async (_n, viewer, keys) => {
      expect(refIds(await indexQuery.searchCandidates(request(viewer)))).toEqual(visible(...keys));
    });

    it.each([
      ["owner A", A, ["org", "a"]],
      ["no viewer", null, ["org"]],
    ] as const)("hybrid (dense + lexical) arms, %s", async (_n, viewer, keys) => {
      expect(refIds(await hybrid.searchCandidates(request(viewer)))).toEqual(visible(...keys));
    });

    it("the lexical arm alone never surfaces the other owner's note (vector far from every row)", async () => {
      const far = request(B, { vector: fixtureEmbedding(9999), limit: 1 });
      const hits = await hybrid.searchCandidates(far);
      expect(hits.map((h) => h.ref.id)).not.toContain(ids.a.chunk);
      expect(hits.map((h) => h.ref.id)).not.toContain(ids.a.prop);
    });

    it("getDetail: a guessed private ref is null for everyone but its owner, identical to an absent id", async () => {
      for (const type of ["document", "chunk", "proposition"] as const) {
        const key = type === "document" ? "doc" : type === "chunk" ? "chunk" : "prop";
        expect(await detail(A, type, ids.a[key])).not.toBeNull();
        expect(await detail(B, type, ids.a[key])).toBeNull();
        expect(await detail(null, type, ids.a[key])).toBeNull();
        expect(await detail(B, type, randomUUID())).toBeNull();
        expect(await detail(null, type, ids.org[key])).not.toBeNull();
      }
    });

    it("getAggregateDetail lists only member chunks the viewer may read", async () => {
      const members = async (viewer: string | null) =>
        (await indexQuery.getAggregateDetail({ tenantId: tenant, viewer, viewerGroups: [], ref: { type: "summary", id: summaryId }, accessLevel: "public" }))?.memberRefs.map((m) => m.id).sort();
      expect(await members(null)).toEqual([ids.org.chunk]);
      expect(await members(B)).toEqual([ids.org.chunk]);
      expect(await members(A)).toEqual([ids.org.chunk, ids.a.chunk].sort());
    });

    it("relatedEntitiesFor with a guessed private chunk ref returns nothing for another viewer", async () => {
      const related = (viewer: string | null) =>
        indexQuery.relatedEntitiesFor({ tenantId: tenant, viewer, viewerGroups: [], refs: [{ type: "chunk", id: ids.a.chunk }], accessLevel: "public" });
      const entitiesOf = async (viewer: string | null) => Object.values(await related(viewer)).flat().map((e) => e.entity.id);
      expect(await entitiesOf(A)).toEqual([entityId]);
      expect(await entitiesOf(B)).toEqual([]);
      expect(await entitiesOf(null)).toEqual([]);
    });

    it("listDocuments (wiki inventory) is viewer-filtered, and a null viewer lists org only", async () => {
      const list = async (viewer: string | null) =>
        (await indexQuery.listDocuments({ tenantId: tenant, viewer, viewerGroups: [], accessLevel: "public", asOf: "2026-06-01T00:00:00Z", limit: 50 })).items.map((d) => d.id).sort();
      expect(await list(null)).toEqual([ids.org.doc]);
      expect(await list(A)).toEqual([ids.org.doc, ids.a.doc].sort());
      expect(await list(B)).toEqual([ids.org.doc, ids.b.doc].sort());
    });
  });

  describe("group visibility (plan-memory-groups.md G2): the predicate on every read arm, against real Postgres", () => {
    const GX = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const GY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const OWNER = "user:author";
    const MEMBER = "user:member";
    const OUTSIDER = "user:outsider";
    let tenantId: string;
    let docX: string; let chunkX: string; let docY: string; let chunkY: string; let docOrg: string;

    async function groupDoc(sourceId: string, groupId: string, owner: string | null): Promise<string> {
      const { rows } = await setupClient.query<{ id: string }>(
        `INSERT INTO documents (tenant_id, source, source_id, content, visibility, owner_subject, group_id)
         VALUES ($1, 'agent-notes', $2, 'group doc', 'group', $3, $4) RETURNING id;`,
        [tenantId, sourceId, owner, groupId],
      );
      return rows[0]!.id;
    }

    beforeAll(async () => {
      tenantId = randomUUID();
      docX = await groupDoc(`agent-notes:${tenantId}/gx`, GX, OWNER);
      chunkX = await insertChunk({ tenantId, documentId: docX, content: "groupneedle alpha", embeddingSeed: 1, sensitivity: "public" });
      docY = await groupDoc(`agent-notes:${tenantId}/gy`, GY, "user:other");
      chunkY = await insertChunk({ tenantId, documentId: docY, content: "groupneedle beta", embeddingSeed: 2, sensitivity: "public" });
      docOrg = await insertDocument(tenantId, "org-doc");
      await insertChunk({ tenantId, documentId: docOrg, content: "groupneedle org", embeddingSeed: 3, sensitivity: "public" });
    });

    const q = (viewer: string | null, viewerGroups: string[]) => ({ tenantId, viewer, viewerGroups, accessLevel: "confidential" as const, asOf: ASOF });

    it("rejects a group row without a group id, a group id on a non-group row, and an unknown visibility (CHECKs)", async () => {
      const ins = (vis: string, group: string | null, owner: string | null) =>
        setupClient.query("INSERT INTO documents (tenant_id, source, source_id, content, visibility, owner_subject, group_id) VALUES ($1,'s',$2,'x',$3,$4,$5)", [tenantId, randomUUID(), vis, owner, group]);
      await expect(ins("group", null, "user:a")).rejects.toThrow();
      await expect(ins("org", GX, null)).rejects.toThrow();
      await expect(ins("private", GX, "user:a")).rejects.toThrow();
      await expect(ins("team", null, null)).rejects.toThrow();
      await expect(ins("group", GX, null)).resolves.toBeDefined(); // an ownerless group belief is allowed (D6)
    });

    it("listDocuments: a member of GX sees the GX document; an outsider, a no-groups member and a viewer-less read do not; GY is invisible to a GX-only member", async () => {
      const ids = async (v: string | null, g: string[]) => (await indexQuery.listDocuments({ ...q(v, g), limit: 100 })).items.map((i) => i.id);
      expect(await ids(MEMBER, [GX])).toEqual(expect.arrayContaining([docX, docOrg]));
      expect(await ids(MEMBER, [GX])).not.toContain(docY);
      expect(await ids(MEMBER, [GX, GY])).toEqual(expect.arrayContaining([docX, docY]));
      for (const [v, g] of [[OUTSIDER, []], [MEMBER, []], [null, [GX]], [MEMBER, [randomUUID()]]] as const) {
        const got = await ids(v, [...g]);
        expect(got).not.toContain(docX);
        expect(got).not.toContain(docY);
      }
      expect(await ids(OWNER, [])).toContain(docX); // the author reads their own note with no group at all
    });

    it("searchCandidates (dense and lexical): the same truth table", async () => {
      const refs = async (v: string | null, g: string[], hybrid: boolean) => {
        const iq = hybrid ? new PgIndexQuery(pools, tenantResolver, poisonedGraphStore(), true, { hybridRetrieval: true }) : indexQuery;
        const out = await iq.searchCandidates({ ...q(v, g), accessLevel: "internal", vector: fixtureEmbedding(1), queryText: "groupneedle", sourceTypes: ["chunk"], includeSuperseded: false, includeExpired: false, limit: 50 });
        return out.map((c) => c.ref.id);
      };
      for (const hybrid of [false, true]) {
        expect(await refs(MEMBER, [GX], hybrid)).toContain(chunkX);
        expect(await refs(MEMBER, [GX], hybrid)).not.toContain(chunkY);
        expect(await refs(OUTSIDER, [], hybrid)).not.toContain(chunkX);
        expect(await refs(null, [GX], hybrid)).not.toContain(chunkX);
      }
    });

    it("getDetail: a hidden group chunk or document answers exactly like an absent ref (null)", async () => {
      const detail = (v: string | null, g: string[], ref: { type: "chunk" | "document"; id: string }) => indexQuery.getDetail({ ...q(v, g), ref, includeSuperseded: false, includeExpired: true });
      expect(await detail(MEMBER, [GX], { type: "chunk", id: chunkX })).not.toBeNull();
      expect(await detail(MEMBER, [GX], { type: "document", id: docX })).not.toBeNull();
      for (const ref of [{ type: "chunk" as const, id: chunkX }, { type: "document" as const, id: docX }]) {
        expect(await detail(OUTSIDER, [], ref)).toBeNull();
        expect(await detail(MEMBER, [GY], ref)).toBeNull();
      }
      expect(await detail(OUTSIDER, [], { type: "chunk", id: randomUUID() })).toBeNull();
    });

    it("relatedEntitiesFor: no edge hangs off a hidden group chunk", async () => {
      const ent = await setupClient.query<{ id: string }>("INSERT INTO entities (tenant_id, type, name, metadata) VALUES ($1, 'concept', 'grp-ent', '{}'::jsonb) RETURNING id", [tenantId]);
      const link = await setupClient.query<{ id: string }>("INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel, weight) VALUES ($1, 'chunk', $2, 'entity', $3, 'mentions', 1) RETURNING id", [tenantId, chunkX, ent.rows[0]!.id]);
      await setupClient.query("INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at) VALUES ($1, 'link', $2, 'public', '2026-01-01T00:00:00Z')", [tenantId, link.rows[0]!.id]);
      const rel = (v: string | null, g: string[]) => indexQuery.relatedEntitiesFor({ tenantId, viewer: v, viewerGroups: g, refs: [{ type: "chunk", id: chunkX }], accessLevel: "confidential" });
      expect((await rel(MEMBER, [GX]))[chunkX]?.length).toBe(1);
      expect((await rel(OUTSIDER, []))[chunkX] ?? []).toEqual([]);
      expect((await rel(MEMBER, [GY]))[chunkX] ?? []).toEqual([]);
    });

    it("PgDocumentCatalog count/exists/find/findContent/list and countByVisibility", async () => {
      const catalog = new PgDocumentCatalog(pools, tenantResolver);
      const sid = `agent-notes:${tenantId}/gx`;
      expect(await catalog.exists(tenantId, "agent-notes", sid, MEMBER, [GX])).toBe(true);
      expect(await catalog.exists(tenantId, "agent-notes", sid, OUTSIDER, [])).toBe(false);
      expect(await catalog.exists(tenantId, "agent-notes", sid, MEMBER, [GY])).toBe(false);
      expect(await catalog.find(tenantId, "agent-notes", sid, OUTSIDER, [])).toBeNull();
      expect(await catalog.findContent(tenantId, "agent-notes", sid, OUTSIDER, [])).toBeNull();
      expect((await catalog.find(tenantId, "agent-notes", sid, MEMBER, [GX]))?.groupId).toBe(GX);
      expect(await catalog.count(tenantId, "agent-notes", MEMBER, [GX])).toBe(1); // only gx: gy is another group, the CHECK test row is source 's'
      const listed = async (v: string | null, g: string[]) => (await catalog.list(tenantId, "agent-notes", { viewer: v, viewerGroups: g, order: "newest", limit: 50 })).items.map((i) => i.sourceId);
      expect(await listed(MEMBER, [GX])).toEqual([sid]);
      expect(await listed(OUTSIDER, [])).toEqual([]);
      const byVis = await catalog.countByVisibility(tenantId, "agent-notes");
      expect(byVis).toEqual({ org: 0, private: 0, group: 2 }); // tenant-wide, independent of any viewer
    });

    it("PgHitSourceLookup: a hidden group chunk is absent from the answer for a non-member", async () => {
      const lookup = new PgHitSourceLookup(pools, tenantResolver);
      const refs = [{ type: "chunk" as const, id: chunkX }];
      expect((await lookup.lookup({ tenantId, viewer: MEMBER, viewerGroups: [GX], refs })).map((r) => r.ref.id)).toEqual([chunkX]);
      expect(await lookup.lookup({ tenantId, viewer: OUTSIDER, viewerGroups: [], refs })).toEqual([]);
      expect(await lookup.lookup({ tenantId, viewer: null, viewerGroups: [GX], refs })).toEqual([]);
    });

    it("a malformed group id is dropped at the bound parameter and never reaches the uuid cast", async () => {
      const got = (await indexQuery.listDocuments({ ...q(MEMBER, ["not-a-uuid", `${GX}'; DROP TABLE documents; --`]), limit: 100 })).items.map((i) => i.id);
      expect(got).not.toContain(docX);
      expect((await setupClient.query("SELECT count(*)::int AS n FROM documents")).rows[0].n).toBeGreaterThan(0);
    });
  });

});
