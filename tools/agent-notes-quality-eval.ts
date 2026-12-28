/* eslint-disable @typescript-eslint/no-non-null-assertion, security/detect-object-injection -- measurement script; repo typecheck is authoritative */
// #lizard forgives global
/**
 * docs/plans/plan-agent-memory.md "Quality bar", deterministic part. A MEASUREMENT run, NOT a PR gate: it reports numbers and
 * invents no threshold. Reports (1) seeded recall, duplicate and conflict rate with beliefs off and on (reuses
 * agent-notes-noise-check; "on" is a stand-in model, an upper bound), (2) write-then-read latency: RememberNote -> real
 * PgPushInboxStore + DeliverPushEvents drain + DocumentIngestService/PgDocumentStore -> first searchCandidates hit, and
 * (3) cost per tenant per period: priced fake-model usage rows written through PgUsageRecorder, read back through
 * GetUsageSummary + summarizeObservationsSpend (the readout's own functions). Fake embedder (hashed bag-of-words); NO real
 * model, NO real embedder, NO scale run. Scratch DB only (assertSafeTestPostgres), migrations applied. Usage:
 *   doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test pnpm run eval:agent-notes-quality -- [--k 5] [--writes 20]
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { DeliverPushEvents, IngestSourcedPushEvent, PgPushInboxStore, PushInboxStatusReader, SYSTEM_RANDOM_SOURCE } from "../packages/connectors/runtime/src/index.js";
import { agentNotesSourcedPushSource } from "../packages/agent-notes/src/index.js";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentCatalog, PgDocumentStore, PgIndexQuery } from "@knowhow/indexing";
import { GetUsageSummary, PgUsageQuery, PgUsageRecorder, summarizeObservationsSpend, type UsageSummaryRow } from "@knowhow/llm-usage";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant } from "@knowhow/tenancy";

import { loadAgentNotesConfig } from "../apps/server/src/config/agent-notes.config.js";
import { composeAgentNotesUseCases } from "../apps/server/src/agent-notes-runtime/compose-agent-notes.js";
import { withAgentNotesContextDefaults } from "../apps/server/src/agent-notes-runtime/context-defaults.js";
import assertSafeTestPostgres from "./assert-safe-test-postgres.js";
import { percentile } from "./agent-notes-search-latency-check.js";
import { checkFixture, hashVector, measureNoise, type NoiseSet } from "./agent-notes-noise-check.js";

export function parseArgs(argv: readonly string[]): { k: number; writes: number } {
  const out = { k: 5, writes: 20 };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (flag === "--") { i -= 1; continue; }
    const n = Number(argv[i + 1]);
    if ((flag !== "--k" && flag !== "--writes") || !Number.isInteger(n) || n <= 0) throw new Error(`bad argument ${JSON.stringify(flag)} ${JSON.stringify(argv[i + 1])}`);
    out[flag === "--k" ? "k" : "writes"] = n;
  }
  return out;
}

export function latencySummary(samplesMs: readonly number[]): { n: number; p50Ms: number; p95Ms: number; maxMs: number } {
  return { n: samplesMs.length, p50Ms: percentile(samplesMs, 50), p95Ms: percentile(samplesMs, 95), maxMs: Math.max(...samplesMs) };
}

/** Cost per tenant from ledger rows grouped by call site, through the readout's own summing function. */
export function tenantCost(rows: readonly UsageSummaryRow[]): { spendUsd: number; unpriced: boolean; callCount: number } {
  const o = summarizeObservationsSpend([...rows]);
  return { spendUsd: o.lowerBoundMicroUsd / 1_000_000, unpriced: o.unpriced, callCount: o.callCount };
}

async function measureWriteToRead(pool: Pool, writes: number): Promise<ReturnType<typeof latencySummary>> {
  const pools = { default: pool };
  const resolver = new PgTenantResolver(pool);
  const pushInboxStore = new PgPushInboxStore(pools, resolver);
  const documentCatalog = new PgDocumentCatalog(pools, resolver);
  const store = new PgDocumentStore(pools, resolver);
  const ingestDoc = new DocumentIngestService({
    chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter((w) => w !== "").length }),
    enricher: { enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }), extractPropositions: async () => [], summarizeCluster: async () => { throw new Error("n/a"); }, extractEntities: async () => ({ entities: [], relationships: [] }), summarizeCommunity: async () => { throw new Error("n/a"); } },
    embedder: { embed: async (t: string) => hashVector(t), dimensions: 384, model: "hashed-bow" },
    tenantResolver: resolver,
    documentStore: store,
    graphStore: new AgeGraphStore(pools, resolver),
    containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, resolver),
  });
  const clock = { now: () => new Date() };
  const deliver = new DeliverPushEvents({ pushInboxStore, documentIngest: ingestDoc, resolveContextDefaults: withAgentNotesContextDefaults(async (ref) => { throw new Error(`webhook branch ${ref}`); }), clock, randomSource: SYSTEM_RANDOM_SOURCE, onInboxDrainTick: () => undefined, onRowParked: () => undefined, sourcedSources: [agentNotesSourcedPushSource] });
  const config = { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true", AGENT_NOTES_PRIVATE_ENABLED: "true" }), port: 0 };
  const useCases = composeAgentNotesUseCases({
    config,
    ingest: new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] }),
    inboxStatus: new PushInboxStatusReader({ pushInboxStore, source: agentNotesSourcedPushSource.source, containerRef: agentNotesSourcedPushSource.containerRef, clock }),
    documentCatalog,
    metrics: new Proxy({}, { get: () => () => undefined }) as never,
  });
  const query = new PgIndexQuery(pools, resolver, new AgeGraphStore(pools, resolver));
  const tenant = (await new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) }).execute({ key: `notes-lat-${randomUUID().slice(0, 8)}`, name: "agent notes latency" })).tenant.id;
  const author = randomUUID();
  const samples: number[] = [];
  try {
    for (let i = 0; i < writes; i++) {
      const token = `zq${[...randomUUID().slice(0, 8)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("")}`; // letters only: the keyword arm splits digit runs
      const body = `Latency probe ${token} about topic${i % 7}`;
      const t0 = performance.now();
      const r = await useCases.remember.execute({ tenantId: tenant, authorUuid: author, authorDisplayName: "eval", key: `lat/${i}`, payload: { title: `probe ${i}`, body }, visibility: "org" });
      if (!r.ok) throw new Error(`remember rejected: ${JSON.stringify(r)}`);
      // The real scheduler ticks again until the row is applied; poll the same way (25 ms between drains, counted in the sample).
      let found = false;
      for (let attempt = 0; attempt < 40 && !found; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 25));
        await deliver.execute();
        const hits = await query.searchCandidates({ tenantId: tenant, viewer: `user:${author}`, vector: hashVector(body), queryText: token, sourceTypes: ["chunk"], accessLevel: "confidential", asOf: new Date().toISOString(), includeSuperseded: false, includeExpired: false, limit: 50 });
        found = hits.some((h) => h.content.includes(token));
      }
      if (!found) throw new Error(`write ${i} not searchable after 40 drains`);
      samples.push(performance.now() - t0);
    }
  } finally {
    for (let i = 0; i < writes; i++) await store.deleteDocument(tenant, "agent-notes", `agent-notes:${author}/lat/${i}`).catch(() => undefined);
  }
  return latencySummary(samples);
}

/** Two tenants, fixed token counts at a fixed price through the real ledger: the number is a function of the inputs, so deterministic. */
async function measureCost(pool: Pool): Promise<Record<string, ReturnType<typeof tenantCost>>> {
  const resolver = new PgTenantResolver(pool);
  const pools = { default: pool };
  const recorder = new PgUsageRecorder(pools, resolver);
  const summary = new GetUsageSummary(resolver, new PgUsageQuery(pools, resolver));
  const provider = `eval-${randomUUID().slice(0, 8)}`;
  await pool.query("INSERT INTO llm_pricing (provider, model, input_cost_per_1k, output_cost_per_1k) VALUES ($1, 'priced', 1, 2)", [provider]);
  const out: Record<string, ReturnType<typeof tenantCost>> = {};
  try {
    for (const [label, calls] of [["tenant-small", 2], ["tenant-large", 10]] as const) {
      const id = (await new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) }).execute({ key: `notes-cost-${randomUUID().slice(0, 8)}`, name: "agent notes cost" })).tenant.id;
      for (let i = 0; i < calls; i++) await recorder.record({ tenantId: id, provider, model: "priced", host: "h", callSite: i % 2 === 0 ? "observations_grouping" : "observations_belief", usage: { inputTokens: 1000, outputTokens: 500 }, latencyMs: 1, status: "success" });
      const now = new Date();
      out[label] = tenantCost(await summary.execute(id, { from: new Date(now.getTime() - 3_600_000).toISOString(), to: new Date(now.getTime() + 60_000).toISOString(), groupBy: "call_site" }));
    }
  } finally {
    await pool.query("DELETE FROM llm_pricing WHERE provider = $1", [provider]);
  }
  return out;
}

async function main(): Promise<number> {
  let args: { k: number; writes: number };
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`agent-notes-quality-eval: ${(e as Error).message}\nusage: pnpm run eval:agent-notes-quality -- [--k 5] [--writes 20]`);
    return 1;
  }
  const set = JSON.parse(readFileSync(new URL("./fixtures/agent-notes-noise-set.json", import.meta.url), "utf8")) as NoiseSet;
  const problems = checkFixture(set);
  if (problems.length > 0) { console.error(`agent-notes-quality-eval: fixture invalid: ${problems.join("; ")}`); return 1; }
  if (!process.env.POSTGRES_DB || !process.env.POSTGRES_USER) { console.error("agent-notes-quality-eval: POSTGRES_DB and POSTGRES_USER are required (scratch database only)"); return 1; }
  assertSafeTestPostgres();
  const pool = new Pool({ host: process.env.POSTGRES_HOST ?? "localhost", port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD, connectionTimeoutMillis: 5_000 });
  try {
    const noise = await measureNoise(pool, set, args.k);
    const writeToRead = await measureWriteToRead(pool, args.writes);
    const costPerTenant = await measureCost(pool);
    console.info(JSON.stringify({ check: "agent-notes-quality-eval", realModel: false, realEmbedder: false, noise, writeToRead, costPerTenant }, null, 2));
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(); } catch (error) { console.error("agent-notes-quality-eval: unexpected failure", error); process.exitCode = 1; }
}
