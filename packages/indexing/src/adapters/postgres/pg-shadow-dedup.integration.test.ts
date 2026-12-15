// Phase 4's real-Postgres proof (docs/plans/plan-workstream-7.md Phase 4 integration cases 1-2;
// rule-testing rules 7/10): the real `IndexDocument` + `PgDocumentStore` with the switch on
// (shadow), fake Embedder/Enricher at their ports. Proves the shadow readout cannot be
// structurally zero: an unchanged re-delivery counts `shadow_would_skip` (persisted metadata
// incl. the reindex-defaults blob compares equal in Postgres) and is still fully written.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import { DefaultChunker } from "../../domain/chunking/default-chunker.js";
import type { DedupOutcome, IndexDocumentInput } from "../../domain/dtos.js";
import { resolveEffectivePolicy, sourcePolicyDefault } from "../../domain/container-indexing-policy.js";
import type { GraphStore } from "../../domain/ports.js";
import { IndexDocument } from "../../app/index-document.js";
import { PgDocumentStore } from "./pg-document-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "0001_create_documents",
  "0002_create_chunks",
  "0003_create_embeddings",
  "0004_create_fact_context",
  "0005_create_propositions",
  "0006_create_fact_supersessions",
  "0014_add_fact_context_recurrence",
  "0015_add_fact_context_components",
  "0020_add_document_ingest_fingerprint",
  "0021_create_container_indexing_policy",
  "0022_create_tenant_indexing_default",
  "0023_add_document_container_policy_stamp",
].map((n) => path.join(DIR, "migrations", `${n}.sql`));

const pool = new Pool({
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});
const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
const store = new PgDocumentStore({ default: pool } as unknown as TenantPoolMap, tenantResolver);
const TENANT = randomUUID();

const outcomes: DedupOutcome[] = [];
const makeUseCase = (dedup: boolean, layer2 = false): IndexDocument => new IndexDocument({
  chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, {
    plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
  }),
  enricher: {
    enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }),
    extractPropositions: async (content: string) => layer2
      ? [
          { content: `P1 of ${content.slice(0, 20)}`, context: { epistemicStatus: "decided", effectiveFrom: "2026-02-01T00:00:00Z", effectiveUntil: "2026-03-01T00:00:00Z", recurrence: "annual" } },
          { content: `P2 of ${content.slice(0, 20)}`, context: { epistemicStatus: "opinion", scopes: ["eng-only"] } },
        ]
      : [],
    extractEntities: async () => ({ entities: [], relationships: [] }),
  } as unknown as Enricher,
  embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
  tenantResolver,
  documentStore: store,
  graphStore: { upsertEntities: async () => {} } as unknown as GraphStore,
  containerIndexingPolicyResolver: {
    resolve: async () => resolveEffectivePolicy({ tenant: { layer2Enabled: layer2, layer4Enabled: false }, sourceDefault: sourcePolicyDefault("confluence") }),
  },
  ...(dedup ? { dedup: { store, chunkerId: "c", buildId: "b", salt: "" }, onDedupOutcome: (o: DedupOutcome) => outcomes.push(o) } : {}),
});
const useCase = makeUseCase(true);

function input(sourceID: string, content = "alpha beta gamma", tenantId = TENANT): IndexDocumentInput {
  return {
    tenantId,
    source: "confluence",
    sourceID,
    sourceUrl: "https://example.test/p",
    title: "Title é \u{1F600}",
    content,
    format: "plaintext",
    assertedAt: "2026-01-01T00:00:00Z",
    metadata: { space: "ENG", nested: { z: 1, a: [1.5, "x"] } },
    contextDefaults: { scopes: ["global", "eng"], trustTier: 2, sensitivity: "internal" },
  };
}

beforeAll(async () => {
  for (const t of ["container_indexing_policy", "tenant_indexing_default", "fact_supersessions", "propositions", "fact_context", "embeddings", "chunks", "documents"]) {
    await pool.query(`DROP TABLE IF EXISTS ${t} CASCADE;`);
  }
  for (const m of MIGRATIONS) await pool.query(readFileSync(m, "utf-8"));
});

afterAll(async () => {
  for (const t of ["container_indexing_policy", "tenant_indexing_default", "fact_supersessions", "propositions", "fact_context", "embeddings", "chunks", "documents"]) {
    await pool.query(`DROP TABLE IF EXISTS ${t} CASCADE;`);
  }
  await pool.end();
});

describe("IndexDocument + PgDocumentStore shadow dedup", () => {
  it("counts an unchanged re-delivery as shadow_would_skip and still fully rewrites it", async () => {
    const first = await useCase.execute(input("p1"));
    const before = await pool.query<{ updated_at: Date; chunk_ids: string[] }>(
      `SELECT d.updated_at, array_agg(c.id::text ORDER BY c.chunk_index) AS chunk_ids
       FROM documents d JOIN chunks c ON c.document_id = d.id WHERE d.id = $1 GROUP BY d.updated_at`,
      [first.documentId],
    );
    // Backdate instead of sleeping: the re-delivery's updated_at must move strictly forward.
    await pool.query("UPDATE documents SET updated_at = updated_at - interval '1 minute' WHERE id = $1", [first.documentId]);
    const backdated = (await pool.query<{ updated_at: Date }>("SELECT updated_at FROM documents WHERE id = $1", [first.documentId])).rows[0]!.updated_at;
    outcomes.length = 0;

    await useCase.execute(input("p1"));

    expect(outcomes.map((o) => o.decision)).toEqual(["shadow_would_skip"]);
    const after = await pool.query<{ updated_at: Date; chunk_ids: string[] }>(
      `SELECT d.updated_at, array_agg(c.id::text ORDER BY c.chunk_index) AS chunk_ids
       FROM documents d JOIN chunks c ON c.document_id = d.id WHERE d.id = $1 GROUP BY d.updated_at`,
      [first.documentId],
    );
    expect(after.rows[0]!.updated_at.getTime()).toBeGreaterThan(backdated.getTime());
    expect(after.rows[0]!.chunk_ids).not.toEqual(before.rows[0]!.chunk_ids);
  });

  it("counts write_stored_row_mismatch (not would-skip) after an out-of-band content edit, and rebuilds", async () => {
    await useCase.execute(input("p2"));
    await pool.query("UPDATE documents SET content = 'tampered' WHERE tenant_id = $1 AND source_id = 'p2'", [TENANT]);
    outcomes.length = 0;

    await useCase.execute(input("p2"));

    expect(outcomes.map((o) => o.decision)).toEqual(["write_stored_row_mismatch"]);
    const { rows } = await pool.query<{ content: string }>("SELECT content FROM documents WHERE tenant_id = $1 AND source_id = 'p2'", [TENANT]);
    expect(rows[0]!.content).toBe("alpha beta gamma");
  });

  it.each([false, true])("derived rows are identical with dedup unwired vs shadow-wired, layer 2 = %s (only ingest_fingerprint differs)", async (layer2) => {
    const OFF = randomUUID();
    const ON = randomUUID();
    const content = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    await makeUseCase(false, layer2).execute(input("parity", content, OFF));
    await makeUseCase(true, layer2).execute(input("parity", content, ON));

    const snapshot = async (tenant: string) => {
      const doc = await pool.query(
        `SELECT to_jsonb(d) - 'id' - 'tenant_id' - 'created_at' - 'updated_at' - 'ingest_fingerprint' AS doc,
                ingest_fingerprint IS NOT NULL AS stamped FROM documents d WHERE tenant_id = $1`,
        [tenant],
      );
      const chunks = await pool.query(
        `SELECT c.chunk_index, c.content, c.token_count, c.metadata, e.embedding::text AS embedding, e.model,
                to_jsonb(f) - 'id' - 'tenant_id' - 'subject_id' - 'created_at' AS fact_context
         FROM chunks c
         LEFT JOIN embeddings e ON e.source_id = c.id AND e.source_type = 'chunk'
         LEFT JOIN fact_context f ON f.subject_id = c.id AND f.subject_type = 'chunk'
         WHERE c.tenant_id = $1 ORDER BY c.chunk_index`,
        [tenant],
      );
      const props = await pool.query(
        `SELECT c.chunk_index, p.content, e.embedding::text AS embedding, e.model,
                to_jsonb(f) - 'id' - 'tenant_id' - 'subject_id' - 'created_at' AS fact_context
         FROM propositions p
         JOIN chunks c ON c.id = p.chunk_id
         LEFT JOIN embeddings e ON e.source_id = p.id AND e.source_type = 'proposition'
         LEFT JOIN fact_context f ON f.subject_id = p.id AND f.subject_type = 'proposition'
         WHERE p.tenant_id = $1 ORDER BY c.chunk_index, p.content`,
        [tenant],
      );
      return { doc: doc.rows[0]!.doc, stamped: doc.rows[0]!.stamped as boolean, chunks: chunks.rows, props: props.rows };
    };
    const off = await snapshot(OFF);
    const on = await snapshot(ON);

    expect(off.chunks.length).toBeGreaterThan(1);
    expect(on.chunks).toEqual(off.chunks);
    expect(off.props.length).toBe(layer2 ? off.chunks.length * 2 : 0);
    expect(on.props).toEqual(off.props);
    if (layer2) {
      expect(off.props.every((p) => p.embedding !== null && p.fact_context !== null)).toBe(true);
      expect(new Set(off.props.map((p) => p.fact_context.epistemic_status))).toEqual(new Set(["decided", "opinion"]));
    }
    expect(on.doc).toEqual(off.doc);
    expect([off.stamped, on.stamped]).toEqual([false, true]);
  });
});
