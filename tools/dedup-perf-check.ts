/**
 * plan-workstream-7.md Phase 3 perf deliverable: writeDocument and getDedupState p50/p95 on the
 * dedicated test DB (N >= 500), plus lookup latency under pool-sized concurrency (D14). A measurement,
 * not a CI gate. Run: doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test \
 *   npx tsx tools/dedup-perf-check.ts [N]
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { PgDocumentStore } from "../packages/indexing/src/adapters/postgres/pg-document-store.js";
import assertSafeTestPostgres from "./assert-safe-test-postgres.js";
import { contentSha256 } from "../packages/indexing/src/domain/dedup.js";
import type { DocumentWrite } from "../packages/indexing/src/domain/dtos.js";

const N = Number(process.argv[2] ?? 500);
const POOL_MAX = 10;
const DIR = path.resolve("packages/indexing/src/adapters/postgres/migrations");
const MIGS = [1, 2, 3, 4, 5, 6, 14, 15].map((n) => String(n).padStart(4, "0"));


/** Refuses (throws) unless the env names a scratch DB; called before any connection or DROP. */
export function assertPerfCheckSafe(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.POSTGRES_DB || !env.POSTGRES_USER) throw new Error("dedup-perf-check: POSTGRES_DB and POSTGRES_USER are required (scratch database only)");
  assertSafeTestPostgres();
}

const pct = (xs: number[], p: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;
const report = (label: string, xs: number[]): void => {
  console.log(`${label}: n=${xs.length} p50=${pct(xs, 0.5).toFixed(2)}ms p95=${pct(xs, 0.95).toFixed(2)}ms`);
};
async function time(fn: () => Promise<unknown>): Promise<number> {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}
const doc = (i: number, fp?: string): DocumentWrite => ({
  source: "confluence", sourceID: `perf-${i}`, sourceUrl: "https://example.test/p", title: `T${i}`,
  content: `body ${i}`, metadata: { format: "markdown" },
  ...(fp ? { ingestFingerprint: fp } : {}),
  chunks: [{
    id: randomUUID(), content: `body ${i}`, chunkIndex: 0, tokenCount: 2, metadata: {},
    embedding: Array.from({ length: 384 }, (_, k) => k / 1000), embeddingModel: "perf",
    factContext: { scopes: ["global"], scopeSource: "inherited", assertedAt: "2026-01-01T00:00:00Z", trustTier: 2, sensitivity: "internal", epistemicStatus: "stated", components: [] },
    propositions: [],
  }],
});


async function main(): Promise<void> {
  assertPerfCheckSafe();
  const pool = new Pool({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    max: POOL_MAX,
    connectionTimeoutMillis: 5000,
  });
  const store = new PgDocumentStore({ default: pool } as never, { resolve: async () => ({ ok: true, dbTarget: null }) } as never);
  const tenant = randomUUID();

  try {
    for (const t of ["fact_supersessions", "propositions", "fact_context", "embeddings", "chunks", "documents"]) await pool.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
    for (const m of MIGS) {
      await pool.query(readFileSync(path.join(DIR, readdirSync(DIR).find((x) => x.startsWith(m))!), "utf-8"));
    }
    await pool.query(readFileSync(path.join(DIR, "0020_add_document_ingest_fingerprint.sql"), "utf-8"));

    const base: number[] = [], stamped: number[] = [], lookups: number[] = [];
    for (let i = 0; i < N; i++) base.push(await time(() => store.writeDocument(tenant, doc(i))));
    for (let i = 0; i < N; i++) stamped.push(await time(() => store.writeDocument(tenant, doc(i, "fp"))));
    for (let i = 0; i < N; i++) {
      const d = doc(i);
      lookups.push(await time(() => store.getDedupState(tenant, "confluence", d.sourceID, { contentSha256: contentSha256(d.content), title: d.title, sourceUrl: d.sourceUrl, metadata: d.metadata }, 2000)));
    }
    report("writeDocument (insert, NULL stamp)", base);
    report("writeDocument (update, stamped)", stamped);
    report("getDedupState (sequential)", lookups);

    const conc: number[] = [];
    await Promise.all(Array.from({ length: POOL_MAX * 4 }, async (_, i) => {
      const d = doc(i % N);
      conc.push(await time(() => store.getDedupState(tenant, "confluence", d.sourceID, { contentSha256: contentSha256(d.content), title: d.title, sourceUrl: d.sourceUrl, metadata: d.metadata }, 2000)));
    }));
    report(`getDedupState (${POOL_MAX * 4} in flight, pool max ${POOL_MAX})`, conc);
  } finally {
    for (const t of ["fact_supersessions", "propositions", "fact_context", "embeddings", "chunks", "documents"]) await pool.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
    await pool.end();
  }
}

// Only run when invoked directly, so the unit test can import the guard.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
