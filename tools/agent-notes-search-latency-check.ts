/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-condition, @typescript-eslint/no-unnecessary-type-assertion, security/detect-object-injection -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// #lizard forgives global
/**
 * docs/plans/plan-agent-notes.md "Phase 5 closing steps": scheduled benchmark of search latency with a 5,000-note
 * corpus of source `agent-notes`. A MEASUREMENT run by the owner (cron or by hand), NOT a PR gate, never run in CI.
 *
 * Seeds N one-chunk notes (scopes ["note:_"], tier 3, internal, as `RememberNote` would store them) for a fresh
 * tenant through PgDocumentStore, then times PgIndexQuery.searchCandidates (the retrieval stage of knowhow_search,
 * dense plus keyword arms) with the note content as query text, and prints p50/p95. Seeded rows are deleted at the end.
 *
 * Scratch database only (assertSafeTestPostgres: the name must contain the word "test" or "ci"), migrations applied
 * (`pnpm run migrate:apply`). It must NEVER be pointed at a real instance. Usage:
 *   doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test pnpm run bench:agent-notes -- [--notes 5000] [--reps 50]
 * Recorded result goes in docs/ops/hosting.md "Agent notes"; budget: p95 under 500 ms at 5,000 notes (a flagged
 * assumption, revisit with the first real run).
 */
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { AgeGraphStore, PgDocumentStore, PgIndexQuery, type DocumentWrite } from "@knowhow/indexing";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant } from "@knowhow/tenancy";

import assertSafeTestPostgres from "./assert-safe-test-postgres.js";

const DIMENSIONS = 384;

export function parseArgs(argv: readonly string[]): { notes: number; reps: number } {
  const out = { notes: 5000, reps: 50 };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (flag === "--") { i -= 1; continue; }
    const n = Number(argv[i + 1]);
    if ((flag !== "--notes" && flag !== "--reps") || !Number.isInteger(n) || n <= 0) throw new Error(`bad argument ${JSON.stringify(flag)} ${JSON.stringify(argv[i + 1])}`);
    out[flag === "--notes" ? "notes" : "reps"] = n;
  }
  return out;
}

/** Nearest-rank percentile of an unsorted sample. */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) throw new Error("percentile of an empty sample");
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const unitVector = (): number[] => {
  const v = Array.from({ length: DIMENSIONS }, () => Math.random() * 2 - 1);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
};

const noteContent = (i: number): string => `Agent note: topic${i % 50} service${i % 97} uses retry policy ${i} with backoff; see module${i % 211}.`;

function buildNote(i: number, author: string): DocumentWrite {
  return {
    source: "agent-notes",
    sourceID: `agent-notes:${author}/bench/note-${i}`,
    sourceUrl: null,
    title: `Bench note ${i}`,
    content: noteContent(i),
    metadata: { format: "plaintext" },
    chunks: [{
      id: randomUUID(), content: noteContent(i), chunkIndex: 0, tokenCount: 20, metadata: {}, embedding: unitVector(), embeddingModel: "synthetic-random-unit",
      factContext: { scopes: ["note:_"], scopeSource: "explicit" as const, assertedAt: new Date().toISOString(), trustTier: 3 as const, sensitivity: "internal" as const, epistemicStatus: "stated" as const, components: [] },
      propositions: [],
    }],
  };
}

// #lizard forgives
async function main(): Promise<number> {
  let args: { notes: number; reps: number };
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`agent-notes-search-latency-check: ${(e as Error).message}\nusage: pnpm run bench:agent-notes -- [--notes 5000] [--reps 50]`);
    return 1;
  }
  if (!process.env.POSTGRES_DB || !process.env.POSTGRES_USER) { console.error("agent-notes-search-latency-check: POSTGRES_DB and POSTGRES_USER are required (scratch database only)"); return 1; }
  assertSafeTestPostgres();

  const pool = new Pool({ host: process.env.POSTGRES_HOST ?? "localhost", port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD, connectionTimeoutMillis: 5_000 });
  const pools = { default: pool };
  const tenantResolver = new PgTenantResolver(pool);
  const store = new PgDocumentStore(pools, tenantResolver);
  const query = new PgIndexQuery(pools, tenantResolver, new AgeGraphStore(pools, tenantResolver));
  let tenant: string | undefined;
  const author = randomUUID();
  let seeded = 0;
  try {
    tenant = (await new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) }).execute({ key: `notes-bench-${randomUUID().slice(0, 8)}`, name: "agent notes bench" })).tenant.id;
    for (; seeded < args.notes; seeded += 1) await store.writeDocument(tenant, buildNote(seeded, author));
    await pool.query("ANALYZE embeddings");
    const run = (i: number) => query.searchCandidates({
      tenantId: tenant!, viewer: null, vector: unitVector(), queryText: `topic${i % 50} service${i % 97} retry policy`, sourceTypes: ["chunk"], accessLevel: "internal",
      asOf: new Date().toISOString(), includeSuperseded: false, includeExpired: false, limit: 50,
    });
    await run(0); // warm
    const ms: number[] = [];
    let empty = 0;
    for (let r = 0; r < args.reps; r += 1) {
      const t = performance.now();
      const hits = await run(r);
      ms.push(performance.now() - t);
      if (hits.length === 0) empty += 1;
    }
    console.info(JSON.stringify({ check: "agent-notes-search-latency", notes: args.notes, reps: args.reps, p50Ms: percentile(ms, 50), p95Ms: percentile(ms, 95), maxMs: Math.max(...ms), emptyResults: empty }, null, 2));
    return 0;
  } finally {
    if (tenant !== undefined) for (let i = 0; i < seeded; i += 1) await store.deleteDocument(tenant, "agent-notes", `agent-notes:${author}/bench/note-${i}`);
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(); } catch (error) { console.error("agent-notes-search-latency-check: unexpected failure", error); process.exitCode = 1; }
}
