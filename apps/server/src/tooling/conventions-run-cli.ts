// Operator tool (plan-codebase-conventions.md Phase 3 as shipped, reworked in the Phase 4 follow-up; PRD R21): manual (re)generation of
// the deterministic conventions profile. Standalone script run with `tsx` (`pnpm conventions:run`, or `docker compose exec` once bundled).
// A real run goes through RunConventions' MANUAL path: it bypasses ShouldRegenerate's change thresholds only, and takes the same lease
// (a manual run can never overlap a scheduled one or a second CLI: the loser reports `skipped` / `lease_held`), publishes, and records the
// baseline (so the next scheduled tick does not regenerate needlessly). `--dry-run` uses GenerateProfile instead: no lease, no write.
// It builds the use case from the same adapters the server uses (read ports of indexing, the real DocumentIngest with the local embedder)
// and NEVER builds a ChatModel: the enricher below rejects every call, so "no LLM" holds structurally and a container's effective LLM
// policy (R17) is not consulted (nothing is sent anywhere).
//
// It reads CONVENTIONS_ENABLED and CONVENTIONS_TENANT_IDS and honours both, in every mode: a skipped container is printed. Prints one JSON
// line per container (counts and outcome only; `--dry-run` also prints the rendered profile to stdout, which is the operator's own
// terminal) plus a total. Exit: 0 done, 1 usage or setup failure, 2 a container failed, timed out or could not be published safely,
// 3 nothing ran: every container was skipped by the flag, the allowlist or a held lease.
import { Pool } from "pg";

import {
  AgeGraphStore,
  CodeAnalysisWorkerThreadRunner,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  ParseCodeFilesOffLoop,
  PgCodeContainerReader,
  PgContainerIndexingPolicyStore,
  PgDocumentStore,
} from "@knowhow/indexing";
import {
  BuildDeterministicEvidence,
  ConsoleStructuredLog,
  GenerateProfile,
  PgConventionRuleStore,
  PgConventionRunStore,
  PublishProfile,
  RunConventions,
  SyncRules,
  type TenantPoolMap,
} from "@knowhow/conventions";
import {
  GoCrossFileResolver,
  JavaCrossFileResolver,
  KotlinCrossFileResolver,
  PhpCrossFileResolver,
  PythonCrossFileResolver,
  SUPPORTED_LANGUAGE_FAMILIES,
  TreeSitterCodeParser,
  TypeScriptCrossFileResolver,
} from "@knowhow/code-analysis";
import { XenovaEmbedder, XenovaTokenCounter } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import { PgTenantResolver } from "@knowhow/tenancy";

import { loadCodeAnalysisConfig } from "../config/code-analysis.config.js";
import { loadConventionsConfig } from "../config/conventions.config.js";
import { loadEmbeddingConfig } from "../config/embedding.config.js";
import { buildChunkerOverrides, loadIndexingConfig } from "../config/indexing.config.js";
import { parseRunArgs, RUN_USAGE } from "../conventions-runtime/run-args.js";

const NO_LLM = (): never => {
  throw new Error("conventions-run: no LLM is wired (deterministic generation only)");
};
/** Profiles are `llm_enrichment=false` (hard override in indexing), so ingest never calls this; if that ever broke, it fails loudly instead of reaching a model. */
const NO_LLM_ENRICHER: Enricher = { enrichChunk: NO_LLM, extractPropositions: NO_LLM, summarizeCluster: NO_LLM, extractEntities: NO_LLM, summarizeCommunity: NO_LLM };

interface Line {
  repo: string;
  branch: string;
  outcome: string;
  detail?: string;
  error?: string;
  claims?: number;
  profile?: { content: string };
}
const UNSAFE_OUTCOMES: ReadonlySet<string> = new Set(["failed", "timed_out"]);
const NOTHING_RAN = (r: Line): boolean => r.outcome === "skipped_disabled" || r.outcome === "skipped_not_allowlisted" || (r.outcome === "skipped" && ["disabled", "not_allowlisted", "lease_held"].includes(r.detail ?? ""));

function createPool(): Pool {
  const url = process.env.TENANCY_DEFAULT_DB_URL ?? process.env.DATABASE_URL;
  return new Pool(url ? { connectionString: url } : { host: process.env.POSTGRES_HOST, port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD });
}

async function buildIngest(pools: TenantPoolMap, tenantResolver: PgTenantResolver): Promise<DocumentIngestService> {
  const embeddingConfig = loadEmbeddingConfig();
  const indexingConfig = loadIndexingConfig();
  const embedder = new XenovaEmbedder(embeddingConfig.model);
  const tokenCounter = await XenovaTokenCounter.create(indexingConfig.tokenizerModel ?? embeddingConfig.model);
  return new DocumentIngestService({
    chunker: new DefaultChunker(new EmbeddingTokenizer(tokenCounter), buildChunkerOverrides(indexingConfig)),
    enricher: NO_LLM_ENRICHER,
    embedder,
    tenantResolver,
    documentStore: new PgDocumentStore(pools as never, tenantResolver),
    graphStore: new AgeGraphStore(pools as never, tenantResolver),
    containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools as never, tenantResolver),
  });
}

async function buildResolvers(workerRunner: CodeAnalysisWorkerThreadRunner): Promise<ReturnType<typeof makeResolvers>> {
  const codeParser = new TreeSitterCodeParser({ guards: loadCodeAnalysisConfig().guards });
  await Promise.all(SUPPORTED_LANGUAGE_FAMILIES.map((family) => codeParser.preloadLanguage(family)));
  const resolvers = makeResolvers(codeParser, workerRunner);
  await Promise.all(resolvers.map((r) => r.preload()));
  return resolvers;
}

function makeResolvers(codeParser: TreeSitterCodeParser, workerRunner: CodeAnalysisWorkerThreadRunner) {
  return [
    new TypeScriptCrossFileResolver({ codeParser }),
    new PhpCrossFileResolver({ codeParser }),
    new GoCrossFileResolver({ codeParser }),
    new PythonCrossFileResolver({ codeParser, manifestExtractionRunner: workerRunner }),
    new JavaCrossFileResolver({ codeParser }),
    new KotlinCrossFileResolver({ codeParser }),
  ];
}

/** Prints the total line and maps the outcomes to the documented exit code. */
function summarise(all: Line[], tenantCount: number, dryRun: boolean): number {
  const count = (outcome: string): number => all.filter((r) => r.outcome === outcome).length;
  console.log("conventions-run:", JSON.stringify({ tenants: tenantCount, containers: all.length, published: count("published"), dryRun, skipped: all.filter(NOTHING_RAN).length, unsafeOrFailed: all.filter((r) => UNSAFE_OUTCOMES.has(r.outcome)).length }));
  if (all.some((r) => UNSAFE_OUTCOMES.has(r.outcome))) return 2;
  return all.length > 0 && all.every(NOTHING_RAN) ? 3 : 0;
}

async function runTenants(
  tenantIds: readonly string[],
  args: Exclude<ReturnType<typeof parseRunArgs>, { error: string }>,
  preview: GenerateProfile,
  runner: RunConventions,
): Promise<Line[]> {
  const all: Line[] = [];
  for (const tenantId of tenantIds) {
    const input = { ...(args.container && { container: args.container }), excludePathRegexes: args.excludePathRegexes };
    const results: Line[] = args.dryRun ? await preview.execute({ tenantId, ...input }) : await runner.runManual(tenantId, input);
    for (const r of results) {
      const { profile, ...line } = r;
      console.log("conventions-run:", JSON.stringify({ tenantId, ...line }));
      if (profile) console.log(profile.content);
    }
    all.push(...results);
  }
  return all;
}

async function main(): Promise<number> {
  const args = parseRunArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(`conventions-run: ${args.error}\n${RUN_USAGE}`);
    return 1;
  }
  const config = loadConventionsConfig();
  const pool = createPool();
  const workerRunner = new CodeAnalysisWorkerThreadRunner({});
  try {
    const log = new ConsoleStructuredLog();
    log.event("conventions.run_cli_start", { enabled: config.enabled, llm: "not-implemented", allowlistedTenants: config.tenantIds.length, dryRun: args.dryRun });
    const pools = { default: pool } as unknown as TenantPoolMap;
    const tenantResolver = new PgTenantResolver(pool);
    const ingest = await buildIngest(pools, tenantResolver);
    const resolvers = await buildResolvers(workerRunner);

    const reader = new PgCodeContainerReader(pools as never, tenantResolver);
    const evidence = new BuildDeterministicEvidence({ reader, parser: new ParseCodeFilesOffLoop({ workerRunner }), resolvers, log, disabledItems: config.disabledItems, includeExperimental: args.includeExperimental, rules: { enabled: config.rulesEnabled, includeExperimental: args.includeExperimental, disabledClasses: config.rulesDisabledClasses } });
    const store = new PgConventionRunStore({ pools, tenantResolver });
    const gates = { enabled: config.enabled, tenantIds: config.tenantIds };
    const claimOptions = { disabledItems: config.disabledItems, patternsEnabled: config.patternsEnabled };
    const preview = new GenerateProfile({ evidence, reader, log, ...gates, claimOptions });
    // Sourced rules: a manual run must publish the approved rules too (else it would drop the section), but an evaluation run with
    // --include-experimental never syncs: experimental classes are never stored or rendered (plan R27).
    const rules = config.rulesEnabled ? new PgConventionRuleStore({ pools, tenantResolver }) : undefined;
    const syncRules = rules && !args.includeExperimental ? new SyncRules({ rules, runs: store, log }) : undefined;
    const runner = new RunConventions({
      evidence,
      publish: new PublishProfile({ ingest, reader, store, log, claimOptions, ...(rules && { rules: { store: rules, max: config.rulesMax } }) }),
      ...(syncRules && { syncRules }),
      reader, store, log, ...gates, rulesEnabled: config.rulesEnabled,
    });

    const tenantIds = args.all ? config.tenantIds : args.tenantIds;
    const all = await runTenants(tenantIds, args, preview, runner);
    return summarise(all, tenantIds.length, args.dryRun);
  } finally {
    await pool.end();
  }
}

main().then((code) => process.exit(code), (error) => {
  console.error("conventions-run failed:", error instanceof Error ? error.message : "error");
  process.exit(1);
});
