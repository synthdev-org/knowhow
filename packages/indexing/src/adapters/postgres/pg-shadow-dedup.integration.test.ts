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
import { TreeSitterCodeParser } from "@knowhow/code-analysis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import { DefaultChunker } from "../../domain/chunking/default-chunker.js";
import type { DedupOutcome, IndexDocumentInput } from "../../domain/dtos.js";
import { resolveEffectivePolicy, sourcePolicyDefault } from "../../domain/container-indexing-policy.js";
import type { GraphStore } from "../../domain/ports.js";
import { IndexDocument } from "../../app/index-document.js";
import { PgContainerIndexingPolicyStore } from "./pg-container-indexing-policy-store.js";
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
  "0023_add_document_container_policy_stamp", "0027_documents_visibility", "0028_documents_expires_at", "0029_create_memory_costing_settings", "0030_memory_costing_capture_allowed", "0031_documents_group_visibility", "0032_memory_costing_reflect",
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
    code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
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
  ...(dedup ? { dedup: { store, chunkerId: "c", salt: "" }, onDedupOutcome: (o: DedupOutcome) => outcomes.push(o) } : {}),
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

  it("counts an unchanged TypeScript file with entities as shadow_would_skip on re-delivery", async () => {
    const codeParser = new TreeSitterCodeParser();
    await codeParser.preloadLanguage("typescript");
    const graphWrites: unknown[] = [];
    const codeUseCase = new IndexDocument({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, {
        code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
      }),
      enricher: { enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }) } as unknown as Enricher,
      embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
      tenantResolver,
      documentStore: store,
      graphStore: { upsertEntities: async (e: unknown) => void graphWrites.push(e) } as unknown as GraphStore,
      containerIndexingPolicyResolver: {
        resolve: async () => resolveEffectivePolicy({ tenant: { layer2Enabled: false, layer4Enabled: true }, sourceDefault: sourcePolicyDefault("code", "typescript") }),
      },
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 5_000_000 },
      dedup: { store, chunkerId: "c", salt: "" },
      onDedupOutcome: (o) => outcomes.push(o),
    });
    const file: IndexDocumentInput = {
      ...input("r:main:a.ts", "export function alpha() {\n  return 1;\n}\n"),
      source: "code",
      format: "code",
      metadata: { language: "typescript", path: "a.ts", repo: "r", branch: "main" },
    };
    outcomes.length = 0;

    await codeUseCase.execute(file);
    await codeUseCase.execute(file);

    expect(graphWrites).toHaveLength(2);
    expect(outcomes.map((o) => [o.decision, o.stamp])).toEqual([["write_no_state", "stamped"], ["shadow_would_skip", "stamped"]]);
  });

  it("enforce: a re-delivery leaves chunk ids unchanged and advances updated_at", async () => {
    const enforce = new IndexDocument({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, {
        plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
      }),
      enricher: { enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }) } as unknown as Enricher,
      embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
      tenantResolver,
      documentStore: store,
      graphStore: { upsertEntities: async () => {} } as unknown as GraphStore,
      containerIndexingPolicyResolver: {
        resolve: async () => resolveEffectivePolicy({ tenant: { layer2Enabled: false, layer4Enabled: false }, sourceDefault: sourcePolicyDefault("confluence") }),
      },
      dedup: { store, chunkerId: "c", salt: "", mode: "enforce" },
      onDedupOutcome: (o) => outcomes.push(o),
    });
    const snapshot = async (id: string) =>
      (await pool.query<{ updated_at: Date; chunk_ids: string[] }>(
        `SELECT d.updated_at, array_agg(c.id::text ORDER BY c.chunk_index) AS chunk_ids
         FROM documents d JOIN chunks c ON c.document_id = d.id WHERE d.id = $1 GROUP BY d.updated_at`,
        [id],
      )).rows[0]!;
    const first = await enforce.execute(input("enforced"));
    await pool.query("UPDATE documents SET updated_at = updated_at - interval '1 minute' WHERE id = $1", [first.documentId]);
    const before = await snapshot(first.documentId);
    outcomes.length = 0;

    await expect(enforce.execute(input("enforced"))).resolves.toEqual(first);

    const after = await snapshot(first.documentId);
    expect(outcomes.map((o) => o.decision)).toEqual(["unchanged_skip"]);
    expect(after.chunk_ids).toEqual(before.chunk_ids);
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
    expect(await store.touchUnchanged(TENANT, first.documentId, "another-stamp", 2000)).toBe(false);
    const { rows } = await pool.query<{ ingest_fingerprint: string }>("SELECT ingest_fingerprint FROM documents WHERE id = $1", [first.documentId]);
    expect(await store.touchUnchanged(randomUUID(), first.documentId, rows[0]!.ingest_fingerprint, 2000)).toBe(false);
    // F2: a touch carrying an expiry refreshes expires_at; one without keeps the stored value.
    const expiryOf = async () => (await pool.query<{ e: string | null }>("SELECT expires_at::text AS e FROM documents WHERE id = $1", [first.documentId])).rows[0]!.e;
    expect(await store.touchUnchanged(TENANT, first.documentId, rows[0]!.ingest_fingerprint, 2000, "2031-01-01T00:00:00.000Z")).toBe(true);
    const refreshed = await expiryOf();
    expect(new Date(refreshed!).toISOString()).toBe("2031-01-01T00:00:00.000Z");
    expect(await store.touchUnchanged(TENANT, first.documentId, rows[0]!.ingest_fingerprint, 2000)).toBe(true);
    expect(await expiryOf()).toBe(refreshed);
  });

  it("confirmIngest stamps only the version it was given, and only for its own tenant", async () => {
    const write = () =>
      store.writeDocument(TENANT, { source: "confluence", sourceID: "confirm", sourceUrl: null, title: "t", content: "c", metadata: {}, chunks: [] });
    const stampOf = async () =>
      (await pool.query<{ ingest_fingerprint: string | null }>("SELECT ingest_fingerprint FROM documents WHERE tenant_id = $1 AND source_id = 'confirm'", [TENANT])).rows[0]!.ingest_fingerprint;
    const old = await write();
    const current = await write();

    expect(await store.confirmIngest(TENANT, old.documentId, old.rowVersion, "fp", 2000)).toBe(false);
    expect(await store.confirmIngest(randomUUID(), current.documentId, current.rowVersion, "fp", 2000)).toBe(false);
    expect(await stampOf()).toBeNull();
    expect(await store.confirmIngest(TENANT, current.documentId, current.rowVersion, "fp", 2000)).toBe(true);
    expect(await stampOf()).toBe("fp");
  });

  it("a policy change between write and confirm leaves no stamp", async () => {
    const written = await store.writeDocument(TENANT, { source: "confluence", sourceID: "flip", sourceUrl: null, title: "t", content: "c", metadata: {}, containerKey: "SPACE", chunks: [] });

    await new PgContainerIndexingPolicyStore({ default: pool } as unknown as TenantPoolMap, tenantResolver)
      .set(TENANT, "confluence", "SPACE", { llmEnrichment: false });

    expect(await store.confirmIngest(TENANT, written.documentId, written.rowVersion, "fp", 2000)).toBe(false);
  });
});
