// Ingest-dedup plumbing's one real-Postgres suite (docs/plans/plan-workstream-7.md Phase 3;
// docs/rules/rule-testing.md rules 7/10). Proves the adapter honours the IngestDedupStore port and
// the D11/D17 claims against a real server, not by assertion: migration 0020 is idempotent, the
// SQL-side `rowMatches` equality behaves for unicode/jsonb, a fingerprint-less write clears a stamp,
// and concurrent fingerprinted/unfingerprinted writers never leave a mismatched stamp.
//
// Runs against the dedicated test database (tools/assert-safe-test-postgres.ts refuses `knowhow`).
// Applies indexing/'s own migration files verbatim.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { contentSha256 } from "../../domain/dedup.js";
import type { DedupIncoming, DocumentWrite } from "../../domain/dtos.js";
import { PgDocumentStore } from "./pg-document-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_0020 = path.join(CURRENT_DIR, "migrations/0020_add_document_ingest_fingerprint.sql");
const MIGRATIONS = [
  "migrations/0001_create_documents.sql",
  "migrations/0002_create_chunks.sql",
  "migrations/0003_create_embeddings.sql",
  "migrations/0004_create_fact_context.sql",
  "migrations/0005_create_propositions.sql",
  "migrations/0006_create_fact_supersessions.sql",
  "migrations/0014_add_fact_context_recurrence.sql",
  "migrations/0015_add_fact_context_components.sql",
].map((p) => path.join(CURRENT_DIR, p));

const pool = new Pool({
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});

const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
const pools = { default: pool } as unknown as TenantPoolMap;
const store = new PgDocumentStore(pools, tenantResolver);
const TENANT = randomUUID();

async function dropOwnTables(): Promise<void> {
  for (const table of ["container_indexing_policy", "tenant_indexing_default", "fact_supersessions", "propositions", "fact_context", "embeddings", "chunks", "documents"]) {
    await pool.query(`DROP TABLE IF EXISTS ${table} CASCADE;`);
  }
}

function write(sourceID: string, overrides: Partial<DocumentWrite> = {}): DocumentWrite {
  return {
    source: "confluence",
    sourceID,
    sourceUrl: "https://example.test/x",
    title: "T",
    content: "body",
    metadata: { format: "markdown" },
    chunks: [
      {
        id: randomUUID(),
        content: "body",
        chunkIndex: 0,
        tokenCount: 1,
        metadata: {},
        embedding: Array.from({ length: 384 }, (_, i) => i / 1000),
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
      },
    ],
    ...overrides,
  };
}

function incomingOf(doc: DocumentWrite): DedupIncoming {
  return { contentSha256: contentSha256(doc.content), title: doc.title, sourceUrl: doc.sourceUrl, metadata: doc.metadata };
}

async function stampOf(sourceID: string): Promise<{ stamp: string | null; content: string }> {
  const { rows } = await pool.query<{ ingest_fingerprint: string | null; content: string }>(
    "SELECT ingest_fingerprint, content FROM documents WHERE tenant_id = $1 AND source_id = $2",
    [TENANT, sourceID],
  );
  return { stamp: rows[0]!.ingest_fingerprint, content: rows[0]!.content };
}

beforeAll(async () => {
  await dropOwnTables();
  for (const migrationPath of MIGRATIONS) {
    await pool.query(readFileSync(migrationPath, "utf-8"));
  }
  await pool.query(readFileSync(MIGRATION_0020, "utf-8"));
  for (const m of ["0021_create_container_indexing_policy", "0022_create_tenant_indexing_default", "0023_add_document_container_policy_stamp", "0027_documents_visibility", "0028_documents_expires_at", "0029_create_memory_costing_settings", "0030_memory_costing_capture_allowed", "0031_documents_group_visibility", "0032_memory_costing_reflect"]) {
    await pool.query(readFileSync(path.join(CURRENT_DIR, `migrations/${m}.sql`), "utf-8"));
  }
});

afterAll(async () => {
  await dropOwnTables();
  await pool.end();
});

describe("indexing/adapters/postgres — ingest dedup plumbing", () => {
  it("applies migration 0020 twice (idempotent) leaving one nullable text column", async () => {
    await pool.query(readFileSync(MIGRATION_0020, "utf-8"));

    const { rows } = await pool.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'documents' AND column_name = 'ingest_fingerprint'`,
    );
    expect(rows).toEqual([{ data_type: "text", is_nullable: "YES" }]);
  });

  it("compares content by UTF-8 bytes with no normalization (emoji, NFC vs NFD, lone surrogate)", async () => {
    const { rows } = await pool.query<{ server_encoding: string }>("SHOW server_encoding");
    expect(rows[0]!.server_encoding).toBe("UTF8");

    const nfc = "café \u{1F600}";
    const nfd = "café \u{1F600}";
    await store.writeDocument(TENANT, write("unicode", { content: nfc }));

    const same = await store.getDedupState(TENANT, "confluence", "unicode", incomingOf(write("unicode", { content: nfc })), 2000);
    const decomposed = await store.getDedupState(TENANT, "confluence", "unicode", incomingOf(write("unicode", { content: nfd })), 2000);
    expect(same?.rowMatches).toBe(true);
    expect(decomposed?.rowMatches).toBe(false);

    // Lone surrogate: Node's sha256 and the pg driver both substitute U+FFFD, so stored == hashed.
    const lone = "a\uD800b";
    await store.writeDocument(TENANT, write("surrogate", { content: lone }));
    const surrogate = await store.getDedupState(TENANT, "confluence", "surrogate", incomingOf(write("surrogate", { content: lone })), 2000);
    expect(surrogate?.rowMatches).toBe(true);

    // NUL: rejected by the existing upsert as today, and by the lookup's jsonb bind (fail-open at the use case).
    await expect(store.writeDocument(TENANT, write("nul", { content: "a\u0000b" }))).rejects.toThrow();
    await expect(
      store.getDedupState(TENANT, "confluence", "unicode", incomingOf(write("unicode", { metadata: { k: "a\u0000b" } })), 2000),
    ).rejects.toThrow();
  });

  it("clears a previously stamped fingerprint when a write carries none", async () => {
    await store.writeDocument(TENANT, write("stamp", { ingestFingerprint: "fp-1" }));
    expect((await stampOf("stamp")).stamp).toBe("fp-1");

    await store.writeDocument(TENANT, write("stamp"));
    expect((await stampOf("stamp")).stamp).toBeNull();
  });

  it("computes rowMatches in SQL: true for an equal row (key order permuted), false per differing field, with chunkCount", async () => {
    const metadata = {
      format: "markdown",
      __knowhowIndexingReindexDefaults: {
        contextDefaults: { scopes: ["a", "b"], trustTier: 2, sensitivity: "internal" },
        assertedAt: "2026-01-01T00:00:00.000Z",
      },
      nested: { list: [1, 2.5, { z: null }], text: "café \u{1F600}", big: 12345678901 },
    };
    const doc = write("match", { metadata, ingestFingerprint: "fp-m" });
    await store.writeDocument(TENANT, doc);

    const permuted = {
      nested: { big: 12345678901, text: "café \u{1F600}", list: [1, 2.5, { z: null }] },
      __knowhowIndexingReindexDefaults: {
        assertedAt: "2026-01-01T00:00:00.000Z",
        contextDefaults: { sensitivity: "internal", trustTier: 2, scopes: ["a", "b"] },
      },
      format: "markdown",
    };
    const state = await store.getDedupState(TENANT, "confluence", "match", { ...incomingOf(doc), metadata: permuted }, 2000);
    expect(state).toMatchObject({ ingestFingerprint: "fp-m", rowMatches: true, chunkCount: 1 });

    const base = incomingOf(doc);
    const differing: DedupIncoming[] = [
      { ...base, contentSha256: contentSha256("other body") },
      { ...base, title: "Other" },
      { ...base, title: null },
      { ...base, sourceUrl: null },
      { ...base, metadata: { ...metadata, extra: 1 } },
    ];
    for (const incoming of differing) {
      const result = await store.getDedupState(TENANT, "confluence", "match", incoming, 2000);
      expect(result?.rowMatches).toBe(false);
    }

    expect(await store.getDedupState(TENANT, "confluence", "missing", base, 2000)).toBeNull();
  });

  it("never leaves a mismatched stamp when a fingerprinted and a fingerprint-less writer race on one key (D17), over 20 rounds", async () => {
    for (let round = 0; round < 20; round++) {
      const key = `race-${round}`;
      const a = write(key, { content: "content A", ingestFingerprint: "fp-A" });
      const b = write(key, { content: "content B" });

      await Promise.all([store.writeDocument(TENANT, a), store.writeDocument(TENANT, b)]);

      const { stamp, content } = await stampOf(key);
      const consistent = (content === "content A" && stamp === "fp-A") || (content === "content B" && stamp === null);
      expect({ round, content, stamp, consistent }).toMatchObject({ consistent: true });
    }
  });

  it("isolates tenants: the same (source, source_id) and identical content in tenant B is invisible to tenant A's lookup", async () => {
    const A = randomUUID();
    const B = randomUUID();
    const base = write("shared", { content: "same body" });
    await store.writeDocument(A, { ...base, ingestFingerprint: "fp-A" });
    await store.writeDocument(B, {
      ...base,
      ingestFingerprint: "fp-B",
      chunks: [
        { ...base.chunks[0]!, id: randomUUID() },
        { ...base.chunks[0]!, id: randomUUID(), chunkIndex: 1 },
      ],
    });

    const seenByA = await store.getDedupState(A, "confluence", "shared", incomingOf(base), 2000);
    const seenByB = await store.getDedupState(B, "confluence", "shared", incomingOf(base), 2000);
    expect(seenByA).toMatchObject({ ingestFingerprint: "fp-A", rowMatches: true, chunkCount: 1 });
    expect(seenByB).toMatchObject({ ingestFingerprint: "fp-B", rowMatches: true, chunkCount: 2 });
    expect(await store.getDedupState(randomUUID(), "confluence", "shared", incomingOf(base), 2000)).toBeNull();
  });

  describe("migration 0020 lock safety", () => {
    const sql = readFileSync(MIGRATION_0020, "utf-8");
    const statements = sql
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);

    it("executes the file's own first statement with transaction-local effect (SET LOCAL, not SET)", async () => {
      expect(statements[0]).toMatch(/^SET LOCAL lock_timeout\s*=\s*'5s'$/);
      const client = await pool.connect();
      try {
        const show = async () => (await client.query<{ lock_timeout: string }>("SHOW lock_timeout")).rows[0]!.lock_timeout;
        const before = await show();
        expect(before).not.toBe("5s");
        for (const end of ["COMMIT", "ROLLBACK"]) {
          await client.query("BEGIN");
          await client.query(statements[0]!);
          expect(await show()).toBe("5s");
          await client.query(end);
          // Reverts after the transaction only if the statement was SET LOCAL.
          expect(await show()).toBe(before);
        }
      } finally {
        client.release();
      }
    });

    it("fails fast with 55P03 instead of queueing behind a conflicting ACCESS EXCLUSIVE lock", async () => {
      const holder = await pool.connect();
      const migrator = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE documents IN ACCESS EXCLUSIVE MODE");
        await migrator.query("BEGIN");
        // Same statements, shortened timeout so the test is fast (the file's own statement and value are executed and asserted above).
        await migrator.query("SET LOCAL lock_timeout = '200ms'");
        const started = Date.now();
        await expect(migrator.query(statements.slice(1).join(";"))).rejects.toMatchObject({ code: "55P03" });
        expect(Date.now() - started).toBeLessThan(5000);
      } finally {
        await migrator.query("ROLLBACK").catch(() => {});
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
        migrator.release();
      }
    });
  });

  it("flips visibility org -> private -> org through writeDocument and reads it back, and row_matches follows", async () => {
    const id = `flip-${randomUUID()}`;
    const read = async () =>
      (await pool.query<{ visibility: string; owner_subject: string | null }>(
        "SELECT visibility, owner_subject FROM documents WHERE tenant_id = $1 AND source_id = $2",
        [TENANT, id],
      )).rows[0]!;

    await store.writeDocument(TENANT, write(id));
    expect(await read()).toEqual({ visibility: "org", owner_subject: null });

    await store.writeDocument(TENANT, write(id, { visibility: "private", ownerSubject: "user:a" }));
    expect(await read()).toEqual({ visibility: "private", owner_subject: "user:a" });
    const doc = write(id);
    const st = (await store.getStoredDocument(TENANT, "confluence", id))!;
    expect(st).toMatchObject({ visibility: "private", ownerSubject: "user:a" });
    expect((await store.getDedupState(TENANT, "confluence", id, { ...incomingOf(doc), visibility: "org", ownerSubject: null }, 2000))!.rowMatches).toBe(false);
    expect((await store.getDedupState(TENANT, "confluence", id, { ...incomingOf(doc), visibility: "private", ownerSubject: "user:a" }, 2000))!.rowMatches).toBe(true);

    await store.writeDocument(TENANT, write(id));
    expect(await read()).toEqual({ visibility: "org", owner_subject: null });
  });
});
