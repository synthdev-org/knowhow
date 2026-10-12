// Migration 0019's one integration test (docs/plans/plan-workstream-3.md
// Phase 3; docs/rules/rule-testing.md rule 7 — real Postgres, never a mock).
// Proves the "no write-path change" claim rather than asserting it: with only
// the plain INSERT/UPDATE statements the existing adapters already use,
// `chunks.fts` / `propositions.fts` are populated on insert and recomputed
// when their input columns (content, and Layer-1 metadata summary/questions
// for chunks) change. Also proves the generated-column expression is accepted
// by a real server (immutability was not verified by Phase 2's spike).
//
// Runs against the dedicated test database (rule 10;
// tools/assert-safe-test-postgres.ts refuses `knowhow`). Applies indexing/'s
// own migration files verbatim, same convention as its sibling suites.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_documents.sql",
  "migrations/0002_create_chunks.sql",
  "migrations/0005_create_propositions.sql",
  "migrations/0019_add_chunk_proposition_fts.sql",
].map((p) => path.join(CURRENT_DIR, p));

const client = new Client({
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});

async function dropOwnTables(): Promise<void> {
  await client.query("DROP TABLE IF EXISTS propositions CASCADE;");
  await client.query("DROP TABLE IF EXISTS chunks CASCADE;");
  await client.query("DROP TABLE IF EXISTS documents CASCADE;");
}

/** Matches `fts` against a websearch_to_tsquery in the migration's own config. */
async function matches(
  table: "chunks" | "propositions",
  id: string,
  query: string,
): Promise<boolean> {
  const { rows } = await client.query<{ hit: boolean }>(
    `SELECT fts @@ websearch_to_tsquery('english'::regconfig, $2) AS hit FROM ${table} WHERE id = $1;`,
    [id, query],
  );
  return rows[0]!.hit;
}

describe("indexing/adapters/postgres — migration 0019 chunk/proposition fts", () => {
  const tenantId = randomUUID();
  let documentId: string;
  let chunkId: string;
  let propositionId: string;

  beforeAll(async () => {
    await client.connect();
    await dropOwnTables();
    for (const migrationPath of MIGRATIONS) {
      await client.query(readFileSync(migrationPath, "utf-8"));
    }
    const doc = await client.query<{ id: string }>(
      `INSERT INTO documents (tenant_id, source, source_id, content)
       VALUES ($1, 'fixture', 'fts-doc', 'doc') RETURNING id;`,
      [tenantId],
    );
    documentId = doc.rows[0]!.id;
    const chunk = await client.query<{ id: string }>(
      `INSERT INTO chunks (tenant_id, document_id, content, chunk_index, metadata)
       VALUES ($1, $2, 'The DefaultChunker splits documents', 0,
               '{"summary":"windowing strategy","questions":["How are tokens counted?"]}'::jsonb)
       RETURNING id;`,
      [tenantId, documentId],
    );
    chunkId = chunk.rows[0]!.id;
    const proposition = await client.query<{ id: string }>(
      `INSERT INTO propositions (tenant_id, chunk_id, document_id, content)
       VALUES ($1, $2, $3, 'Invoices are archived quarterly') RETURNING id;`,
      [tenantId, chunkId, documentId],
    );
    propositionId = proposition.rows[0]!.id;
  });

  afterAll(async () => {
    await dropOwnTables();
    await client.end();
  });

  it("populates chunks.fts from content, metadata summary and metadata questions on insert", async () => {
    expect(await matches("chunks", chunkId, "DefaultChunker")).toBe(true);
    expect(await matches("chunks", chunkId, "windowing")).toBe(true);
    expect(await matches("chunks", chunkId, "tokens counted")).toBe(true);
    expect(await matches("chunks", chunkId, "unrelated")).toBe(false);
  });

  it("recomputes chunks.fts when content and metadata change, dropping the old terms", async () => {
    await client.query(
      `UPDATE chunks SET content = 'The HybridRanker fuses arms',
         metadata = '{"summary":"rank fusion","questions":["What is RRF?"]}'::jsonb
       WHERE id = $1;`,
      [chunkId],
    );
    expect(await matches("chunks", chunkId, "HybridRanker")).toBe(true);
    expect(await matches("chunks", chunkId, "fusion")).toBe(true);
    expect(await matches("chunks", chunkId, "RRF")).toBe(true);
    expect(await matches("chunks", chunkId, "DefaultChunker")).toBe(false);
    expect(await matches("chunks", chunkId, "windowing")).toBe(false);
  });

  it("populates propositions.fts from content on insert and recomputes it on update", async () => {
    expect(
      await matches("propositions", propositionId, "invoices archived"),
    ).toBe(true);
    await client.query(
      "UPDATE propositions SET content = 'Receipts are purged yearly' WHERE id = $1;",
      [propositionId],
    );
    expect(
      await matches("propositions", propositionId, "receipts purged"),
    ).toBe(true);
    expect(await matches("propositions", propositionId, "invoices")).toBe(
      false,
    );
  });

  it("keeps the fts GIN indexes present", async () => {
    const { rows } = await client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE indexname IN ('idx_chunks_fts', 'idx_propositions_fts') ORDER BY indexname;`,
    );
    expect(rows.map((r) => r.indexname)).toEqual([
      "idx_chunks_fts",
      "idx_propositions_fts",
    ]);
  });
});
