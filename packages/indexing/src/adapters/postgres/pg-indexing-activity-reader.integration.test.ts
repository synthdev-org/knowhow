// Integration suite for PgIndexingActivityReader (spec-activity.md) against real Postgres (rule-testing rule 7).
// Proves: counts use chunks.created_at (not documents.updated_at) and are tenant-isolated.
// Requires: docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DocumentWrite } from "../../domain/dtos.js";
import { PgDocumentStore } from "./pg-document-store.js";
import { PgIndexingActivityReader } from "./pg-indexing-activity-reader.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
// Every migration in order: a hand-picked subset misses later columns the document writer inserts.
const MIGRATIONS = readdirSync(path.join(CURRENT_DIR, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => path.join(CURRENT_DIR, "migrations", f));

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function chunk(id: string, index: number): DocumentWrite["chunks"][number] {
  return {
    id,
    content: `c${index}`,
    chunkIndex: index,
    tokenCount: 1,
    metadata: {},
    embedding: Array.from({ length: 384 }, (_, i) => (i + index) / 1000),
    embeddingModel: "test-model",
    factContext: {
      scopes: ["global"],
      scopeSource: "inherited",
      assertedAt: "2026-01-01T00:00:00Z",
      trustTier: 2,
      sensitivity: "internal",
      epistemicStatus: "stated",
      components: [],
    },
    propositions: [],
  };
}

describe("indexing/adapters/postgres — PgIndexingActivityReader against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const resolver = { resolve: async () => ({ ok: true as const, dbTarget: null }) };
  const store = new PgDocumentStore(pools, resolver);
  const reader = new PgIndexingActivityReader(pools, resolver);

  async function drop(): Promise<void> {
    // Every table the indexing migrations create: Gate 5 re-applies them on this DB, so leftovers fail it.
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
  }

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");
    await drop();
    for (const m of MIGRATIONS) await setupClient.query(readFileSync(m, "utf-8"));
  });

  afterAll(async () => {
    await drop();
    await setupClient.end();
    await pool.end();
  });

  it("counts by chunks.created_at per window and never leaks another tenant's chunks", async () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    await store.writeDocument(tenantA, {
      source: "confluence",
      sourceID: `doc-${randomUUID()}`,
      sourceUrl: "https://example.com/a",
      title: "A",
      content: "a",
      metadata: { format: "markdown" },
      chunks: ids.map((id, i) => chunk(id, i)),
    });
    await store.writeDocument(tenantB, {
      source: "confluence",
      sourceID: `doc-${randomUUID()}`,
      sourceUrl: "https://example.com/b",
      title: "B",
      content: "b",
      metadata: { format: "markdown" },
      chunks: [chunk(randomUUID(), 0)],
    });
    // documents.updated_at stays "now" for all of tenant A's rows; only chunks.created_at is backdated.
    await setupClient.query("UPDATE chunks SET created_at = now() - interval '2 hours' WHERE id = $1", [ids[1]]);
    await setupClient.query("UPDATE chunks SET created_at = now() - interval '30 hours' WHERE id = $1", [ids[2]]);

    await expect(reader.countRecentChunks(tenantA, new Date())).resolves.toEqual({ chunksLastHour: 1, chunksLast24h: 2 });
    await expect(reader.countRecentChunks(tenantB, new Date())).resolves.toEqual({ chunksLastHour: 1, chunksLast24h: 1 });
  });
});
