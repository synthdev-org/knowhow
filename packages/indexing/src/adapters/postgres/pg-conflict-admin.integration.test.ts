// The per-adapter integration suite for `PgConflictAdmin`
// (spec-reconciliation.md decision 7, decided/implemented;
// docs/rules/rule-testing.md rule 7 — real dependency only, never a mock).
// Sibling file to pg-reconciliation-source.integration.test.ts (that file's
// own header comment explains the split — mirrors this package's existing
// unit-test split, `pg-reconciliation-source.test.ts` /
// `pg-conflict-admin.test.ts`, and architecture rule 14's "different consumer
// relationships" rationale for keeping the two ports/adapters separate).
//
// Uses the REAL `PgReconciliationSource` (not hand-rolled SQL) to produce the
// `supersede`/`unresolved` `fact_conflicts` rows this suite then acts on via
// `PgConflictAdmin` — an end-to-end setup path, same principle
// pg-index-query.integration.test.ts uses real `PgDocumentStore` writes to
// seed its own read-path fixtures. The `split_scope` case below still seeds
// its `fact_conflicts` row directly via the superuser `setupClient` (rather
// than through `PgReconciliationSource.narrowFactScope`) so this file keeps
// testing `revertResolution`'s OWN logic in isolation from that write path —
// the full real narrow-then-revert round trip (proving `narrowFactScope`
// itself produces a row this method can act on, now that `peerFactId`
// closes the gap a 2026-08-06 final verification pass found — see
// domain/ports.ts's comment on `peerFactId`) is covered by
// pg-reconciliation-source.integration.test.ts's own round-trip test
// instead, to avoid duplicating one behavior across two files.
//
// Proves, per spec-reconciliation.md decision 7's Ports section:
//   1. `listConflicts` returns every disposition by default (not only
//      unresolved), with correct excerpt/ref/disposition/status shape, and
//      respects its `disposition`/`status` filters.
//   2. `dismissConflict`: happy path (disposition='unresolved',
//      status='active' -> 'dismissed', admin_note + resolved_at set);
//      rejects a second dismiss of the same row (already resolved); rejects
//      dismissing a 'supersede'-disposition row (invalid disposition/status
//      combination, decision 7's own rule).
//   3. `revertResolution` (disposition='supersede'): genuinely DELETES the
//      `fact_supersessions` edge (asserted directly against the table, not
//      merely "no error"), marks the conflict 'reverted'; rejects a second
//      revert of the same row.
//   4. `revertResolution` (disposition='split_scope'): genuinely RESTORES
//      `fact_context.scopes` from `previous_scopes` (asserted directly
//      against the table); rejects reverting an 'unresolved'-disposition row
//      (invalid combination — only 'supersede'/'split_scope' are revertible).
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

import type { DocumentWrite } from "../../domain/dtos.js";
import { ConflictAlreadyResolvedError, PgConflictAdmin } from "./pg-conflict-admin.js";
import { PgDocumentStore } from "./pg-document-store.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { PgReconciliationSource } from "./pg-reconciliation-source.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_documents.sql",
  "migrations/0002_create_chunks.sql",
  "migrations/0003_create_embeddings.sql",
  "migrations/0004_create_fact_context.sql",
  "migrations/0005_create_propositions.sql",
  "migrations/0006_create_fact_supersessions.sql",
  "migrations/0012_create_fact_conflicts.sql",
  "migrations/0013_add_fact_conflicts_narrowed_fact_id.sql",
  "migrations/0014_add_fact_context_recurrence.sql",
  "migrations/0015_add_fact_context_components.sql",
  "migrations/0020_add_document_ingest_fingerprint.sql",
  "migrations/0021_create_container_indexing_policy.sql",
  "migrations/0022_create_tenant_indexing_default.sql",
  "migrations/0023_add_document_container_policy_stamp.sql", "migrations/0027_documents_visibility.sql", "migrations/0028_documents_expires_at.sql", "migrations/0029_create_memory_costing_settings.sql", "migrations/0030_memory_costing_capture_allowed.sql", "migrations/0031_documents_group_visibility.sql", "migrations/0032_memory_costing_reflect.sql",
].map((p) => path.join(CURRENT_DIR, p));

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

function fixtureChunkWithContent(
  id: string,
  index: number,
  embeddingSeed: number,
  content: string,
  overrides: Partial<DocumentWrite["chunks"][number]["factContext"]> = {},
): DocumentWrite["chunks"][number] {
  return { ...fixtureChunk(id, index, embeddingSeed, overrides), content };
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

describe("indexing/adapters/postgres — PgConflictAdmin against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
  const documentStore = new PgDocumentStore(pools, tenantResolver);
  const reconciliationSource = new PgReconciliationSource(pools, tenantResolver);
  const conflictAdmin = new PgConflictAdmin(pools, tenantResolver);

  async function ingestTwoChunks(
    tenantID: string,
    seedA: number,
    seedB: number,
    overridesA: Partial<DocumentWrite["chunks"][number]["factContext"]> = {},
    overridesB: Partial<DocumentWrite["chunks"][number]["factContext"]> = {},
  ): Promise<{ factAId: string; factBId: string }> {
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
    return {
      factAId: rows.find((r) => r.subject_id === chunkAId)!.id,
      factBId: rows.find((r) => r.subject_id === chunkBId)!.id,
    };
  }

  async function ingestTwoChunksWithContent(
    tenantID: string,
    contentA: string,
    contentB: string,
  ): Promise<{ factAId: string; factBId: string }> {
    const chunkAId = randomUUID();
    const chunkBId = randomUUID();
    const chunkA = fixtureChunkWithContent(chunkAId, 0, 700, contentA);
    const chunkB = fixtureChunkWithContent(chunkBId, 1, 701, contentB);
    const sourceID = `doc-${randomUUID()}`;
    await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [chunkA, chunkB]));

    const { rows } = await setupClient.query<{ id: string; subject_id: string }>(
      "SELECT id, subject_id FROM fact_context WHERE subject_id = ANY($1::uuid[]);",
      [[chunkAId, chunkBId]],
    );
    return {
      factAId: rows.find((r) => r.subject_id === chunkAId)!.id,
      factBId: rows.find((r) => r.subject_id === chunkBId)!.id,
    };
  }

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");

    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");

    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");
    await setupClient.end();
    await pool.end();
  });

  describe("listConflicts", () => {
    it("returns every disposition by default, with correct ref/excerpt/disposition/status shape", async () => {
      const tenantID = randomUUID();
      const { factAId: supA, factBId: supB } = await ingestTwoChunks(tenantID, 600, 601);
      await reconciliationSource.recordSupersession({
        tenantId: tenantID,
        supersedingId: supA,
        supersededId: supB,
        reasoning: "superseded reasoning",
      });
      const { factAId: unresA, factBId: unresB } = await ingestTwoChunks(tenantID, 602, 603);
      await reconciliationSource.flagConflict({
        tenantId: tenantID,
        factAId: unresA,
        factBId: unresB,
        reasoning: "unresolved reasoning",
      });

      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 50 });
      expect(items).toHaveLength(2);
      const dispositions = items.map((i) => i.disposition).sort();
      expect(dispositions).toEqual(["supersede", "unresolved"]);
      for (const item of items) {
        expect(item.status).toBe("active");
        expect(item.resolvedAt).toBeNull();
        expect(item.factA.ref.type).toBe("chunk");
        expect(item.factB.ref.type).toBe("chunk");
        expect(typeof item.factA.excerpt).toBe("string");
        expect(typeof item.factB.excerpt).toBe("string");
      }
    });

    it("filters by disposition and status", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 604, 605);
      await reconciliationSource.flagConflict({ tenantId: tenantID, factAId, factBId, reasoning: "r" });

      const unresolvedActive = await conflictAdmin.listConflicts({
        tenantId: tenantID,
        disposition: "unresolved",
        status: "active",
        limit: 50,
      });
      expect(unresolvedActive.items).toHaveLength(1);

      const supersedeOnly = await conflictAdmin.listConflicts({
        tenantId: tenantID,
        disposition: "supersede",
        limit: 50,
      });
      expect(supersedeOnly.items).toHaveLength(0);
    });

    it("maps resolvedAt to a real ISO timestamp (not null) once a conflict is resolved", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 606, 607);
      await reconciliationSource.flagConflict({ tenantId: tenantID, factAId, factBId, reasoning: "r" });
      const before = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10 });
      const conflictId = before.items[0]!.id;

      await conflictAdmin.dismissConflict({ tenantId: tenantID, conflictId, note: "resolved" });

      const after = await conflictAdmin.listConflicts({ tenantId: tenantID, status: "dismissed", limit: 10 });
      expect(after.items).toHaveLength(1);
      expect(after.items[0]!.resolvedAt).not.toBeNull();
      expect(() => new Date(after.items[0]!.resolvedAt!).toISOString()).not.toThrow();
    });

    it("truncates an excerpt only when content is strictly longer than the 240-char cap, not at exactly 240", async () => {
      const tenantID = randomUUID();
      const exactly240 = "x".repeat(240);
      const exactly241 = "x".repeat(241);
      const { factAId, factBId } = await ingestTwoChunksWithContent(tenantID, exactly240, exactly241);
      await reconciliationSource.flagConflict({ tenantId: tenantID, factAId, factBId, reasoning: "r" });

      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10 });
      expect(items).toHaveLength(1);
      // Canonical fact_a_id/fact_b_id ordering (LEAST/GREATEST) doesn't
      // guarantee which slot the 240-char vs 241-char content lands in —
      // compare the pair of excerpts as an unordered set instead.
      const excerpts = [items[0]!.factA.excerpt, items[0]!.factB.excerpt].sort();
      const expected = [exactly240, `${exactly241.slice(0, 240)}…`].sort();
      expect(excerpts).toEqual(expected);
    });

    it("returns no nextCursor when exactly `limit` conflicts exist (boundary: rows.length === limit, not > limit)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 608, 609);
      await reconciliationSource.flagConflict({ tenantId: tenantID, factAId, factBId, reasoning: "r" });

      const result = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 1 });

      expect(result.items).toHaveLength(1);
      expect(result.nextCursor).toBeUndefined();
    });

    it("round-trips a nextCursor across pages, with no overlap or omission", async () => {
      const tenantID = randomUUID();
      const first = await ingestTwoChunks(tenantID, 640, 641);
      await reconciliationSource.flagConflict({
        tenantId: tenantID,
        factAId: first.factAId,
        factBId: first.factBId,
        reasoning: "first conflict",
      });
      const second = await ingestTwoChunks(tenantID, 642, 643);
      await reconciliationSource.flagConflict({
        tenantId: tenantID,
        factAId: second.factAId,
        factBId: second.factBId,
        reasoning: "second conflict",
      });

      const firstPage = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 1 });
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();

      const secondPage = await conflictAdmin.listConflicts({
        tenantId: tenantID,
        limit: 1,
        cursor: firstPage.nextCursor,
      });
      expect(secondPage.items).toHaveLength(1);
      expect(secondPage.nextCursor).toBeUndefined();
      expect(firstPage.items[0]!.id).not.toBe(secondPage.items[0]!.id);
    });

    describe("malformed cursor rejection", () => {
      function base64Json(value: unknown): string {
        return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
      }

      it("throws when the cursor isn't valid base64/JSON at all (raw bytes fail JSON.parse before the shape check even runs)", async () => {
        const tenantID = randomUUID();
        await expect(
          conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10, cursor: "not-valid-base64-json!!" }),
        ).rejects.toThrow();
      });

      it("rejects a cursor that decodes to a non-object JSON value", async () => {
        const tenantID = randomUUID();
        await expect(
          conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10, cursor: base64Json(42) }),
        ).rejects.toThrow(/malformed ConflictAdmin\.listConflicts cursor/);
      });

      it("rejects a cursor that decodes to JSON null (typeof \"object\" but explicitly null)", async () => {
        const tenantID = randomUUID();
        await expect(
          conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10, cursor: base64Json(null) }),
        ).rejects.toThrow(/malformed ConflictAdmin\.listConflicts cursor/);
      });

      it("rejects a cursor object missing detectedAt", async () => {
        const tenantID = randomUUID();
        await expect(
          conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10, cursor: base64Json({ id: "x" }) }),
        ).rejects.toThrow(/malformed ConflictAdmin\.listConflicts cursor/);
      });

      it("rejects a cursor object missing id", async () => {
        const tenantID = randomUUID();
        await expect(
          conflictAdmin.listConflicts({
            tenantId: tenantID,
            limit: 10,
            cursor: base64Json({ detectedAt: "2026-01-01T00:00:00.000Z" }),
          }),
        ).rejects.toThrow(/malformed ConflictAdmin\.listConflicts cursor/);
      });

      it("rejects a cursor whose id isn't a valid UUID instead of letting it reach $5::uuid (code-review finding)", async () => {
        const tenantID = randomUUID();
        await expect(
          conflictAdmin.listConflicts({
            tenantId: tenantID,
            limit: 10,
            cursor: base64Json({ detectedAt: "2026-01-01T00:00:00.000Z", id: "not-a-uuid" }),
          }),
        ).rejects.toThrow(/malformed ConflictAdmin\.listConflicts cursor/);
      });
    });
  });

  describe("dismissConflict", () => {
    it("transitions an unresolved/active row to dismissed, setting admin_note and resolved_at", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 610, 611);
      await reconciliationSource.flagConflict({ tenantId: tenantID, factAId, factBId, reasoning: "r" });
      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10 });
      const conflictId = items[0]!.id;

      await conflictAdmin.dismissConflict({ tenantId: tenantID, conflictId, note: "false positive" });

      const { rows } = await setupClient.query<{ status: string; admin_note: string; resolved_at: Date | null }>(
        "SELECT status, admin_note, resolved_at FROM fact_conflicts WHERE id = $1;",
        [conflictId],
      );
      expect(rows[0]!.status).toBe("dismissed");
      expect(rows[0]!.admin_note).toBe("false positive");
      expect(rows[0]!.resolved_at).not.toBeNull();
    });

    it("rejects dismissing the same conflict twice (already resolved)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 612, 613);
      await reconciliationSource.flagConflict({ tenantId: tenantID, factAId, factBId, reasoning: "r" });
      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10 });
      const conflictId = items[0]!.id;

      await conflictAdmin.dismissConflict({ tenantId: tenantID, conflictId, note: "first" });

      let caught: unknown;
      try {
        await conflictAdmin.dismissConflict({ tenantId: tenantID, conflictId, note: "second" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConflictAlreadyResolvedError);
      const error = caught as ConflictAlreadyResolvedError;
      expect(error.action).toBe("dismissed");
      expect(error.conflictId).toBe(conflictId);
      expect(error.message).toBe(
        `fact_conflicts row "${conflictId}" cannot be dismissed: it is not in the expected active/matching-` +
          `disposition state (already dismissed/reverted by another admin, or superseded by a later reconciliation ` +
          `sweep) — surface as the "already resolved" 409-shaped error, spec-reconciliation.md's "Race/already-` +
          `acted-on" UX rule`,
      );
    });

    it("rejects dismissing a 'supersede'-disposition row (invalid disposition for dismiss)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 614, 615);
      await reconciliationSource.recordSupersession({
        tenantId: tenantID,
        supersedingId: factAId,
        supersededId: factBId,
        reasoning: "r",
      });
      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10 });
      const conflictId = items[0]!.id;

      await expect(
        conflictAdmin.dismissConflict({ tenantId: tenantID, conflictId, note: "invalid" }),
      ).rejects.toThrow(ConflictAlreadyResolvedError);
    });
  });

  describe("revertResolution — disposition='supersede'", () => {
    it("deletes the fact_supersessions edge and marks the conflict reverted", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 620, 621);
      await reconciliationSource.recordSupersession({
        tenantId: tenantID,
        supersedingId: factAId,
        supersededId: factBId,
        reasoning: "r",
      });
      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10 });
      const conflictId = items[0]!.id;

      await conflictAdmin.revertResolution({ tenantId: tenantID, conflictId, note: "wrong call" });

      const { rows: edgeRows } = await setupClient.query(
        "SELECT superseding_id FROM fact_supersessions WHERE superseding_id = $1 AND superseded_id = $2;",
        [factAId, factBId],
      );
      expect(edgeRows).toHaveLength(0);

      const { rows: conflictRows } = await setupClient.query<{ status: string; admin_note: string }>(
        "SELECT status, admin_note FROM fact_conflicts WHERE id = $1;",
        [conflictId],
      );
      expect(conflictRows[0]).toMatchObject({ status: "reverted", admin_note: "wrong call" });
    });

    it("rejects reverting the same conflict twice (already resolved)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 622, 623);
      await reconciliationSource.recordSupersession({
        tenantId: tenantID,
        supersedingId: factAId,
        supersededId: factBId,
        reasoning: "r",
      });
      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10 });
      const conflictId = items[0]!.id;

      await conflictAdmin.revertResolution({ tenantId: tenantID, conflictId, note: "first" });

      let caught: unknown;
      try {
        await conflictAdmin.revertResolution({ tenantId: tenantID, conflictId, note: "second" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConflictAlreadyResolvedError);
      expect((caught as ConflictAlreadyResolvedError).action).toBe("reverted");
    });
  });

  describe("revertResolution — disposition='split_scope'", () => {
    // `PgReconciliationSource.narrowFactScope`'s real, frozen single-fact-id
    // signature cannot itself write a paired `fact_conflicts` row (see that
    // adapter's own header "JUDGMENT CALL" and this suite's sibling file's
    // matching note) — so this test seeds the `split_scope` `fact_conflicts`
    // row directly via the superuser `setupClient`, simulating exactly the
    // state a future `NarrowFactScope` use case (once it has a widened
    // signature) would leave behind: `fact_context.scopes` already narrowed,
    // and a `fact_conflicts` row recording the pre-narrowing snapshot in
    // `previous_scopes`. `revertResolution`'s OWN behavior — restoring
    // `previous_scopes` and marking the row reverted — is exactly what's
    // under test here, not how the row got there.
    it("restores fact_context.scopes from previous_scopes and marks the conflict reverted", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(
        tenantID,
        630,
        631,
        { scopes: ["group:eng"] }, // already-narrowed state
        { scopes: ["global"] },
      );

      const { rows: inserted } = await setupClient.query<{ id: string }>(
        `INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning, previous_scopes, narrowed_fact_id)
         VALUES ($1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'split_scope', 'active', 'narrowed by reconciliation', $4::jsonb, $2::uuid)
         RETURNING id;`,
        [tenantID, factAId, factBId, JSON.stringify(["global", "group:eng"])],
      );
      const conflictId = inserted[0]!.id;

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

    it("rejects reverting an 'unresolved'-disposition row (only supersede/split_scope are revertible)", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 632, 633);
      await reconciliationSource.flagConflict({ tenantId: tenantID, factAId, factBId, reasoning: "r" });
      const { items } = await conflictAdmin.listConflicts({ tenantId: tenantID, limit: 10 });
      const conflictId = items[0]!.id;

      await expect(
        conflictAdmin.revertResolution({ tenantId: tenantID, conflictId, note: "invalid" }),
      ).rejects.toThrow(ConflictAlreadyResolvedError);
    });

    it("rejects reverting a DISMISSED row directly seeded at status='dismissed' — a status revertResolution must reject even though its disposition IS in the revertible set (acceptance criterion 12)", async () => {
      // Seeded directly at status='dismissed' with disposition='supersede'
      // (rather than reached via the real dismiss path, which only accepts
      // disposition='unresolved' rows — decision 7) so this test isolates
      // exactly the row-state combination acceptance criterion 12 names:
      // "an already-reverted OR dismissed-disposition-mismatched row" — the
      // gating SQL's `status = 'active'` half must reject this on its own,
      // independent of the disposition half already proven by the
      // 'unresolved'-disposition test above.
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 634, 635);

      const { rows: inserted } = await setupClient.query<{ id: string }>(
        `INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning, admin_note, resolved_at)
         VALUES ($1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'supersede', 'dismissed', 'r', 'manually seeded dismissed', now())
         RETURNING id;`,
        [tenantID, factAId, factBId],
      );
      const conflictId = inserted[0]!.id;

      await expect(
        conflictAdmin.revertResolution({ tenantId: tenantID, conflictId, note: "should not apply" }),
      ).rejects.toThrow(ConflictAlreadyResolvedError);

      const { rows: conflictRows } = await setupClient.query<{ status: string; admin_note: string }>(
        "SELECT status, admin_note FROM fact_conflicts WHERE id = $1;",
        [conflictId],
      );
      // Untouched — the rejected call must not silently mutate the row.
      expect(conflictRows[0]).toMatchObject({ status: "dismissed", admin_note: "manually seeded dismissed" });
    });

    it("throws a data-inconsistency error for a split_scope row with no previous_scopes snapshot", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 636, 637);

      const { rows: inserted } = await setupClient.query<{ id: string }>(
        `INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning, previous_scopes, narrowed_fact_id)
         VALUES ($1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'split_scope', 'active', 'r', NULL, $2::uuid)
         RETURNING id;`,
        [tenantID, factAId, factBId],
      );
      const conflictId = inserted[0]!.id;

      await expect(
        conflictAdmin.revertResolution({ tenantId: tenantID, conflictId, note: "should fail" }),
      ).rejects.toThrow(
        `fact_conflicts row "${conflictId}" has disposition='split_scope' but no previous_scopes snapshot — ` +
          `cannot revert (data inconsistency: NarrowFactScope should always snapshot previous_scopes)`,
      );
    });

    it("throws a data-inconsistency error for a split_scope row with no narrowed_fact_id", async () => {
      const tenantID = randomUUID();
      const { factAId, factBId } = await ingestTwoChunks(tenantID, 638, 639);

      const { rows: inserted } = await setupClient.query<{ id: string }>(
        `INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning, previous_scopes, narrowed_fact_id)
         VALUES ($1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'split_scope', 'active', 'r', $4::jsonb, NULL)
         RETURNING id;`,
        [tenantID, factAId, factBId, JSON.stringify(["global"])],
      );
      const conflictId = inserted[0]!.id;

      await expect(
        conflictAdmin.revertResolution({ tenantId: tenantID, conflictId, note: "should fail" }),
      ).rejects.toThrow(
        `fact_conflicts row "${conflictId}" has disposition='split_scope' but no narrowed_fact_id — ` +
          `cannot revert (data inconsistency: NarrowFactScope should always record narrowed_fact_id)`,
      );
    });
  });
});
