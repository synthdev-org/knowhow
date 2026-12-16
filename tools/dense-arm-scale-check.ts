// Workstream 5 Phase 1 (docs/plans/plan-workstream-5.md): reproducible
// measurement of the dense (vector) candidate arm at realistic scale. A
// MEASUREMENT ARTIFACT, not a gated test (same status as W3 Phase 6's scale
// check) — the pure helpers below are unit-tested; the run is manual.
//
// What it records, per seeded size: pgvector `extversion`; p50/p95 of the
// shipped `PgIndexQuery.searchCandidates` at limit 50/150/500 (warm); an
// exact-kNN baseline (`enable_indexscan`/`enable_bitmapscan` off, brute-force
// ORDER BY embedding <=> $1) and ANN recall@limit against it; index vs table
// size. After the last size it adds a two-tenant shape: a small tenant inside
// the large tenant's global HNSW index, reporting how many of its (at most 50)
// rows come back (the filter-after-ANN starvation case).
//
// Seeding goes through @knowhow/indexing's barrel-exported PgDocumentStore
// (architecture rules 11/14 — never raw INSERTs into module tables). The
// exact baseline is a READ-ONLY SELECT against `embeddings` (the plan's
// explicit requirement; no write, tenant-scoped under RLS).
//
// PLAN CAPTURE (the shipped SQL is deliberately NOT exported): enable
// auto_explain on the scratch DB only, then run this tool and read the
// server log for the statement that references `idx_embeddings_hnsw`:
//   ALTER DATABASE <scratch> SET session_preload_libraries = 'auto_explain';
//   ALTER DATABASE <scratch> SET auto_explain.log_min_duration = 0;
//   ALTER DATABASE <scratch> SET auto_explain.log_analyze = on;
// (new sessions pick it up; `ALTER DATABASE ... RESET ALL` afterwards). The
// plan is "index" if `idx_embeddings_hnsw` appears, "hash/seq join" otherwise.
//
// Usage (scratch DB only — assertSafeTestPostgres needs "test" or "ci" in the name;
// migrations must already be applied, `pnpm run migrate:apply`):
//   POSTGRES_DB=knowhow_test_p6_scale pnpm run scale:dense-arm -- \
//     [--sizes 50000,200000,500000] [--reps 20] [--queries 20] [--json <path>]
//     [--ef-search 40,64,100,200,400] [--iterative-scan relaxed_order,strict_order]
// (Phase 4 sweep: each value is an extra arm through PgIndexQuery's knobs-on
// statement; per-arm p50/p95, recall vs exact, short-return rate.)
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import {
  PgDocumentStore,
  PgIndexQuery,
  AgeGraphStore,
  ITERATIVE_SCAN_MODES,
  type DocumentWrite,
  type IterativeScanMode,
} from "@knowhow/indexing";
import { ARM_CONCURRENCY, recallAtK } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import assertSafeTestPostgres from "./assert-safe-test-postgres.js";

const DIMENSIONS = 384;
const CHUNKS_PER_DOC = 50; // mirrors W3's scale check (10,000 docs x 50)
const LIMITS = [50, 150, 500] as const;
const DEFAULT_SIZES = [50_000, 200_000, 500_000];

// --- Pure helpers (unit-tested) ----------------------------------------------

export interface ScaleArgs {
  sizes: number[];
  reps: number;
  queries: number;
  /** Phase 4 sweep: each entry is one knobs-on arm (empty ⇒ shipped statement only). */
  efSearch: number[];
  iterativeScan: IterativeScanMode[];
  /** Parsed only (plan-workstream-6 1b scheduler is D9-gated); default is production's ARM_CONCURRENCY. */
  armConcurrency: number;
  jsonPath?: string;
}

function positiveInt(flag: string, raw: string | undefined): number {
  const n = Number(raw);
  if (raw === undefined || !Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} requires a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function positiveIntList(flag: string, value: string | undefined): number[] {
  return (value ?? "").split(",").map((s) => positiveInt(flag, s));
}

function iterativeScanList(value: string | undefined): IterativeScanMode[] {
  return (value ?? "").split(",").map((s) => {
    if (!(ITERATIVE_SCAN_MODES as readonly string[]).includes(s) || s === "off") {
      throw new Error(`--iterative-scan entries must be relaxed_order|strict_order, got ${JSON.stringify(s)}`);
    }
    return s as IterativeScanMode;
  });
}

function ascendingSizes(value: string | undefined): number[] {
  const sizes = positiveIntList("--sizes", value);
  if (sizes.some((s, j) => j > 0 && s <= sizes[j - 1]!)) {
    throw new Error("--sizes must be strictly ascending (seeding is cumulative)");
  }
  return sizes;
}

export function parseScaleArgs(argv: readonly string[]): ScaleArgs {
  const args: ScaleArgs = { sizes: DEFAULT_SIZES, reps: 20, queries: 20, efSearch: [], iterativeScan: [], armConcurrency: ARM_CONCURRENCY };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--") {
      continue;
    }
    if (flag === "--sizes") {
      args.sizes = ascendingSizes(value);
    } else if (flag === "--reps") {
      args.reps = positiveInt(flag, value);
    } else if (flag === "--queries") {
      args.queries = positiveInt(flag, value);
    } else if (flag === "--ef-search") {
      args.efSearch = positiveIntList(flag, value);
    } else if (flag === "--iterative-scan") {
      args.iterativeScan = iterativeScanList(value);
    } else if (flag === "--arm-concurrency") {
      args.armConcurrency = positiveInt(flag, value);
    } else if (flag === "--json") {
      if (value === undefined) {
        throw new Error("--json requires a path");
      }
      args.jsonPath = value;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(flag)}`);
    }
    i += 1;
  }
  return args;
}

/** Nearest-rank percentile (p in (0,100]) of an unsorted sample. */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) {
    throw new Error("percentile of an empty sample");
  }
  if (!(p > 0 && p <= 100)) {
    throw new Error(`percentile p must be in (0, 100], got ${p}`);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

/** |ann ∩ exactTopK| / k, with k = exact.length (an exact set shorter than the
 * requested limit means the table held fewer rows; recall is vs what exists). */
export function recallAtExactSize(ann: readonly string[], exact: readonly string[]): number {
  return exact.length === 0 ? 0 : recallAtK(ann, new Set(exact), exact.length);
}

/** Random unit vector — synthetic, so recall is a property of the index
 * structure on unstructured data (a hard case for HNSW), not of any corpus. */
export function randomUnitVector(dims: number, rand: () => number = Math.random): number[] {
  const v = Array.from({ length: dims }, () => rand() * 2 - 1);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

// --- Measurement run (manual) --------------------------------------------------

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - start };
}

async function main(): Promise<number> {
  let args: ScaleArgs;
  try {
    args = parseScaleArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `dense-arm-scale-check: ${error instanceof Error ? error.message : String(error)}\n` +
        "usage: pnpm run scale:dense-arm -- [--sizes a,b,c] [--reps n] [--queries n] [--ef-search a,b] [--iterative-scan relaxed_order,strict_order] [--json <path>]",
    );
    return 1;
  }
  if (!process.env.POSTGRES_DB || !process.env.POSTGRES_USER) {
    console.error("dense-arm-scale-check: POSTGRES_DB and POSTGRES_USER are required (scratch database only)");
    return 1;
  }
  assertSafeTestPostgres();

  const pool = new Pool({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    connectionTimeoutMillis: 5_000,
  });
  const pools = { default: pool };

  try {
    const tenantResolver = new PgTenantResolver(pool);
    const provision = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const runID = randomUUID().slice(0, 8);
    const large = (await provision.execute({ key: `dense-scale-large-${runID}`, name: "dense scale large" })).tenant.id;
    const small = (await provision.execute({ key: `dense-scale-small-${runID}`, name: "dense scale small" })).tenant.id;

    const documentStore = new PgDocumentStore(pools, tenantResolver);
    const graph = new AgeGraphStore(pools, tenantResolver);
    // Arm 0 is the shipped statement (no knobs); every other arm goes through
    // PgIndexQuery's options so the knobs-on SQL is what gets measured.
    const arms: Array<{ name: string; q: PgIndexQuery }> = [
      { name: "shipped", q: new PgIndexQuery(pools, tenantResolver, graph) },
      ...args.efSearch.map((ef) => ({
        name: `ef${ef}`,
        q: new PgIndexQuery(pools, tenantResolver, graph, undefined, { efSearch: ef }),
      })),
      ...args.iterativeScan.map((m) => ({
        name: m,
        q: new PgIndexQuery(pools, tenantResolver, graph, undefined, { iterativeScan: m }),
      })),
    ];

    const extversion = (await pool.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).rows[0]
      ?.extversion as string | undefined;
    console.info(`dense-arm-scale-check: pgvector extversion=${extversion ?? "NOT INSTALLED"}`);

    let docSeq = 0;
    let seeded = 0;
    const seedTo = async (tenantID: string, target: number, counter: () => number, add: (n: number) => void) => {
      while (counter() < target) {
        await documentStore.writeDocument(tenantID, buildDoc(docSeq++));
        add(CHUNKS_PER_DOC);
      }
    };
    const queries = Array.from({ length: args.queries }, () => randomUnitVector(DIMENSIONS));

    const searchIds = async (
      tenantId: string,
      vector: number[],
      limit: number,
      indexQuery: PgIndexQuery,
    ): Promise<string[]> => {
      const hits = await indexQuery.searchCandidates({
        tenantId,
        vector,
        queryText: "",
        sourceTypes: ["chunk"],
        accessLevel: "internal",
        asOf: new Date().toISOString(),
        includeSuperseded: false,
        includeExpired: false,
        limit,
      });
      return hits.map((h) => h.ref.id);
    };

    const exactIds = async (tenantId: string, vector: number[], limit: number): Promise<string[]> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantId]);
        await client.query("SET LOCAL enable_indexscan = off");
        await client.query("SET LOCAL enable_bitmapscan = off");
        const res = await client.query(
          `SELECT source_id FROM embeddings
            WHERE tenant_id = $1 AND source_type = 'chunk'
            ORDER BY embedding <=> $2::vector LIMIT $3`,
          [tenantId, `[${vector.join(",")}]`, limit],
        );
        await client.query("COMMIT");
        return res.rows.map((r) => r.source_id as string);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };

    const report: Record<string, unknown> = { pgvectorExtversion: extversion, sizes: [] as unknown[] };
    for (const size of args.sizes) {
      await seedTo(large, size, () => seeded, (n) => (seeded += n));
      await pool.query("ANALYZE embeddings");
      console.info(`dense-arm-scale-check: seeded ${seeded} chunks; measuring`);

      const perLimit: Record<string, Record<string, unknown>> = {};
      for (const limit of LIMITS) {
        const exactMs: number[] = [];
        const exacts: string[][] = [];
        for (const q of queries) {
          const exact = await timed(() => exactIds(large, q, limit));
          exactMs.push(exact.ms);
          exacts.push(exact.value);
        }
        for (const arm of arms) {
          await searchIds(large, queries[0]!, limit, arm.q); // warm
          const annMs: number[] = [];
          for (let r = 0; r < args.reps; r += 1) {
            annMs.push((await timed(() => searchIds(large, queries[r % queries.length]!, limit, arm.q))).ms);
          }
          const recalls: number[] = [];
          let short = 0;
          for (const [i, q] of queries.entries()) {
            const ids = await searchIds(large, q, limit, arm.q);
            recalls.push(recallAtExactSize(ids, exacts[i]!));
            if (ids.length < exacts[i]!.length) {
              short += 1;
            }
          }
          (perLimit[arm.name] ??= {})[limit] = {
            annP50Ms: percentile(annMs, 50),
            annP95Ms: percentile(annMs, 95),
            exactP50Ms: percentile(exactMs, 50),
            exactP95Ms: percentile(exactMs, 95),
            recallMean: recalls.reduce((s, x) => s + x, 0) / recalls.length,
            recallMin: Math.min(...recalls),
            shortReturnRate: short / queries.length,
          };
        }
      }
      const sizes = (
        await pool.query(
          `SELECT pg_relation_size('embeddings') AS table_bytes,
                  pg_total_relation_size('embeddings') AS total_bytes,
                  pg_relation_size(to_regclass('idx_embeddings_hnsw')) AS hnsw_bytes`,
        )
      ).rows[0];
      (report.sizes as unknown[]).push({ chunks: seeded, perLimit, sizes });
      console.info(JSON.stringify({ chunks: seeded, perLimit, sizes }, null, 2));
    }

    // Two-tenant shape: one small tenant (one document) inside the large index.
    await documentStore.writeDocument(small, buildDoc(docSeq++));
    const smallCounts: Record<string, Record<string, number>> = {};
    for (const arm of arms) {
      for (const limit of LIMITS) {
        const counts: number[] = [];
        for (const q of queries) {
          counts.push((await searchIds(small, q, limit, arm.q)).length);
        }
        (smallCounts[arm.name] ??= {})[limit] = counts.reduce((s, x) => s + x, 0) / counts.length;
      }
    }
    report.smallTenant = { rows: CHUNKS_PER_DOC, meanReturnedByLimit: smallCounts, largeChunks: seeded };
    console.info(`dense-arm-scale-check: small tenant mean rows returned (of ${CHUNKS_PER_DOC})`, smallCounts);

    if (args.jsonPath) {
      mkdirSync(path.dirname(args.jsonPath), { recursive: true });
      writeFileSync(args.jsonPath, JSON.stringify(report, null, 2));
    }
    return 0;
  } finally {
    await pool.end();
  }
}

function buildDoc(seq: number): DocumentWrite {
  const now = new Date().toISOString();
  return {
    source: "dense-scale-check",
    sourceID: `doc-${seq}`,
    sourceUrl: null,
    title: `scale doc ${seq}`,
    content: `scale doc ${seq}`,
    metadata: { format: "plaintext" },
    chunks: Array.from({ length: CHUNKS_PER_DOC }, (_, i) => ({
      id: randomUUID(),
      content: `scale doc ${seq} chunk ${i}`,
      chunkIndex: i,
      tokenCount: 8,
      metadata: {},
      embedding: randomUnitVector(DIMENSIONS),
      embeddingModel: "synthetic-random-unit",
      factContext: {
        scopes: [],
        scopeSource: "inherited" as const,
        assertedAt: now,
        trustTier: 2 as const,
        sensitivity: "internal" as const,
        epistemicStatus: "stated" as const,
        components: [],
      },
      propositions: [],
    })),
  };
}

// Only run when invoked directly, so the unit test can import the helpers.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error("dense-arm-scale-check: unexpected failure", error);
    process.exitCode = 1;
  }
}
