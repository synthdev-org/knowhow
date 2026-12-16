// Config namespace: INDEXING_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — reads only its own module's env vars).
//
// Composition-root wiring stage: extended beyond the Phase 0 stub's single
// `chunkSizeTokens` knob to surface the real `Chunker`'s tunable knobs
// (indexing/'s `DEFAULT_CHUNKER_FORMAT_CONFIG` — `targetTokens`/
// `prefixReserveTokens`/`overlapTokens`, spec-indexing.md "Chunking") plus an
// optional tokenizer-model override for the `Tokenizer` adapter wired
// alongside it.
//
// JUDGMENT CALL: these are exposed as ONE set of global override knobs
// applied uniformly to every `DocumentFormat` via `buildChunkerOverrides`
// below, not per-format env vars (5 formats × 3 knobs = 15 vars for an MVP
// that has no operational signal yet to justify per-format tuning).
// `indexing/`'s `ChunkerConfigOverrides` type still supports true per-format
// overrides later — this is an additive config surface, not a narrowing of
// what the port can express. The HNSW build parameters
// (`m`/`ef_construction`) mentioned in plan-phase-2.md's "Cross-module
// wiring" are deliberately NOT surfaced here: they are baked into
// `0003_create_embeddings.sql`'s static DDL (`packages/indexing/src/adapters/
// postgres/migrations/`), not read from config at apply time — there is
// nothing for a config loader to plumb through until a later stage makes the
// migration itself template-driven, which is out of this stage's scope.

import type { ChunkerConfigOverrides, ChunkerFormatConfig, DocumentFormat, IterativeScanMode } from "@knowhow/indexing";
import { ITERATIVE_SCAN_MODES, parseIterativeScan } from "@knowhow/indexing";

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";
// Type-only import of another composition-root config file's exported type
// (docs/plans/plan-feihoa-indexing-provider.md Phase 4; ADR 0008) — a
// deliberate, narrow, new pattern: both files live under
// apps/server/src/config/ (composition-root wiring, outside any packages/*
// module boundary), so this is NOT the credential/adapter commingling
// architecture rule 13 prohibits (llm-provider.config.ts itself gains no
// knowledge of "indexing" as a concept — see that file's own header
// comment), and rule 14 ("no deep imports into a module's internals")
// doesn't govern this either, since neither file is a packages/* module.
// Only the TYPE crosses; no value/credential/adapter import.
import type { LlmProviderSelector } from "./llm-provider.config.js";
import { parseOptionalNumber, parseOptionalPositiveInteger } from "./parse-number.js";

const ALL_DOCUMENT_FORMATS: DocumentFormat[] = ["markdown", "plaintext", "html", "code", "thread"];

// Layer 3 (RAPTOR) config surface (plan-phase-5.md "Layer 3 — RAPTOR
// summaries": "Add RAPTOR's own config surface to
// apps/server/src/config/indexing.config.ts, under the SAME INDEXING_*
// namespace ... a loop/cadence config, not a shared scheduler"). Every knob
// below is a declared TUNING deferral (plan-phase-5.md "Seam issues/open
// questions") — the STOPPING conditions (cluster count < 10, 3 levels total)
// are normative and NOT configurable here (they live as constants in
// @knowhow/indexing's app/build-raptor-tree.ts, not this config surface).
export interface RaptorConfig {
  /** Derived, not read directly from env — true only when at least one
   * tenant id is configured (mirrors connectors.config.ts's
   * `runtimeInstances.length > 0` convention: nothing configured means
   * nothing to schedule, so no real timer is left running). */
  enabled: boolean;
  /** How often the RAPTOR loop attempts a tick. Default 6 hours — RAPTOR is
   * "not incremental ... recomputes over the current corpus state" and
   * "safe to re-run repeatedly" (spec-indexing.md), so this is a coarse
   * cadence knob, not a correctness one. */
  intervalMs: number;
  /** Every tenant to run BuildRaptorTree for, on every tick — see
   * RaptorScheduler's own doc comment for why this is config-driven rather
   * than discovered (tenancy/ has no "list all tenants" port by design). */
  tenantIds: string[];
  /** GMM membership cutoff (spec-indexing.md gives "e.g. 0.1" as an example
   * starting value). */
  membershipThreshold?: number;
  /** UMAP `n_neighbors` for the global pass (large — spec-indexing.md step
   * 2). */
  globalNNeighbors?: number;
  /** UMAP `n_neighbors` for the local pass (small — spec-indexing.md step
   * 2). */
  localNNeighbors?: number;
}

// Layer 4's community-detection config surface (plan-phase-5.md "The
// community-detection batch job (indexing-owned)": "Add DetectCommunities'
// own config surface to apps/server/src/config/indexing.config.ts, same
// INDEXING_* namespace as Layer 3's RAPTOR config ... its own loop/trigger at
// the composition root — indexing's OWN loop, same ownership pattern as
// RAPTOR"). Mirrors `RaptorConfig`'s shape exactly — same `enabled`-derived-
// from-tenantIds convention, same coarse interval-cadence knob (community
// detection is likewise "not incremental ... recomputes over the current
// corpus state" and "safe to re-run repeatedly", spec-indexing.md) — but is
// its OWN interface/env-var group, not a reuse of `RaptorConfig`, matching
// `CommunityDetectionScheduler` being its own class rather than a reuse of
// `RaptorScheduler` (see that adapter's own header comment for why).
export interface CommunityDetectionConfig {
  /** Derived, not read directly from env — true only when at least one
   * tenant id is configured (same convention as `RaptorConfig.enabled`). */
  enabled: boolean;
  /** How often the community-detection loop attempts a tick. Default 6
   * hours — same coarse-cadence reasoning as `RaptorConfig.intervalMs`. */
  intervalMs: number;
  /** Every tenant to run DetectCommunities for, on every tick — see
   * CommunityDetectionScheduler's own doc comment for why this is
   * config-driven rather than discovered. */
  tenantIds: string[];
}

// Phase 4's cross-file-resolution batch job config surface (docs/plans/
// plan-code-ast-analysis.md Phase 4, "Own scheduling loop at the
// composition root" — nightly, per container, per tenant). Deliberately
// carries NO `tenantIds`/`enabled` of its own — this job REUSES
// `RaptorConfig.tenantIds`/`.enabled` verbatim at the main.ts wiring site
// (the plan's own words: "the tick iterates the same tenant-id list
// RAPTOR's own scheduler already enumerates"), so only the two knobs that
// are genuinely THIS job's own (cadence, per-container timeout cap) live
// here.
export interface ResolutionConfig {
  /** How often the resolution loop attempts a tick. Default 24h (nightly) —
   * per the plan's own "nightly, per container, per tenant" cadence;
   * deliberately coarser than RAPTOR/community-detection's 6h default,
   * since a stale cross-file edge degrades gracefully (Rollback: "edges
   * stay at their last-resolved state") rather than blocking any live
   * query path. */
  intervalMs: number;
  /** Per-container wall-clock cap, in milliseconds. Default 2h (Reliability
   * NFR, Assumptions) — see `ResolutionScheduler`'s own doc comment for how
   * this bounds the SCHEDULER's own wait, not a forceful kill of in-flight
   * work. */
  containerTimeoutMs: number;
  /** AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 1/2, 2026-09-26): per-tenant
   * wall-clock cap, in milliseconds, on the new tenant-wide candidate-index build step (once per
   * tenant per tick, before that tenant's per-container loop). Default 10min
   * (spec-code-ast-analysis.md "Performance"/"Reliability" — an order of magnitude lighter than
   * `containerTimeoutMs`'s 2h, since the step only reads and size-caps each container's manifest
   * file(s), never a full parse-and-resolve run). See `ResolutionScheduler`'s own doc comment for
   * how this bounds the SCHEDULER's own wait, not a forceful kill of in-flight work. */
  tenantIndexBuildTimeoutMs: number;
}

export interface IndexingConfig {
  /** Legacy Phase 0 knob — retained for backward compatibility; superseded
   * by `chunker.targetTokens` below. */
  chunkSizeTokens?: number;
  chunker: {
    targetTokens?: number;
    prefixReserveTokens?: number;
    overlapTokens?: number;
  };
  /** Overrides the `Tokenizer` adapter's model id. Defaults to embedding/'s
   * own pinned model (`EMBEDDING_MODEL`) when unset at the wiring call site,
   * keeping token counts aligned with what is actually embedded unless
   * deliberately pointed elsewhere. */
  tokenizerModel?: string;
  raptor: RaptorConfig;
  communityDetection: CommunityDetectionConfig;
  resolution: ResolutionConfig;
  /** INDEXING_RECURRING_WINDOWS — Decision D1 / Assumption A9
   * (docs/plans/plan-context-intelligence.md): the recurring-window
   * filter's runtime kill switch, threaded to `PgIndexQuery`'s constructor
   * at main.ts's wiring site. `enabledUnlessLiterallyFalse` default-on
   * convention (`RECONCILIATION_ENABLED`'s pattern, connectors-webhook.
   * config.ts's own header comment on why this deviates from the repo's
   * more common `=== "true"` default-off idiom: a typo'd env value must
   * never silently disable a surface that defaults open). Off ⇒ `recurrence`
   * is ignored everywhere in `PgIndexQuery` and rows fall back to plain
   * fixed-window semantics (pre-D1 behavior) — a month-day bug that wrongly
   * hides in-season facts is mitigable in config, not only by
   * revert-and-redeploy. */
  readonly recurringWindowsEnabled: boolean;
  /** INDEXING_HYBRID_RETRIEVAL — docs/plans/plan-workstream-3.md A4/Phase 5:
   * enables `PgIndexQuery`'s lexical (Postgres FTS) arm, fused with the dense
   * arm by reciprocal-rank fusion. Default OFF, only the literal string
   * `"true"` enables (typo-safe: a typo'd value stays on the dense-only path
   * every deployment runs today). Threaded to `PgIndexQuery`'s trailing
   * options object at every construction site (architecture rule 13 — never
   * read from env inside the adapter). Phase 7 flips the default only against
   * Phase 6's recorded golden-set evidence — which came back no-go on the
   * repo's own golden set (spec-search.md "Owner decisions", Workstream 3), so this stays an
   * opt-in capability.
   *
   * OPERATIONAL NOTE — toggling this changes `baseScore`'s scale (cosine vs.
   * normalized rank-fusion). Pagination cursors carry no retrieval-mode
   * marker, so a flip while a client is mid-pagination can skip, repeat, or
   * end that client's result list early on the next page; it never errors and
   * never crosses tenant or sensitivity filters. Flip during a quiet window,
   * and recalibrate SEARCH_LOW_SCORE_FLOOR if it is set (spec-search.md
   * Success metrics). */
  readonly hybridRetrievalEnabled: boolean;
  /** INDEXING_HNSW_EF_SEARCH — docs/plans/plan-workstream-5.md A1: pgvector
   * `hnsw.ef_search` applied per dense query (clamped to the request limit).
   * Integer in [1, 1000]; unset = pgvector default = no behavior change. */
  readonly hnswEfSearch?: number;
  /** INDEXING_HNSW_ITERATIVE_SCAN — plan-workstream-5.md A1/Phase 3: pgvector
   * >= 0.8 `hnsw.iterative_scan`, `off|relaxed_order|strict_order`.
   * Unset/`off` = undefined = inert. A non-off value (or efSearch) also
   * selects the ANN-ordered dense statement. Invalid value fails startup. */
  readonly hnswIterativeScan?: IterativeScanMode;
  /** INDEXING_SKIP_UNCHANGED — docs/plans/plan-skip-unchanged-ingest.md. The literal `"shadow"` is
   * decision + counters (always writes), `"true"` skips unchanged documents; anything else is off. */
  readonly skipUnchanged?: "off" | "shadow" | "enforce";
  /** INDEXING_DEDUP_SALT — D6. Operator-set string folded into the ingest fingerprint; trimmed,
   * max 128 chars (startup error otherwise), default empty. Not a secret. */
  readonly dedupSalt?: string;
  /** INDEXING_LLM_PROVIDER (docs/plans/plan-feihoa-indexing-provider.md
   * Phase 4; ADR 0008) — indexing's OWN, independent `LLM_PROVIDER`-shaped
   * selector for its three `enrichment/` consumers (ingest, RAPTOR,
   * community detection). Deliberately owned by `indexing/`'s own
   * `INDEXING_*` namespace, not folded into `llm-provider.config.ts`'s
   * `LlmProviderConfig` (architecture rule 13 — a module's config stays
   * under its own namespace). `undefined` means "not set" — Phase 5's
   * composition-root wiring resolves the effective provider as
   * `indexingConfig.llmProvider ?? llmProviderConfig.provider ??
   * "lm-studio"`, so no existing deployment's behavior changes until this is
   * set explicitly. */
  readonly llmProvider?: LlmProviderSelector;
}

const DEFAULT_RAPTOR_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_COMMUNITY_DETECTION_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_RESOLUTION_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours (nightly)
const DEFAULT_RESOLUTION_CONTAINER_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours
// Decision 16 (docs/plans/plan-workstream-d.md Phase 1/2) — spec-code-ast-analysis.md
// "Performance": 10 minutes, an order of magnitude lighter than the 2h container cap above.
const DEFAULT_RESOLUTION_TENANT_INDEX_BUILD_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

function parseTenantIds(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

export function loadIndexingConfig(): IndexingConfig {
  const tenantIds = parseTenantIds(process.env.INDEXING_RAPTOR_TENANT_IDS);
  const communityDetectionTenantIds = parseTenantIds(process.env.INDEXING_COMMUNITY_DETECTION_TENANT_IDS);

  // Every numeric knob below goes through `parseOptionalNumber` (fail-fast:
  // unset/blank falls through to the caller's default, a non-numeric value
  // throws a named config error at load time) rather than a bare
  // `Number(raw)` — this loader's boolean knob already made this switch;
  // these numeric ones hadn't (code-review finding, fixed 2026-08-13): a bare
  // `Number(raw)` silently turns a typo'd/blank env var into `NaN`, which
  // then only explodes later, deep inside RAPTOR/chunking, instead of as a
  // clear boot-time error.
  return {
    chunkSizeTokens: parseOptionalNumber("INDEXING_CHUNK_SIZE_TOKENS", process.env.INDEXING_CHUNK_SIZE_TOKENS),
    chunker: {
      targetTokens: parseOptionalNumber("INDEXING_CHUNK_TARGET_TOKENS", process.env.INDEXING_CHUNK_TARGET_TOKENS),
      prefixReserveTokens: parseOptionalNumber(
        "INDEXING_CHUNK_PREFIX_RESERVE_TOKENS",
        process.env.INDEXING_CHUNK_PREFIX_RESERVE_TOKENS,
      ),
      overlapTokens: parseOptionalNumber("INDEXING_CHUNK_OVERLAP_TOKENS", process.env.INDEXING_CHUNK_OVERLAP_TOKENS),
    },
    tokenizerModel: process.env.INDEXING_TOKENIZER_MODEL,
    raptor: {
      enabled: tenantIds.length > 0,
      intervalMs:
        parseOptionalNumber("INDEXING_RAPTOR_INTERVAL_MS", process.env.INDEXING_RAPTOR_INTERVAL_MS) ??
        DEFAULT_RAPTOR_INTERVAL_MS,
      tenantIds,
      membershipThreshold: parseOptionalNumber(
        "INDEXING_RAPTOR_MEMBERSHIP_THRESHOLD",
        process.env.INDEXING_RAPTOR_MEMBERSHIP_THRESHOLD,
      ),
      globalNNeighbors: parseOptionalNumber(
        "INDEXING_RAPTOR_GLOBAL_N_NEIGHBORS",
        process.env.INDEXING_RAPTOR_GLOBAL_N_NEIGHBORS,
      ),
      localNNeighbors: parseOptionalNumber(
        "INDEXING_RAPTOR_LOCAL_N_NEIGHBORS",
        process.env.INDEXING_RAPTOR_LOCAL_N_NEIGHBORS,
      ),
    },
    communityDetection: {
      enabled: communityDetectionTenantIds.length > 0,
      intervalMs:
        parseOptionalNumber(
          "INDEXING_COMMUNITY_DETECTION_INTERVAL_MS",
          process.env.INDEXING_COMMUNITY_DETECTION_INTERVAL_MS,
        ) ?? DEFAULT_COMMUNITY_DETECTION_INTERVAL_MS,
      tenantIds: communityDetectionTenantIds,
    },
    resolution: {
      intervalMs:
        parseOptionalNumber("INDEXING_RESOLUTION_INTERVAL_MS", process.env.INDEXING_RESOLUTION_INTERVAL_MS) ??
        DEFAULT_RESOLUTION_INTERVAL_MS,
      containerTimeoutMs:
        parseOptionalNumber(
          "INDEXING_RESOLUTION_CONTAINER_TIMEOUT_MS",
          process.env.INDEXING_RESOLUTION_CONTAINER_TIMEOUT_MS,
        ) ?? DEFAULT_RESOLUTION_CONTAINER_TIMEOUT_MS,
      tenantIndexBuildTimeoutMs:
        parseOptionalNumber(
          "INDEXING_RESOLUTION_TENANT_INDEX_BUILD_TIMEOUT_MS",
          process.env.INDEXING_RESOLUTION_TENANT_INDEX_BUILD_TIMEOUT_MS,
        ) ?? DEFAULT_RESOLUTION_TENANT_INDEX_BUILD_TIMEOUT_MS,
    },
    recurringWindowsEnabled: enabledUnlessLiterallyFalse(process.env.INDEXING_RECURRING_WINDOWS),
    hybridRetrievalEnabled: process.env.INDEXING_HYBRID_RETRIEVAL === "true",
    hnswEfSearch: parseHnswEfSearch(process.env.INDEXING_HNSW_EF_SEARCH),
    hnswIterativeScan: parseHnswIterativeScan(process.env.INDEXING_HNSW_ITERATIVE_SCAN),
    skipUnchanged: process.env.INDEXING_SKIP_UNCHANGED === "true" ? "enforce" : process.env.INDEXING_SKIP_UNCHANGED === "shadow" ? "shadow" : "off",
    dedupSalt: parseDedupSalt(process.env.INDEXING_DEDUP_SALT),
    llmProvider: process.env.INDEXING_LLM_PROVIDER as LlmProviderSelector | undefined,
  };
}

const MAX_DEDUP_SALT_LENGTH = 128;

function parseDedupSalt(raw: string | undefined): string {
  const salt = (raw ?? "").trim();
  if (salt.length > MAX_DEDUP_SALT_LENGTH) {
    throw new Error(`INDEXING_DEDUP_SALT must be at most ${MAX_DEDUP_SALT_LENGTH} characters, got ${salt.length}`);
  }
  return salt;
}

/** `off` and unset both resolve to undefined (inert, like `hnswEfSearch`). */
function parseHnswIterativeScan(raw: string | undefined): IterativeScanMode | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  try {
    const mode = parseIterativeScan(raw);
    return mode === "off" ? undefined : mode;
  } catch {
    throw new Error(`INDEXING_HNSW_ITERATIVE_SCAN must be one of ${ITERATIVE_SCAN_MODES.join("|")}, got "${raw}"`);
  }
}

function parseHnswEfSearch(raw: string | undefined): number | undefined {
  const value = parseOptionalPositiveInteger("INDEXING_HNSW_EF_SEARCH", raw);
  if (value !== undefined && value > 1000) {
    throw new Error(`INDEXING_HNSW_EF_SEARCH must be <= 1000, got "${raw}"`);
  }
  return value;
}

/**
 * Builds `Chunker`'s per-format override map from this config's flat global
 * knobs, applying the same override uniformly to every `DocumentFormat` (see
 * the JUDGMENT CALL note above). Returns `{}` (every format keeps
 * `DEFAULT_CHUNKER_FORMAT_CONFIG`'s defaults) when no knob is set.
 */
export function buildChunkerOverrides(config: IndexingConfig): ChunkerConfigOverrides {
  const override: Partial<ChunkerFormatConfig> = {};
  if (config.chunker.targetTokens !== undefined) {
    override.targetTokens = config.chunker.targetTokens;
  }
  if (config.chunker.prefixReserveTokens !== undefined) {
    override.prefixReserveTokens = config.chunker.prefixReserveTokens;
  }
  if (config.chunker.overlapTokens !== undefined) {
    override.overlapTokens = config.chunker.overlapTokens;
  }

  if (Object.keys(override).length === 0) {
    return {};
  }

  return Object.fromEntries(
    ALL_DOCUMENT_FORMATS.map((format) => [format, override]),
  ) as ChunkerConfigOverrides;
}
