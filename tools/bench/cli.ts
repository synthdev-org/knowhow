// `pnpm bench` / `just bench`: ingest a dataset through the real DocumentIngest path into a throwaway tenant, run
// knowhow_search (mcp-server's real handler over search/'s real Search), report recall@k, MRR, nDCG@k, p50/p95 latency and
// response tokens as JSON. Needs Postgres (refuses a non-test database, rule-testing rule 10) and the local ONNX embedder.
// No LLM is used (the enrichment stand-in of tools/golden-set-search-eval.ts); see README "Retrieval benchmark".
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";

import { XenovaEmbedder, XenovaTokenCounter } from "@knowhow/embedding";
import {
  AgeGraphStore,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgDocumentStore,
  PgContainerIndexingPolicyStore,
  PgIndexQuery,
} from "@knowhow/indexing";
import { handleSearchTool, successResult } from "@knowhow/mcp-server";
import { BoundedConcurrencyReranker, MemoizingReranker, XenovaReranker } from "@knowhow/reranking";
import { GetRef, QueryPlanner, RankingPolicy, RuleBasedClassifier } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant } from "@knowhow/tenancy";

import assertSafeTestPostgres from "../assert-safe-test-postgres.js";
import { buildEnricher, buildEvalSearch, judgeHits, labelsFromHits, summarizeEnrichmentDegrades } from "../golden-set-search-eval.js";
import { buildRankingWeightsFromEnv } from "../ranking-weights-from-env.js";
import { goldenSetAdapter } from "./adapters/golden-set.js";
import { longMemEvalAdapter } from "./adapters/longmemeval.js";
import { benchCleanupNote, parseBenchArgs } from "./core.js";
import { runBench } from "./runner.js";
import type { DatasetAdapter } from "./types.js";

const ADAPTERS: Record<string, DatasetAdapter> = { "golden-set": goldenSetAdapter, longmemeval: longMemEvalAdapter };
const CONTEXT_DEFAULTS = { scopes: ["global"], trustTier: 2 as const, sensitivity: "internal" as const };

async function main(): Promise<number> {
  const args = parseBenchArgs(process.argv.slice(2));
  const adapter = ADAPTERS[args.adapter];
  if (adapter === undefined) {
    throw new Error(`unknown adapter "${args.adapter}" (available: ${Object.keys(ADAPTERS).join(", ")})`);
  }
  const dataset = await adapter.load({ dataPath: args.dataPath, seed: args.seed, limitQueries: args.limitQueries });
  if (dataset.documents.length > args.maxDocs) {
    throw new Error(`dataset has ${dataset.documents.length} documents, above --max-docs ${args.maxDocs}; raise it or lower --limit-questions`);
  }
  const { POSTGRES_DB, POSTGRES_USER, POSTGRES_HOST = "localhost", POSTGRES_PORT = "5432", POSTGRES_PASSWORD } = process.env;
  if (!POSTGRES_DB || !POSTGRES_USER) {
    throw new Error("missing POSTGRES_DB / POSTGRES_USER (run through doppler, with the compose postgres migrated)");
  }
  assertSafeTestPostgres();

  const pool = new Pool({ host: POSTGRES_HOST, port: Number(POSTGRES_PORT), database: POSTGRES_DB, user: POSTGRES_USER, password: POSTGRES_PASSWORD, connectionTimeoutMillis: 5_000 });
  const pools = { default: pool };
  let tenantKey: string | undefined;
  try {
    const tenantResolver = new PgTenantResolver(pool);
    const runID = randomUUID().slice(0, 8);
    tenantKey = `bench-${args.seed}-${runID}`;
    const { tenant } = await new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) }).execute({
      key: tenantKey,
      name: `Benchmark run ${args.seed}-${runID}`,
    });
    const embedder = new XenovaEmbedder();
    const tokenCounter = await XenovaTokenCounter.create();
    const graphStore = new AgeGraphStore(pools, tenantResolver);
    const { enricher } = buildEnricher();
    const ingest = new DocumentIngestService({
      chunker: new DefaultChunker(new EmbeddingTokenizer(tokenCounter)),
      enricher,
      embedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools as never, tenantResolver),
    });
    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const search = buildEvalSearch(
      {
        embedder,
        queryRewriter: enricher,
        indexQuery,
        queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
        rankingPolicy: new RankingPolicy(buildRankingWeightsFromEnv()),
        reranker: new MemoizingReranker(new BoundedConcurrencyReranker(new XenovaReranker(), undefined)),
        rerankEnabled: args.rerank,
      },
      false,
    );
    const getRef = new GetRef({ indexQuery });
    const now = new Date().toISOString();
    const labelContext = { tenantId: tenant.id, asOf: now, accessLevel: "confidential" as const, includeSuperseded: true, includeExpired: true };
    const labelCache = new Map<string, string | undefined>();

    const { result: report } = await summarizeEnrichmentDegrades(true, () =>
      runBench(
        {
          now: () => performance.now(),
          ingest: async (doc) => {
            assertSafeTestPostgres();
            const r = await ingest.indexDocument({
              tenantId: tenant.id,
              source: "bench",
              sourceID: doc.label,
              sourceUrl: null,
              title: doc.title,
              content: doc.content,
              format: "plaintext",
              assertedAt: now,
              metadata: {},
              contextDefaults: CONTEXT_DEFAULTS,
            });
            return { chunksIndexed: r.chunksIndexed };
          },
          search: async (query, limit) => {
            const output = await handleSearchTool(
              { query, limit },
              { tenantId: tenant.id, accessLevel: "internal" },
              { search, compactFactContextEnabled: false },
            );
            const text = successResult(output, { responseFormat: "json", toonEncodingEnabled: true }).content[0]!.text;
            const hits = await judgeHits(
              output.results.map((r) => {
                const [prefix, ...rest] = r.ref.split(":");
                return { ref: { type: prefix === "prop" ? "proposition" : prefix!, id: rest.join(":") }, content: r.content };
              }),
              getRef,
              labelContext,
              labelCache,
              new Set(),
            );
            return { rankedLabels: labelsFromHits(hits), responseTokens: tokenCounter.countTokens(text) };
          },
        },
        dataset,
        args,
        {
          embedderModel: embedder.model,
          tokenizer: "Xenova (approximates, is not, any LLM's token count)",
          enrichment: "none (no LLM; chunks embed raw content)",
          gitSha: gitSha(),
          node: process.version,
          note: "seed fixes sampling and ordering; latency and tokens vary by host",
        },
      ),
    );
    if (args.jsonPath !== undefined) {
      mkdirSync(path.dirname(args.jsonPath), { recursive: true });
      writeFileSync(args.jsonPath, `${JSON.stringify(report, null, 2)}\n`);
    }
    const { perQuery: _perQuery, ...summary } = report;
    console.info(JSON.stringify(summary, null, 2));
    return 0;
  } finally {
    if (tenantKey !== undefined) {
      console.warn(benchCleanupNote(tenantKey));
    }
    await pool.end();
  }
}

function gitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`bench: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
