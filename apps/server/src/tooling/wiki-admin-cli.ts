// Plan-compliance gap-fix (review of docs/plans/plan-phase-6.md against
// spec-wiki.md FR9 / plan-phase-6.md §5, "structure-change proposal gate,
// admin action delivery mechanism"): none of ObserveStructure/
// ReconcileStructure/ProposeStructureChange/ApproveStructureChange/
// RejectStructureChange/EvaluateGoLiveReadiness had any operator-facing
// entry point — main.ts's own d.11 comment says so explicitly ("DELIBERATELY
// NOT wired here... left for a later stage"), and the only place any of them
// were ever called outside a pure unit test was the M3 E2E, driving them as
// library code, not through a real admin surface. This script IS that
// surface: FR9's "v1 is a plain admin action (list pending + inspect diff
// JSON)" — a CLI, not a rendered review UI (OQ5, still explicitly out of
// scope; a CLI is not "a rendered review UI"), and it is also the only
// currently-callable path to `EvaluateGoLiveReadiness`'s human-override
// safety valve (`--manual-override`).
//
// Standalone script, run via `tsx` (root script "wiki:admin" points here) —
// same status as ../tooling/run-migrations-cli.ts / lint-schema-rls.ts: not
// part of any package's importable barrel (architecture rule 14 governs
// module public surfaces, not one-off ops tooling like this).
//
// Split into two pieces on purpose (rule-testing rule 4 — fakes/mocks only
// at ports): `runWikiAdminCli(argv, deps)` is this file's actual NEW LOGIC
// (argument parsing, dispatch, output formatting, error handling) and is
// fully unit-tested against a fake `WikiAdminCliDeps` — no Postgres, no
// other `@knowhow/*` package construction. `buildDeps()` is pure composition
// wiring (architecture rule 5), reusing the exact same
// PgStructureStore/PgIndexQuery/AgeGraphStore/PgTenantResolver construction
// apps/server/src/main.ts's d.9/d.11 already perform for the request-serving
// path — never reimplemented, never raw SQL — plus `loadWikiConfig()` for
// the SAME `WIKI_RECONCILE_*`/`WIKI_GOLIVE_*` config main.ts would use if it
// wired ReconcileStructure/EvaluateGoLiveReadiness itself.
//
// Usage:
//   tsx wiki-admin-cli.ts list-proposals <tenantId>
//   tsx wiki-admin-cli.ts inspect-proposal <tenantId> <proposalId>
//   tsx wiki-admin-cli.ts approve-proposal <tenantId> <proposalId> <reviewedBy>
//   tsx wiki-admin-cli.ts reject-proposal <tenantId> <proposalId> <reviewedBy>
//   tsx wiki-admin-cli.ts observe <tenantId> <rerunRef>
//   tsx wiki-admin-cli.ts reconcile <tenantId>
//   tsx wiki-admin-cli.ts go-live <tenantId> [--manual-override]
//   tsx wiki-admin-cli.ts export-confluence <tenantId>
//
// `export-confluence` (docs/plans/plan-complete-wiki.md Phase 6) is this
// module's "run this wiki job on demand outside its schedule" convention
// applied to `RunConfluenceExport` (Phase 5) — mirrors the existing manual
// `observe`/`reconcile` triggers exactly: parse args, delegate to an
// already-built use case, print a short summary, map known errors to a
// clean exit-1 message. No admin-UI trigger button (this file's own header
// comment: CLI-only is this module's deliberate convention for on-demand job
// triggers).
import { Pool } from "pg";
import { metrics, trace } from "@opentelemetry/api";

import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";
import { AgeGraphStore, PgIndexQuery, type GraphStore, type IndexQuery } from "@knowhow/indexing";
import {
  GetRelated,
  ListCommunities,
  ListEntities,
  ListSummaries,
  QueryPlanner,
  RankingPolicy,
  readSearchSourceTypesFromEnv,
  RuleBasedClassifier,
  Search,
} from "@knowhow/search";
import {
  BedrockChatModel,
  FeihoaChatModel,
  InstrumentedChatModel,
  LmStudioChatModel,
  VertexChatModel,
  type ChatModel,
  type RawChatModel,
} from "@knowhow/llm-provider";
import { XenovaEmbedder, type Embedder } from "@knowhow/embedding";
import type { Reranker } from "@knowhow/reranking";
import { PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import { LlmEnricher } from "@knowhow/enrichment";
import {
  ApproveStructureChange,
  ConfluenceWriteClient,
  EvaluateGoLiveReadiness,
  GetPage,
  GetStructureTree,
  ObserveStructure,
  PgConfluenceExportConfigStore,
  PgConfluenceExportPageMapStore,
  PgStructureStore,
  ProposalNotFoundError,
  ProposalNotPendingError,
  ReconcileStructure,
  RejectStructureChange,
  RunConfluenceExport,
  TenantConfigNotFoundError,
  WikiConfluenceExportCredentialCipher,
  isAllowedConfluenceBaseUrlInProduction,
  type CreateConfluenceWriteClient,
  type StructureChangeProposalRecord,
  type StructureStore,
  type TenantPoolMap,
  type WikiContent,
} from "@knowhow/wiki";

import { loadWikiConfig } from "../config/wiki.config.js";
import { loadIndexingConfig } from "../config/indexing.config.js";
import { loadLlmProviderConfig, type LlmProviderConfig } from "../config/llm-provider.config.js";
import { loadEmbeddingConfig } from "../config/embedding.config.js";
import { loadRerankingConfig } from "../config/reranking.config.js";
import { buildRankingWeights, buildSearchTuning, checkMultiQueryCompatibility, loadSearchConfig } from "../config/search.config.js";
// Shared reranker decorator-stack wiring (code-review finding, fixed
// 2026-08-13) — see the helper's own docstring; keeps this CLI's Reranker
// construction identical to main.ts's server process without duplicating it.
import { buildReranker, warmupReranker } from "../bootstrap/reranker.js";
import { probeEfSearch, probeIterativeScan } from "../bootstrap/hnsw-ef-search-probe.js";

export interface WikiAdminCliDeps {
  structureStore: Pick<StructureStore, "listPendingProposals" | "getProposal">;
  observeStructure: Pick<ObserveStructure, "execute">;
  reconcileStructure: Pick<ReconcileStructure, "execute">;
  approveStructureChange: Pick<ApproveStructureChange, "execute">;
  rejectStructureChange: Pick<RejectStructureChange, "execute">;
  evaluateGoLiveReadiness: Pick<EvaluateGoLiveReadiness, "execute">;
  /** Only present when `WIKI_CONFLUENCE_EXPORT_ENABLED=true` (`buildDeps`'s
   * own gate, mirroring main.ts's identical enabled-flag sub-gate) —
   * `undefined` means `export-confluence` answers a clear, actionable error
   * rather than crashing on a missing dependency. */
  runConfluenceExport?: Pick<RunConfluenceExport, "execute">;
}

// Plan-audit note (docs/plans/plan-complete-wiki.md, "Security review" —
// admin-only gate): deliberately, `WikiAdminCliDeps` carries no ability/
// session/caller-identity field at all, for `export-confluence` or any other
// command — `runWikiAdminCli(argv, deps)`'s signature has nowhere a CASL
// check could even be wired without first adding a field here. Gating is by
// feature-flag existence only (`runConfluenceExport` being `undefined` above)
// plus operator-level OS/infra access to run this script at all, identical to
// `observe`/`reconcile`'s pre-existing lack of a role check — not an
// oversight, and not specific to `export-confluence`.

const USAGE = `wiki-admin: a minimal v1 admin action surface for wiki/'s structure-change
proposal gate + go-live readiness gate (spec-wiki.md FR9/FR7), plus a manual
trigger for the Confluence export batch job (docs/plans/plan-complete-
wiki.md Phase 6).

Usage:
  wiki-admin list-proposals <tenantId>
  wiki-admin inspect-proposal <tenantId> <proposalId>
  wiki-admin approve-proposal <tenantId> <proposalId> <reviewedBy>
  wiki-admin reject-proposal <tenantId> <proposalId> <reviewedBy>
  wiki-admin observe <tenantId> <rerunRef>
  wiki-admin reconcile <tenantId>
  wiki-admin go-live <tenantId> [--manual-override]
  wiki-admin export-confluence <tenantId>`;

function summarizeProposal(proposal: StructureChangeProposalRecord): unknown {
  return {
    id: proposal.id,
    status: proposal.status,
    proposedAt: proposal.proposedAt,
    entries: proposal.diff.entries.length,
    reasons: proposal.diff.entries.map((entry) => entry.reason),
  };
}

async function handleListProposals(rest: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [tenantId] = rest;
  if (tenantId === undefined) {
    console.error("wiki-admin: list-proposals requires <tenantId>");
    return 1;
  }
  const proposals = await deps.structureStore.listPendingProposals(tenantId);
  console.log(JSON.stringify(proposals.map(summarizeProposal), null, 2));
  return 0;
}

async function handleInspectProposal(rest: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [tenantId, proposalId] = rest;
  if (tenantId === undefined || proposalId === undefined) {
    console.error("wiki-admin: inspect-proposal requires <tenantId> <proposalId>");
    return 1;
  }
  const proposal = await deps.structureStore.getProposal(tenantId, proposalId);
  if (proposal === null) {
    console.error(`wiki-admin: no proposal "${proposalId}" for tenant "${tenantId}"`);
    return 1;
  }
  console.log(JSON.stringify(proposal, null, 2));
  return 0;
}

async function handleApproveProposal(rest: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [tenantId, proposalId, reviewedBy] = rest;
  if (tenantId === undefined || proposalId === undefined || reviewedBy === undefined) {
    console.error("wiki-admin: approve-proposal requires <tenantId> <proposalId> <reviewedBy>");
    return 1;
  }
  const approved = await deps.approveStructureChange.execute(tenantId, proposalId, reviewedBy);
  console.log(`wiki-admin: approved proposal "${proposalId}" (status=${approved.status})`);
  return 0;
}

async function handleRejectProposal(rest: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [tenantId, proposalId, reviewedBy] = rest;
  if (tenantId === undefined || proposalId === undefined || reviewedBy === undefined) {
    console.error("wiki-admin: reject-proposal requires <tenantId> <proposalId> <reviewedBy>");
    return 1;
  }
  const rejected = await deps.rejectStructureChange.execute(tenantId, proposalId, reviewedBy);
  console.log(`wiki-admin: rejected proposal "${proposalId}" (status=${rejected.status})`);
  return 0;
}

async function handleObserve(rest: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [tenantId, rerunRef] = rest;
  if (tenantId === undefined || rerunRef === undefined) {
    console.error("wiki-admin: observe requires <tenantId> <rerunRef>");
    return 1;
  }
  const observation = await deps.observeStructure.execute(tenantId, rerunRef);
  console.log(
    `wiki-admin: observed rerun "${rerunRef}" for tenant "${tenantId}" — ${observation.groupings.length} candidate grouping(s)`,
  );
  return 0;
}

async function handleReconcile(rest: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [tenantId] = rest;
  if (tenantId === undefined) {
    console.error("wiki-admin: reconcile requires <tenantId>");
    return 1;
  }
  const proposal = await deps.reconcileStructure.execute(tenantId);
  if (proposal === null) {
    console.log(`wiki-admin: reconcile for tenant "${tenantId}" proposed nothing (no diff / no observation history)`);
    return 0;
  }
  console.log(JSON.stringify(summarizeProposal(proposal), null, 2));
  return 0;
}

async function handleGoLive(rest: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [tenantId, ...flags] = rest;
  if (tenantId === undefined) {
    console.error("wiki-admin: go-live requires <tenantId> [--manual-override]");
    return 1;
  }
  const manualOverride = flags.includes("--manual-override");
  const result = await deps.evaluateGoLiveReadiness.execute(tenantId, { manualOverride });
  console.log(
    `wiki-admin: tenant "${tenantId}" status=${result.tenantConfig.status} activated=${result.activated}` +
      (result.frontDoorPage ? ` frontDoorPage=${result.frontDoorPage.slug}` : ""),
  );
  return 0;
}

async function handleExportConfluence(rest: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [tenantId] = rest;
  if (tenantId === undefined) {
    console.error("wiki-admin: export-confluence requires <tenantId>");
    return 1;
  }
  if (!deps.runConfluenceExport) {
    console.error(
      "wiki-admin: export-confluence requires WIKI_CONFLUENCE_EXPORT_ENABLED=true (and a valid WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY) — see apps/server/src/config/wiki.config.ts",
    );
    return 1;
  }
  const result = await deps.runConfluenceExport.execute({ tenantId });
  console.log(
    `wiki-admin: export-confluence for tenant "${tenantId}" outcome=${result.outcome} created=${result.created} updated=${result.updated} skippedVersionConflict=${result.skippedVersionConflict} failed=${result.failed}`,
  );
  // `already_running` is a normal, non-error outcome (RunConfluenceExport's
  // own lease claim — see confluence-export-scheduler.ts's identical
  // treatment); only run_failed is a genuine failure worth a non-zero
  // exit code.
  return result.outcome === "run_failed" ? 1 : 0;
}

function reportCliError(err: unknown): number {
  if (
    err instanceof ProposalNotFoundError ||
    err instanceof ProposalNotPendingError ||
    err instanceof TenantConfigNotFoundError
  ) {
    console.error(`wiki-admin: ${err.message}`);
    return 1;
  }
  const message = err instanceof Error ? err.message : String(err);
  console.error(`wiki-admin: unexpected failure — ${message}`);
  return 1;
}

/**
 * The dispatch logic itself — no Postgres, no `@knowhow/*` adapter
 * construction. Given already-built use-case instances, parses `argv`,
 * calls exactly one of them, prints a result, and returns the process exit
 * code the caller should use (never calls `process.exit` itself, so this
 * function stays trivially unit-testable — rule-testing rule 4). Per-command
 * validation/output logic lives in the handle* helpers above so this
 * function is a thin dispatcher (SonarQube S3776).
 */
type CommandHandler = (rest: string[], deps: WikiAdminCliDeps) => Promise<number>;

const COMMAND_HANDLERS = new Map<string, CommandHandler>([
  ["list-proposals", handleListProposals],
  ["inspect-proposal", handleInspectProposal],
  ["approve-proposal", handleApproveProposal],
  ["reject-proposal", handleRejectProposal],
  ["observe", handleObserve],
  ["reconcile", handleReconcile],
  ["go-live", handleGoLive],
  ["export-confluence", handleExportConfluence],
]);

function dispatchNonHandler(command: string | undefined): number {
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return command === undefined ? 1 : 0;
  }
  console.error(`wiki-admin: unknown command "${command}"\n\n${USAGE}`);
  return 1;
}

export async function runWikiAdminCli(argv: string[], deps: WikiAdminCliDeps): Promise<number> {
  const [command, ...rest] = argv;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Codacy lacks noUncheckedIndexedAccess, so it thinks command is always a string
  const handler = COMMAND_HANDLERS.get(command ?? "");
  try {
    return handler ? await handler(rest, deps) : dispatchNonHandler(command);
  } catch (err) {
    return reportCliError(err);
  }
}

const POSTGRES_HOST = process.env.POSTGRES_HOST ?? "localhost";
const POSTGRES_PORT = process.env.POSTGRES_PORT ?? "5432";
const POSTGRES_DB = process.env.POSTGRES_DB;
const POSTGRES_USER = process.env.POSTGRES_USER;
const POSTGRES_PASSWORD = process.env.POSTGRES_PASSWORD;

/**
 * Real composition wiring (architecture rule 5) — mirrors main.ts's own
 * d.9 (`PgIndexQuery`/`AgeGraphStore`), d.11 (`PgStructureStore`) and
 * search/'s `ListEntities`/`ListCommunities`/`ListSummaries` construction
 * (the same three `Inventory` pass-throughs `ObserveStructure` depends on —
 * see main.ts's own d.11 comment on why they're not wired there yet). Not
 * independently unit-tested beyond this file's own dispatch logic above —
 * the same status as main.ts's own body (its wiring is exercised by
 * apps/server/src/__tests__/main.test.ts's heavier mock-every-collaborator
 * style; this script is intentionally thinner ops tooling, matching
 * run-migrations-cli.ts/lint-schema-rls.ts's precedent of leaving raw
 * `pg`-Client construction covered only by a connect-failure smoke test, not
 * full wiring coverage).
 *
 * `command` gates `runConfluenceExport` construction (code-review finding,
 * fixed 2026-08-13): only `export-confluence` itself needs the embedder/
 * chat-model/enricher/reranker/search stack `buildRunConfluenceExport` wires
 * up, including its unconditional `warmupReranker` cold-load. Every other
 * command (`list-proposals`, `inspect-proposal`, `observe`, `reconcile`,
 * `go-live`, ...) was previously paying that same multi-second ONNX
 * cross-encoder warmup whenever `WIKI_CONFLUENCE_EXPORT_ENABLED=true`, even
 * though none of them ever touch `runConfluenceExport` — `buildDeps` built it
 * unconditionally before `runWikiAdminCli` had even parsed which subcommand
 * was requested.
 */
async function buildDeps(command: string | undefined): Promise<{ deps: WikiAdminCliDeps; close: () => Promise<void> }> {
  if (!POSTGRES_DB || !POSTGRES_USER) {
    throw new Error(
      "missing required env var(s) — need POSTGRES_DB and POSTGRES_USER " +
        "(POSTGRES_HOST defaults to 'localhost', POSTGRES_PORT defaults to 5432, " +
        "POSTGRES_PASSWORD may be empty depending on server auth config).",
    );
  }

  const pool = new Pool({
    host: POSTGRES_HOST,
    port: Number(POSTGRES_PORT),
    database: POSTGRES_DB,
    user: POSTGRES_USER,
    password: POSTGRES_PASSWORD,
  });
  const pools = { default: pool };
  const tenantResolver: TenantResolver = new PgTenantResolver(pool);

  const structureStore = new PgStructureStore(pools, tenantResolver);
  const graphStore: GraphStore = new AgeGraphStore(pools, tenantResolver);
  // Decision D1 / Assumption A9 (docs/plans/plan-context-intelligence.md),
  // threaded here exactly as main.ts's own d.9 comment describes — so a
  // tenant that has explicitly disabled recurring fact windows
  // (INDEXING_RECURRING_WINDOWS=false) sees the SAME temporal-window
  // semantics from this CLI's export-confluence path as it does from the
  // request-serving Search path, not a silently-diverged default.
  const indexingConfig = loadIndexingConfig();
  // plan-workstream-3.md Phase 5: INDEXING_HYBRID_RETRIEVAL likewise, so this
  // CLI's search-backed paths see the same retrieval configuration as the
  // server. No outcome callback — a one-shot CLI has no meter to report to.
  const indexQuery: IndexQuery = new PgIndexQuery(pools, tenantResolver, graphStore, indexingConfig.recurringWindowsEnabled, {
    hybridRetrieval: indexingConfig.hybridRetrievalEnabled,
    efSearch: await probeEfSearch(pool, indexingConfig.hnswEfSearch),
    iterativeScan: await probeIterativeScan(pool, indexingConfig.hnswIterativeScan),
  });

  const listEntities = new ListEntities({ indexQuery });
  const listCommunities = new ListCommunities({ indexQuery });
  const listSummaries = new ListSummaries({ indexQuery });

  const wikiConfig = loadWikiConfig();

  const deps: WikiAdminCliDeps = {
    structureStore,
    observeStructure: new ObserveStructure({ structureStore, listEntities, listCommunities, listSummaries }),
    reconcileStructure: new ReconcileStructure({ structureStore, config: wikiConfig.reconcile }),
    approveStructureChange: new ApproveStructureChange({ structureStore }),
    rejectStructureChange: new RejectStructureChange({ structureStore }),
    evaluateGoLiveReadiness: new EvaluateGoLiveReadiness({ structureStore, config: wikiConfig.goLive }),
    runConfluenceExport:
      command === "export-confluence"
        ? await buildRunConfluenceExport(pools, tenantResolver, structureStore, indexQuery, wikiConfig.confluenceExport)
        : undefined,
  };

  return { deps, close: () => pool.end() };
}

/** Claude Sonnet-class default (spec-indexing.md "Open decisions"), same
 * constant main.ts's own `selectRawChatModel` pins its Bedrock branch to —
 * duplicated here rather than imported (see `selectRawChatModelForCli`'s own
 * doc comment for why this file doesn't import from main.ts). */
const DEFAULT_BEDROCK_MODEL_ID_FOR_CLI = "anthropic.claude-3-5-sonnet-20241022-v2:0";
const DEFAULT_LM_STUDIO_BASE_URL_FOR_CLI = "http://localhost:1234/v1";
const DEFAULT_LM_STUDIO_MODEL_FOR_CLI = "local-model";

/**
 * Selects and constructs the `RawChatModel` adapter `LLM_PROVIDER` names —
 * a deliberate, small duplicate of `apps/server/src/main.ts`'s own
 * `selectRawChatModel` (same branches, same defaults, same "fail loudly on
 * bedrock/vertex, fall back to lm-studio's local dev defaults" behavior).
 * NOT imported from main.ts: this file's own header comment already
 * documents `wiki-admin-cli.ts` as an intentionally SEPARATE, standalone
 * composition root (same status as run-migrations-cli.ts/lint-schema-rls.ts)
 * — importing a symbol out of main.ts here would create a real coupling
 * edge between two composition roots for the sake of ~25 lines, the exact
 * kind of "just this once" cross-wiring architecture.md's red-flags section
 * warns against, and main.ts is explicitly off-limits for this change (a
 * concurrent unrelated fix is landing there). Callers must always wrap the
 * result in `InstrumentedChatModel` before handing it to `enrichment/`,
 * exactly as main.ts's own doc comment requires.
 *
 * Exported (a minimal production change, same precedent as this file's own
 * `buildTenantPoolMap`-style exports in main.ts) so its bedrock/vertex/
 * lm-studio branches can be unit-tested directly, mirroring main.ts's own
 * `selectRawChatModel` coverage — this had zero test coverage until now.
 */
export function selectRawChatModelForCli(config: LlmProviderConfig): RawChatModel {
  switch (config.provider ?? "lm-studio") {
    case "bedrock":
      return buildBedrockForCli(config);
    case "vertex":
      return buildVertexForCli(config);
    case "feihoa":
      return buildFeihoaForCli(config);
    default:
      return buildLmStudioForCli(config);
  }
}

function buildBedrockForCli(config: LlmProviderConfig): RawChatModel {
  if (!config.bedrock.region) {
    throw new Error("BEDROCK_REGION is required when LLM_PROVIDER=bedrock");
  }
  return new BedrockChatModel({ region: config.bedrock.region, modelId: config.bedrock.modelId ?? DEFAULT_BEDROCK_MODEL_ID_FOR_CLI });
}

function buildVertexForCli(config: LlmProviderConfig): RawChatModel {
  const { projectId, location, modelId } = config.vertex;
  if (!projectId || !location || !modelId) {
    throw new Error("VERTEX_PROJECT_ID, VERTEX_LOCATION, and VERTEX_MODEL_ID are all required when LLM_PROVIDER=vertex");
  }
  return new VertexChatModel({ projectId, location, modelId });
}

// Mirrors main.ts's `selectRawChatModel` feihoa case (same message, same construction).
function buildFeihoaForCli(config: LlmProviderConfig): RawChatModel {
  if (!config.feihoa.apiKey) {
    throw new Error("FEIHOA_API_KEY is required when LLM_PROVIDER=feihoa or INDEXING_LLM_PROVIDER=feihoa");
  }
  return new FeihoaChatModel({
    apiKey: config.feihoa.apiKey,
    baseUrl: config.feihoa.baseUrl,
    model: config.feihoa.model,
    maxQueueWaitMs: config.feihoa.maxQueueWaitMs,
    requestTimeoutMs: config.feihoa.requestTimeoutMs,
  });
}

function buildLmStudioForCli(config: LlmProviderConfig): RawChatModel {
  const baseUrl = config.lmStudio.baseUrl ?? DEFAULT_LM_STUDIO_BASE_URL_FOR_CLI;
  const model = config.lmStudio.model ?? DEFAULT_LM_STUDIO_MODEL_FOR_CLI;
  return new LmStudioChatModel({ baseUrl, model, timeoutMs: config.lmStudio.timeoutMs });
}

/** The schema-fixed `vector(384)` column width (indexing/'s `embeddings`
 * table migration) — same fatal-at-wiring-time assertion main.ts's own d.6
 * makes, duplicated here for the same "separate composition root" reason
 * `selectRawChatModelForCli` documents above. */
const REQUIRED_EMBEDDING_DIMENSIONS_FOR_CLI = 384;

/**
 * docs/plans/plan-complete-wiki.md Phase 6 — constructs `RunConfluenceExport`
 * exactly the way `apps/server/src/main.ts`'s own composition-root wiring
 * does (same real Postgres-backed page-map store, same write-client
 * factory), returning `undefined` when the feature's kill switch is off
 * (`wikiConfig.confluenceExport.enabled` — `loadWikiConfig` already
 * guarantees `encryptionKey` is present whenever `enabled` is `true`, see
 * that loader's own `loadConfluenceExportEncryptionKey` doc comment).
 *
 * `wikiContent` wraps a REAL `GetPage` — `search`/`getRelated`/
 * `pageSynthesizer` are now the SAME kind of real, fully-wired dependencies
 * main.ts's own d.11 constructs for the request-serving path's `wikiGetPage`
 * (embedder -> InstrumentedChatModel-wrapped ChatModel -> LlmEnricher ->
 * Search/GetRelated over the SAME `indexQuery` this file's `buildDeps`
 * already built for `ObserveStructure`), not the throwing stubs this
 * function used to construct. Every wiki page kind (hub, front_door, entity,
 * cluster, source_hierarchy) now synthesizes for real through this CLI's
 * manual export trigger — a non-hub/front_door page failing is a genuine
 * upstream failure (search/LLM-provider unavailable, etc.), not an
 * unconditional stub throw, and is still contained per-node by
 * `RunConfluenceExport`'s own failure containment rather than aborting the
 * whole run.
 *
 * Constructing the embedder/chat-model/enricher/search stack is deferred
 * until AFTER the enabled-gate above returns early — every other
 * `wiki-admin` command (`list-proposals`, `observe`, `reconcile`, ...)
 * still boots without needing `LLM_PROVIDER_*`/`EMBEDDING_*`/`SEARCH_*`
 * configured, exactly like before this change.
 */
export async function buildRunConfluenceExport(
  pools: TenantPoolMap,
  tenantResolver: TenantResolver,
  structureStore: StructureStore,
  indexQuery: IndexQuery,
  confluenceExportConfig: ReturnType<typeof loadWikiConfig>["confluenceExport"],
): Promise<Pick<RunConfluenceExport, "execute"> | undefined> {
  if (!confluenceExportConfig.enabled || confluenceExportConfig.encryptionKey === undefined) {
    return undefined;
  }

  const confluenceExportConfigStore = new PgConfluenceExportConfigStore(pools, tenantResolver);
  const confluenceExportCredentialCipher = new WikiConfluenceExportCredentialCipher({ key: confluenceExportConfig.encryptionKey });
  const confluenceExportPageMapStore = new PgConfluenceExportPageMapStore(pools, tenantResolver);

  // Real llm-usage/ + llm-provider/ + embedding/ + enrichment/ + search/
  // wiring — mirrors main.ts's d.3/d.4/d.5/d.6/d.9/d.10 exactly (same
  // adapter classes, same InstrumentedChatModel-always-wraps-the-raw-adapter
  // structural guarantee spec-llm-observability.md requires), reusing the
  // SAME `pools`/`tenantResolver`/`indexQuery` this file's `buildDeps`
  // already constructed rather than a second copy.
  const searchConfig = loadSearchConfig();
  // plan-workstream-6.md D4/D10: same hybrid x multi-query check as main.ts, so
  // this construction path (checked before any provider/model is built) cannot build the unsupported combination.
  const multiQueryWarning = checkMultiQueryCompatibility(searchConfig, loadIndexingConfig());
  if (multiQueryWarning !== undefined) {
    // eslint-disable-next-line no-console
    console.warn(`wiki-admin-cli: ${multiQueryWarning}`);
  }

  const llmProviderConfig = loadLlmProviderConfig();
  const embeddingConfig = loadEmbeddingConfig();
  const rerankingConfig = loadRerankingConfig();

  const usageRecorder = new PgUsageRecorder(pools, tenantResolver);
  const recordUsage = new RecordUsage(tenantResolver, usageRecorder);

  const rawChatModel: RawChatModel = selectRawChatModelForCli(llmProviderConfig);
  const tracer = trace.getTracer("@knowhow/llm-provider");
  const meter = metrics.getMeter("@knowhow/llm-provider");
  const chatModel: ChatModel = new InstrumentedChatModel(rawChatModel, recordUsage, tracer, meter);

  // enrichment/'s single implementation class — implements BOTH
  // `QueryRewriter` (search/'s HyDE arm below) and `PageSynthesizer`
  // (GetPage's non-hub/front_door synthesis arm), same one-instance-two-
  // consumers convention main.ts's d.5/d.11 already establish.
  const enricher = new LlmEnricher(chatModel);

  const embedder: Embedder = new XenovaEmbedder(embeddingConfig.model);
  // `buildReranker` (bootstrap/reranker.js) owns the
  // BoundedConcurrencyReranker/MemoizingReranker wrap order and why — see
  // its own docstring; identical wiring to main.ts's server process.
  const reranker: Reranker = buildReranker(rerankingConfig);

  // `warmupReranker` (bootstrap/reranker.js) owns the eager cold-load-pay-
  // down rationale, shared verbatim with main.ts's server process — this
  // composition root DOES exercise search (GetPage.execute below calls it
  // unconditionally for entity/cluster/source_hierarchy pages), so the
  // first `export-confluence` run on a fresh process is exactly as exposed
  // to the cold-ONNX-load-vs-rerankTimeoutMs race as a fresh server restart
  // is (code-review finding, fixed 2026-08-13 — this comment previously
  // claimed this file never exercises search, which was already false when
  // it was written).
  await warmupReranker(reranker, searchConfig.rerankEnabled);

  if (embedder.dimensions !== REQUIRED_EMBEDDING_DIMENSIONS_FOR_CLI) {
    throw new Error(
      `fatal: embedder.dimensions (${embedder.dimensions}) does not match the ` +
        `schema-fixed vector(${REQUIRED_EMBEDDING_DIMENSIONS_FOR_CLI}) column width`,
    );
  }

  const queryPlanner = new QueryPlanner(new RuleBasedClassifier());
  const rankingPolicy = new RankingPolicy(buildRankingWeights(searchConfig));

  const searchUseCase = new Search({
    embedder,
    queryRewriter: enricher,
    indexQuery,
    queryPlanner,
    rankingPolicy,
    sourceTypes: readSearchSourceTypesFromEnv(process.env),
    ...buildSearchTuning(searchConfig),
    hybridRetrieval: loadIndexingConfig().hybridRetrievalEnabled,
    reranker,
  });
  const getRelatedUseCase = new GetRelated({ indexQuery });

  const wikiGetPage = new GetPage({
    structureStore,
    search: searchUseCase,
    getRelated: getRelatedUseCase,
    pageSynthesizer: enricher,
  });
  const wikiGetStructureTree = new GetStructureTree({ structureStore });
  const wikiContent: Pick<WikiContent, "getPage" | "getStructureTree"> = {
    getPage: (ref, queryContext) => wikiGetPage.execute(ref, queryContext),
    getStructureTree: (queryContext) => wikiGetStructureTree.execute(queryContext),
  };

  const createWriteClient: CreateConfluenceWriteClient = (config) =>
    new ConfluenceWriteClient({
      baseUrl: config.baseUrl,
      apiToken: config.apiToken,
      isAllowedBaseUrl: isAllowedConfluenceBaseUrlInProduction(confluenceExportConfig.allowPrivateNetwork),
      timeoutMs: confluenceExportConfig.requestTimeoutMs,
    });

  return new RunConfluenceExport({
    confluenceExportConfigStore,
    confluenceExportCredentialCipher,
    confluenceExportPageMapStore,
    structureStore,
    wikiContent,
    createWriteClient,
  });
}

/** Guards the auto-invoke below the same way main.ts guards its own `main()`
 * call — so a future test can import this module's named exports without
 * triggering a real Postgres connection attempt at import time. */
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  let close: (() => Promise<void>) | undefined;
  try {
    const argv = process.argv.slice(2);
    const built = await buildDeps(argv[0]);
    close = built.close;
    const code = await runWikiAdminCli(argv, built.deps);
    process.exitCode = code;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`wiki-admin: ${message}`);
    process.exitCode = 1;
  } finally {
    if (close) {
      await close().catch(() => {
        // best-effort close; a failure here shouldn't mask the already-decided exit code
      });
    }
  }
}
