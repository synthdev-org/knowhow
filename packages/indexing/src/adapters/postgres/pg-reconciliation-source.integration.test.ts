// The per-adapter integration suite for `PgReconciliationSource`
// (spec-reconciliation.md, decided/implemented; docs/rules/rule-testing.md
// rule 7 — real dependency only, never a mock). Connects to the actual
// compose Postgres container and applies indexing/'s OWN real migration
// files verbatim, same convention as postgres-adapters.integration.test.ts
// and pg-index-query.integration.test.ts (this module's own sibling
// integration suites) — a NEW file rather than a new describe block inside
// either of those (both already exceed a thousand lines; ReconciliationSource
// needs its own beforeAll/migrations/disposable-role setup anyway, the same
// reason pg-index-query.integration.test.ts is its own file rather than a
// describe block bolted onto postgres-adapters.integration.test.ts).
//
// `ConflictAdmin`'s own write paths (dismissConflict/revertResolution) get
// their OWN sibling file, pg-conflict-admin.integration.test.ts — mirrors
// this package's existing unit-test split (pg-reconciliation-source.test.ts /
// pg-conflict-admin.test.ts already exist as two separate files; architecture
// rule 14, "a background job and a human admin action are different consumer
// relationships" — ports.ts's own header comment on why the two ports are
// separate in the first place). This file DOES also construct a
// `PgConflictAdmin` for the PHASE 1 acceptance case below, since that
// criterion spans both ports (an empty `listConflicts` page after read-only
// operations) — a light cross-reference, not a duplication of
// pg-conflict-admin.integration.test.ts's own write-path coverage.
//
// Proves, per spec-reconciliation.md's acceptance criteria:
//   1. PHASE 1 read-only acceptance (criterion 1): `listFactIds`/
//      `findConflictCandidates`/`getFactWithContent` return correct data,
//      `ConflictAdmin.listConflicts` returns an empty page, and NONE of this
//      writes to `fact_supersessions`/`fact_context`/`fact_conflicts` — proven
//      by an explicit before/after row-count comparison, not merely "no error
//      was thrown".
//   2. `recordSupersession` writes a real `fact_supersessions` edge with
//      `detected_by = 'reconciliation'` AND a `fact_conflicts` row
//      (disposition = 'supersede').
//   3. `narrowFactScope` updates `fact_context.scopes`, logs a paired
//      `fact_conflicts` row (disposition = 'split_scope', previous_scopes =
//      the pre-narrowing snapshot) via the widened `peerFactId` parameter
//      (domain/ports.ts, added 2026-08-06 final verification pass — see that
//      file's own comment), REJECTS a widening request leaving both scopes
//      and the conflicts table unchanged (acceptance criterion 5), and
//      round-trips through a real `ConflictAdmin.revertResolution` call
//      (acceptance criterion 11) — proving the full automated
//      narrow-then-revert path, not just `revertResolution`'s own logic
//      against a manually-seeded row (that logic-only coverage lives in
//      pg-conflict-admin.integration.test.ts's sibling test).
//   4. `flagConflict` writes an unresolved `fact_conflicts` row and is
//      idempotent on repeat calls for the same pair (regardless of argument
//      order — the adapter's `LEAST`/`GREATEST` canonical ordering).
//   5. MANDATORY cross-tenant RLS case for `fact_conflicts` (tenancy's
//      Phase-1 template, reused verbatim, same pattern
//      postgres-adapters.integration.test.ts's own
//      "propositions/fact_supersessions cross-tenant RLS" describe block
//      already applies to its own tables).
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

import type { ChunkDetail, DocumentWrite } from "../../domain/dtos.js";
import type { GraphStore } from "../../domain/ports.js";
import { PgConflictAdmin } from "./pg-conflict-admin.js";
import { PgDocumentStore } from "./pg-document-store.js";
import { PgIndexQuery } from "./pg-index-query.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { PgReconciliationSource } from "./pg-reconciliation-source.js";

// Depth > 1 delegates to GraphStore — never exercised by this suite's own
// read-path retrievability test below (a plain chunk `getDetail` call never
// reaches it). Throws if ever invoked, same "poisoned fake" convention
// pg-index-query.integration.test.ts's own suite uses for the identical
// reason.
function poisonedGraphStore(): GraphStore {
  return {
    upsertEntities: () => {
      throw new Error("upsertEntities should never be called by this suite");
    },
    detectCommunities: () => {
      throw new Error("detectCommunities should never be called by this suite");
    },
    traverse: () => {
      throw new Error("traverse (depth > 1) is covered by adapters' own integration suite, not this one");
    },
  };
}

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_documents.sql",
  "migrations/0002_create_chunks.sql",
  "migrations/0003_create_embeddings.sql",
  "migrations/0004_create_fact_context.sql",
  "migrations/0005_create_propositions.sql",
  "migrations/0006_create_fact_supersessions.sql",
  // Phase 5: PgIndexQuery's stamp lookup statement names `summaries`.
  "migrations/0007_create_summaries.sql",
  "migrations/0012_create_fact_conflicts.sql",
  "migrations/0013_add_fact_conflicts_narrowed_fact_id.sql",
  "migrations/0014_add_fact_context_recurrence.sql",
  "migrations/0015_add_fact_context_components.sql",
  "migrations/0020_add_document_ingest_fingerprint.sql",
  "migrations/0021_create_container_indexing_policy.sql",
  "migrations/0022_create_tenant_indexing_default.sql",
  "migrations/0023_add_document_container_policy_stamp.sql", "migrations/0027_documents_visibility.sql", "migrations/0028_documents_expires_at.sql", "migrations/0029_create_memory_costing_settings.sql", "migrations/0030_memory_costing_capture_allowed.sql", "migrations/0031_documents_group_visibility.sql", "migrations/0032_memory_costing_reflect.sql",
].map((p) => path.join(CURRENT_DIR, p));

const ROLE = "indexing_reconciliation_rls_test_role";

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

function fixtureChunk(
  id: string,
  index: number,
  embeddingSeed: number,
  overrides: Partial<DocumentWrite["chunks"][number]["factContext"]> = {},
): DocumentWrite["chunks"][number] {
  return {
    id,
    content: `chunk content ${index} (${id})`,
    chunkIndex: index,
    tokenCount: 10,
    metadata: {},
    embedding: fixtureEmbedding(embeddingSeed),
    embeddingModel: "test-model",
    factContext: {
      scopes: ["global"],
      scopeSource: "inherited",
      assertedAt: "2026-01-01T00:00:00Z",
      trustTier: 2,
      sensitivity: "internal",
      epistemicStatus: "stated",
      components: [],
      ...overrides,
    },
    propositions: [],
  };
}

function fixtureDocument(sourceID: string, chunks: DocumentWrite["chunks"]): DocumentWrite {
  return {
    source: "confluence",
    sourceID,
    sourceUrl: "https://example.com/page",
    title: "A title",
    content: "document content",
    metadata: { format: "markdown" },
    chunks,
  };
}

interface FactConflictCounts {
  factSupersessions: number;
  factContext: number;
  factConflicts: number;
}

describe("indexing/adapters/postgres — PgReconciliationSource against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
  const documentStore = new PgDocumentStore(pools, tenantResolver);
  const reconciliationSource = new PgReconciliationSource(pools, tenantResolver);
  const conflictAdmin = new PgConflictAdmin(pools, tenantResolver);
  const indexQuery = new PgIndexQuery(pools, tenantResolver, poisonedGraphStore());

  async function tableCounts(): Promise<FactConflictCounts> {
    // Sequential, NOT Promise.all — `setupClient` is a single `pg.Client`
    // (one physical connection), not a `Pool`; issuing concurrent queries on
    // one `Client` is unsupported (node-postgres serializes/deprecation-warns
    // on it) and would race with the RLS-scoped `BEGIN`/`SET LOCAL`/`COMMIT`
    // blocks other tests in this suite run on the very same client.
    const sup = await setupClient.query<{ count: string }>("SELECT count(*)::text AS count FROM fact_supersessions;");
    const fc = await setupClient.query<{ count: string }>("SELECT count(*)::text AS count FROM fact_context;");
    const conflicts = await setupClient.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM fact_conflicts;",
    );
    return {
      factSupersessions: Number(sup.rows[0]!.count),
      factContext: Number(fc.rows[0]!.count),
      factConflicts: Number(conflicts.rows[0]!.count),
    };
  }

  async function ingestTwoChunks(
    tenantID: string,
    seedA: number,
    seedB: number,
    overridesA: Partial<DocumentWrite["chunks"][number]["factContext"]> = {},
    overridesB: Partial<DocumentWrite["chunks"][number]["factContext"]> = {},
  ): Promise<{ chunkAId: string; chunkBId: string; factAId: string; factBId: string }> {
    const chunkAId = randomUUID();
    const chunkBId = randomUUID();
    const chunkA = fixtureChunk(chunkAId, 0, seedA, overridesA);
    const chunkB = fixtureChunk(chunkBId, 1, seedB, overridesB);
    const sourceID = `doc-${randomUUID()}`;
    await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [chunkA, chunkB]));

    const { rows } = await setupClient.query<{ id: string; subject_id: string }>(
      "SELECT id, subject_id FROM fact_context WHERE subject_id = ANY($1::uuid[]);",
      [[chunkAId, chunkBId]],
    );
    const factAId = rows.find((r) => r.subject_id === chunkAId)!.id;
    const factBId = rows.find((r) => r.subject_id === chunkBId)!.id;
    return { chunkAId, chunkBId, factAId, factBId };
  }

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");

    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS summaries CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");

    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT ON fact_conflicts, fact_context TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS summaries CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
    await pool.end();
  });

  describe("PHASE 1 — read-only acceptance (spec-reconciliation.md acceptance criterion 1)", () => {
    it("listFactIds/findConflictCandidates/getFactWithContent/ConflictAdmin.listConflicts are correct and make ZERO writes", async () => {
      const tenantID = randomUUID();
      const { chunkAId, factAId, factBId } = await ingestTwoChunks(tenantID, 500, 501);

      const countsBefore = await tableCounts();

      const listResult = await reconciliationSource.listFactIds({ tenantId: tenantID, limit: 50 });
      expect(listResult.items).toEqual(expect.arrayContaining([factAId, factBId]));

      const candidates = await reconciliationSource.findConflictCandidates({
        tenantId: tenantID,
        factId: factAId,
        limit: 10,
      });
      expect(candidates.map((c) => c.factId)).toContain(factBId);
      expect(candidates.every((c) => typeof c.similarity === "number")).toBe(true);
      expect(candidates.every((c) => c.fanIn === 0)).toBe(true);

      const factWithContent = await reconciliationSource.getFactWithContent({
        tenantId: tenantID,
        factId: factAId,
      });
      expect(factWithContent).toMatchObject({
        id: factAId,
        content: `chunk content 0 (${chunkAId})`,
        context: { scopes: ["global"], sensitivity: "internal" },
      });

      const conflictsPage = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 50 });
      expect(conflictsPage.items).toEqual([]);

      const countsAfter = await tableCounts();
      expect(countsAfter).toEqual(countsBefore);
    });

    it("getFactWithContent returns null for an absent fact id (never throws)", async () => {
      const tenantID = randomUUID();
      const result = await reconciliationSource.getFactWithContent({ tenantId: tenantID, factId: randomUUID() });
      expect(result).toBeNull();
    });

    it("getFactWithContent maps a fact with no effectiveUntil to context.effectiveUntil === null", async () => {
      const tenantID = randomUUID();
      const { factAId } = await ingestTwoChunks(tenantID, 502, 503);

      const result = await reconciliationSource.getFactWithContent({ tenantId: tenantID, factId: factAId });

      expect(result?.context.effectiveUntil).toBeNull();
    });

    it("getFactWithContent maps an explicit effectiveUntil to its exact ISO timestamp, not null", async () => {
      const tenantID = randomUUID();
      const { factAId } = await ingestTwoChunks(tenantID, 504, 505, {
        effectiveUntil: "2030-01-01T00:00:00.000Z",
      });

      const result = await reconciliationSource.getFactWithContent({ tenantId: tenantID, factId: factAId });

      expect(result?.context.effectiveUntil).toBe("2030-01-01T00:00:00.000Z");
    });
  });

  describe("listFactIds — pagination", () => {
    it("returns no nextCursor when exactly `limit` facts exist (boundary: rows.length === limit, not > limit)", async () => {
      const tenantID = randomUUID();
      await ingestTwoChunks(tenantID, 506, 507);

      const result = await reconciliationSource.listFactIds({ tenantId: tenantID, limit: 2 });

      expect(result.items).toHaveLength(2);
      expect(result.nextCursor).toBeUndefined();
    });

    it("round-trips a nextCursor to fetch the remaining facts across pages, with no overlap or omission", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 508, 509);

      const firstPage = await reconciliationSource.listFactIds({ tenantId: tenantID, limit: 1 });
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();

      const secondPage = await reconciliationSource.listFactIds({
        tenantId: tenantID,
        limit: 1,
        cursor: firstPage.nextCursor,
      });
      expect(secondPage.items).toHaveLength(1);
      expect(secondPage.nextCursor).toBeUndefined();

      expect(new Set([...firstPage.items, ...secondPage.items])).toEqual(new Set([factAId, factBId]));
      expect(firstPage.items[0]).not.toBe(secondPage.items[0]);
    });
  });

  describe("recordSupersession — write path", () => {
    it("writes a fact_supersessions edge with detected_by='reconciliation' AND a fact_conflicts row", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 510, 511);

      await reconciliationSource.recordSupersession({
        tenantId: tenantID,
        supersedingId: factAId,
        supersededId: factBId,
        reasoning: "fact A supersedes fact B per the reconciliation sweep",
      });

      const { rows: edgeRows } = await setupClient.query<{
        superseding_id: string;
        superseded_id: string;
        detected_by: string;
      }>("SELECT superseding_id, superseded_id, detected_by FROM fact_supersessions WHERE superseding_id = $1;", [
        factAId,
      ]);
      expect(edgeRows).toEqual([{ superseding_id: factAId, superseded_id: factBId, detected_by: "reconciliation" }]);

      const { rows: conflictRows } = await setupClient.query<{
        fact_a_id: string;
        fact_b_id: string;
        disposition: string;
        status: string;
        reasoning: string;
      }>(
        "SELECT fact_a_id, fact_b_id, disposition, status, reasoning FROM fact_conflicts WHERE tenant_id = $1 AND (fact_a_id = $2 OR fact_b_id = $2);",
        [tenantID, factAId],
      );
      expect(conflictRows).toHaveLength(1);
      expect(conflictRows[0]).toMatchObject({
        disposition: "supersede",
        status: "active",
        reasoning: "fact A supersedes fact B per the reconciliation sweep",
      });
      // Canonical ordering (migrations/0012's own CHECK) — fact_a_id < fact_b_id regardless of call argument order.
      expect(conflictRows[0]!.fact_a_id < conflictRows[0]!.fact_b_id).toBe(true);
    });

    it("does not duplicate the active fact_conflicts row when called twice for the same pair (acceptance criterion 6 — e.g. a sweep judging both directions of one pair)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 512, 513);

      await reconciliationSource.recordSupersession({
        tenantId: tenantID,
        supersedingId: factAId,
        supersededId: factBId,
        reasoning: "first direction",
      });
      await reconciliationSource.recordSupersession({
        tenantId: tenantID,
        supersedingId: factAId,
        supersededId: factBId,
        reasoning: "second direction, same pair",
      });

      const { rows: conflictRows } = await setupClient.query(
        "SELECT id FROM fact_conflicts WHERE tenant_id = $1 AND (fact_a_id = $2 OR fact_b_id = $2);",
        [tenantID, factAId],
      );
      expect(conflictRows).toHaveLength(1);

      const { rows: edgeRows } = await setupClient.query(
        "SELECT superseding_id FROM fact_supersessions WHERE tenant_id = $1 AND superseding_id = $2;",
        [tenantID, factAId],
      );
      expect(edgeRows).toHaveLength(1); // insertSupersessionEdge's own ON CONFLICT DO NOTHING
    });
  });

  describe("narrowFactScope — write path", () => {
    it("updates fact_context.scopes AND logs a fact_conflicts row (previous_scopes = pre-narrowing snapshot)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(
        tenantID,
        520,
        521,
        { scopes: ["global", "group:eng"] },
        { scopes: ["global"] },
      );

      await reconciliationSource.narrowFactScope({
        tenantId: tenantID,
        factId: factAId,
        peerFactId: factBId,
        newScopes: ["group:eng"],
        reasoning: "narrowing to eng-only",
      });

      const { rows: scopeRows } = await setupClient.query<{ scopes: string[] }>(
        "SELECT scopes FROM fact_context WHERE id = $1;",
        [factAId],
      );
      expect(scopeRows[0]!.scopes).toEqual(["group:eng"]);

      const { rows: conflictRows } = await setupClient.query<{
        fact_a_id: string;
        fact_b_id: string;
        disposition: string;
        status: string;
        previous_scopes: string[];
        reasoning: string;
      }>(
        "SELECT fact_a_id, fact_b_id, disposition, status, previous_scopes, reasoning FROM fact_conflicts WHERE tenant_id = $1 AND (fact_a_id = $2 OR fact_b_id = $2);",
        [tenantID, factAId],
      );
      expect(conflictRows).toHaveLength(1);
      expect(conflictRows[0]).toMatchObject({
        disposition: "split_scope",
        status: "active",
        previous_scopes: ["global", "group:eng"],
        reasoning: "narrowing to eng-only",
      });
      // Canonical ordering (migrations/0012's own CHECK) regardless of call argument order.
      expect(conflictRows[0]!.fact_a_id < conflictRows[0]!.fact_b_id).toBe(true);
    });

    it("rejects a widening request, leaves scopes unchanged, and writes no fact_conflicts row (acceptance criterion 5)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 530, 531, { scopes: ["group:eng"] }, { scopes: ["global"] });

      await expect(
        reconciliationSource.narrowFactScope({
          tenantId: tenantID,
          factId: factAId,
          peerFactId: factBId,
          newScopes: ["global"],
          reasoning: "attempted widening",
        }),
      ).rejects.toThrow();

      const { rows: scopeRows } = await setupClient.query<{ scopes: string[] }>(
        "SELECT scopes FROM fact_context WHERE id = $1;",
        [factAId],
      );
      expect(scopeRows[0]!.scopes).toEqual(["group:eng"]);

      const { rows: conflictRows } = await setupClient.query(
        "SELECT id FROM fact_conflicts WHERE tenant_id = $1 AND (fact_a_id = $2 OR fact_b_id = $2);",
        [tenantID, factAId],
      );
      expect(conflictRows).toHaveLength(0);
    });

    it("both facts remain retrievable via IndexQuery.getDetail, each carrying its own (post-narrowing) scopes, after a split_scope narrowing (acceptance criterion 4)", async () => {
      const tenantID = randomUUID();
      const { chunkAId, chunkBId, factAId, factBId } = await ingestTwoChunks(
        tenantID,
        570,
        571,
        { scopes: ["global", "group:eng"] },
        { scopes: ["global"] },
      );

      await reconciliationSource.narrowFactScope({
        tenantId: tenantID,
        factId: factAId,
        peerFactId: factBId,
        newScopes: ["group:eng"],
        reasoning: "the newer fact only applies outside eng",
      });

      // The NARROWED fact — still retrievable (never silently excluded by
      // the narrowing), and its factContext reflects the NEW, narrower
      // scopes.
      const narrowedDetail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId: tenantID,
        ref: { type: "chunk", id: chunkAId },
        accessLevel: "confidential",
        asOf: new Date().toISOString(),
        includeSuperseded: false,
        includeExpired: false,
      });
      if (narrowedDetail === null || narrowedDetail.ref.type !== "chunk") {
        throw new Error("expected a ChunkDetail for the narrowed fact");
      }
      expect((narrowedDetail as ChunkDetail).factContext?.scopes).toEqual(["group:eng"]);

      // The PEER fact — untouched by the narrowing, still retrievable, still
      // carrying its OWN original scopes (proves the narrowing didn't leak
      // onto the wrong fact).
      const peerDetail = await indexQuery.getDetail({
        viewer: null, viewerGroups: [],
        tenantId: tenantID,
        ref: { type: "chunk", id: chunkBId },
        accessLevel: "confidential",
        asOf: new Date().toISOString(),
        includeSuperseded: false,
        includeExpired: false,
      });
      if (peerDetail === null || peerDetail.ref.type !== "chunk") {
        throw new Error("expected a ChunkDetail for the peer fact");
      }
      expect((peerDetail as ChunkDetail).factContext?.scopes).toEqual(["global"]);
    });

    it("round-trips through ConflictAdmin.revertResolution — the split_scope resolution this method just wrote is fully revertible via the real automated path (Delivery phase 5 / acceptance criterion 11)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(
        tenantID,
        560,
        561,
        { scopes: ["global", "group:eng"] },
        { scopes: ["global"] },
      );

      await reconciliationSource.narrowFactScope({
        tenantId: tenantID,
        factId: factAId,
        peerFactId: factBId,
        newScopes: ["group:eng"],
        reasoning: "narrowing to eng-only",
      });

      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, disposition: "split_scope", limit: 10 });
      expect(items).toHaveLength(1);
      const conflictId = items[0]!.id;

      await conflictAdmin.revertResolution({ tenantId: tenantID, conflictId, note: "narrowing was wrong" });

      const { rows: scopeRows } = await setupClient.query<{ scopes: string[] }>(
        "SELECT scopes FROM fact_context WHERE id = $1;",
        [factAId],
      );
      expect(scopeRows[0]!.scopes.slice().sort()).toEqual(["global", "group:eng"]);

      const { rows: conflictRows } = await setupClient.query<{ status: string }>(
        "SELECT status FROM fact_conflicts WHERE id = $1;",
        [conflictId],
      );
      expect(conflictRows[0]!.status).toBe("reverted");
    });
  });

  describe("flagConflict — write path", () => {
    it("writes an unresolved fact_conflicts row and is idempotent on repeat calls for the same pair", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 540, 541);

      await reconciliationSource.flagConflict({
        tenantId: tenantID,
        factAId,
        factBId,
        reasoning: "first detection",
      });
      // Re-run with arguments REVERSED — proves the LEAST/GREATEST canonical
      // ordering, not just literal-argument-order idempotency.
      await reconciliationSource.flagConflict({
        tenantId: tenantID,
        factAId: factBId,
        factBId: factAId,
        reasoning: "rediscovered on next sweep",
      });

      const { rows } = await setupClient.query<{ status: string; disposition: string }>(
        "SELECT status, disposition FROM fact_conflicts WHERE tenant_id = $1 AND (fact_a_id = $2 OR fact_b_id = $2);",
        [tenantID, factAId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "active", disposition: "unresolved" });
    });

    it("does not re-flag a DISMISSED pair on rediscovery (acceptance criterion 6 — the bug this guard closes)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 542, 543);

      await reconciliationSource.flagConflict({
        tenantId: tenantID,
        factAId,
        factBId,
        reasoning: "first detection",
      });

      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, disposition: "unresolved", limit: 10 });
      expect(items).toHaveLength(1);
      await conflictAdmin.dismissConflict({ tenantId: tenantID, conflictId: items[0]!.id, note: "not a real conflict" });

      // A later sweep rediscovers the SAME pair on unchanged evidence.
      await reconciliationSource.flagConflict({
        tenantId: tenantID,
        factAId,
        factBId,
        reasoning: "rediscovered on a later sweep",
      });

      const { rows } = await setupClient.query<{ status: string }>(
        "SELECT status FROM fact_conflicts WHERE tenant_id = $1 AND (fact_a_id = $2 OR fact_b_id = $2);",
        [tenantID, factAId],
      );
      // Still exactly one row, and it's still dismissed — NOT a second active row.
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("dismissed");
    });
  });

  describe("hasPriorConflictFlag", () => {
    it("returns false with no prior row, true after flagConflict, and false again after dismissal (decision 7 exclusion)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 544, 545);

      await expect(
        reconciliationSource.hasPriorConflictFlag({ tenantId: tenantID, factAId, factBId }),
      ).resolves.toBe(false);

      await reconciliationSource.flagConflict({ tenantId: tenantID, factAId, factBId, reasoning: "detected" });

      // Reversed argument order — proves the canonical-pair lookup, not just
      // literal-argument-order matching.
      await expect(
        reconciliationSource.hasPriorConflictFlag({ tenantId: tenantID, factAId: factBId, factBId: factAId }),
      ).resolves.toBe(true);

      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, disposition: "unresolved", limit: 10 });
      await conflictAdmin.dismissConflict({ tenantId: tenantID, conflictId: items[0]!.id, note: "dismissed" });

      await expect(
        reconciliationSource.hasPriorConflictFlag({ tenantId: tenantID, factAId, factBId }),
      ).resolves.toBe(false);
    });
  });

  describe("fact_conflicts cross-tenant RLS (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      const { factAId: aFact1, factBId: aFact2 } = await ingestTwoChunks(tenantA, 550, 551);
      const { factAId: bFact1, factBId: bFact2 } = await ingestTwoChunks(tenantB, 552, 553);

      await setupClient.query(
        `INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning)
         VALUES ($1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'unresolved', 'active', 'tenant a conflict');`,
        [tenantA, aFact1, aFact2],
      );
      await setupClient.query(
        `INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning)
         VALUES ($1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'unresolved', 'active', 'tenant b conflict');`,
        [tenantB, bFact1, bFact2],
      );

      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ reasoning: string }>(
          "SELECT reasoning FROM fact_conflicts WHERE reasoning IN ('tenant a conflict', 'tenant b conflict');",
        );

        expect(rows).toEqual([{ reasoning: "tenant a conflict" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
