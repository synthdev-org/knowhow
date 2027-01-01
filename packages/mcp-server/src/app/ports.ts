/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// The three `search/app` `Query` port use cases mcp-server depends on
// (spec-mcp-server.md "Required search/app use cases"; freeze #4). Declared
// here as narrow, per-consumer interfaces (architecture rule 14: "several
// narrow, purpose-built ports, one per real consumer relationship") rather
// than importing the concrete `Search`/`GetRef`/`GetRelated` CLASSES as
// mcp-server's own dependency types — the composition root's real instances
// satisfy these structurally (TypeScript structural typing), and so does
// any fake a unit test constructs (rule-testing rule 4 — "fakes/mocks only
// at ports").
//
// `search/`'s own barrel does not export a single combined `Query` interface
// (it exports `Search`/`GetRef`/`GetRelated` as three separate classes) —
// these three interfaces ARE this module's "Query port", matching
// spec-mcp-server.md's naming, without requiring a change to search/'s
// already-frozen barrel (a JUDGMENT CALL — see this stage's final report).
import type { GetRelated, QueryContext, ReflectOutcome, SearchOpts, SearchResult } from "@knowhow/search";
import type { AccessLevel, IdentityResolver } from "@knowhow/identity";

import type { DetailResult } from "../domain/detail-types.js";
import type {
  MemoryCaller,
  MemoryDeniedReason,
  MemoryForgetAck,
  MemoryForgetAllAck,
  MemoryListing,
  MemoryNoteFields,
  MemoryResult,
  MemoryShareAck,
  MemoryTool,
  MemoryToolOutcome,
  MemoryVisibility,
  MemoryWriteAck,
} from "../domain/memory-wire.js";
import type { MemoryReadHooks } from "../domain/query-context.js";
import type { ToonEncoderPort } from "../domain/toon-encoder.js";
import type { FetchToolDeps } from "./fetch-tool.js";

export type { QueryContext, SearchOpts, SearchResult };

// docs/plans/plan-axi-mcp-adaptation.md Phase 3 (spec-axi.md R1.1-R1.4).
// Canonically defined here (not in adapters/http/tool-registrations.ts,
// which re-exports these two) so this file's own `McpServerDeps.
// onResponseFormatOutcome` field below can reference them directly —
// architecture rule 2 ("depend inward only... infrastructure depends on
// domain, never the reverse") means this app-layer port must not import a
// type back out of adapters/http/.
export type ResponseFormat = "json" | "toon";

// Phase 3 "Observability & rollback" — labels for `mcp_response_format_
// requests_total{format, outcome}` (built in apps/server/src/main.ts,
// threaded down as `McpServerDeps.onResponseFormatOutcome`, the SAME
// "counter built in main.ts, passed down as an explicit callback arg" shape
// `SearchDeps.onRerankOutcome` already establishes). Mirrors the sibling
// degradation-rate counters this repo already has
// (`search_rerank_total{outcome}`, `search_answer_synthesis_total{outcome}`)
// — the question this risk profile needs answered is "how often/why does
// TOON encoding fail," not just "how often is it requested."
export type ResponseFormatOutcome = "success" | "encode_failed" | "disabled" | "input_too_large";

export interface SearchQueryPort {
  execute(query: string, queryContext: QueryContext, opts?: SearchOpts): Promise<SearchResult>;
}

export interface GetRefQueryPort {
  execute(ref: string, queryContext: QueryContext): Promise<DetailResult>;
}

/** Structurally identical to `@knowhow/search`'s exported `GetRelated` class — declared as its own narrow interface per the module doc comment above. */
export type GetRelatedQueryPort = Pick<GetRelated, "execute">;

/**
 * docs/plans/plan-rag-gaps-2026-12.md Phase 3 (R4): what `knowhow://projects` may know about a project. Plain data only
 * (rules 3, 10): a name, whether it is enabled, and its scope tags. No containers, source ids or secret-presence fields.
 * `scopes` follows spec-mcp-server.md's A8 rule: the union of the scope tags of the project's enabled sources.
 */
export interface ProjectCatalogEntry {
  name: string;
  enabled: boolean;
  scopes: string[];
}

/** `unavailable` is never an empty `ok`: an empty list would read as "not enabled for this project". */
export type ProjectCatalogResult =
  | { status: "ok"; projects: ProjectCatalogEntry[]; truncated: boolean }
  | { status: "unavailable"; reason: "projects_disabled" | "store_error" };

export interface ProjectCatalogPort {
  listProjects(ctx: { tenantId: string }): Promise<ProjectCatalogResult>;
}

/** Closed label set for `mcp_projects_resource_read_total{outcome}` (INV-X2). */
export type ProjectsResourceOutcome = "ok" | "denied" | "unavailable";

/**
 * spec-shared-memory.md Phase 2 decision 11: the write edge into agent-notes/, as plain DTOs (rule 10). Implemented by an
 * adapter at the composition root over agent-notes/app; this module imports nothing from agent-notes. The caller is built
 * from the resolved principal only; no method takes an owner, viewer or tenant argument.
 */
export interface MemoryWritePort {
  remember(caller: MemoryCaller, input: { key: string; fields: MemoryNoteFields; visibility?: MemoryVisibility; group?: string; ttlDays?: number }): Promise<MemoryResult<MemoryWriteAck>>;
  share(caller: MemoryCaller, input: { key: string; group?: string }): Promise<MemoryResult<MemoryShareAck>>;
  unshare(caller: MemoryCaller, input: { key: string }): Promise<MemoryResult<MemoryShareAck>>;
  forget(caller: MemoryCaller, input: { key: string }): Promise<MemoryResult<MemoryForgetAck>>;
  /** Every note the caller owns, never anyone else's; the caller is the only input. */
  forgetAll(caller: MemoryCaller, input: { confirm: true }): Promise<MemoryResult<MemoryForgetAllAck>>;
  /** The caller's own namespace only. */
  list(caller: MemoryCaller, input: { limit?: number; cursor?: string }): Promise<MemoryResult<MemoryListing>>;
}

/**
 * plan-memory-reflect.md Phase 3: search/app's `Reflect` use case, as a narrow port. The member id is the resolved principal's,
 * the QueryContext carries the viewer and group set; nothing in the call is caller-supplied.
 */
export interface ReflectPort {
  execute(query: string, scope: "memory" | "all", memberId: string, queryContext: QueryContext): Promise<ReflectOutcome>;
}

/**
 * spec-mcp-server.md "knowhow_sources": what is indexed for the caller, as plain data (rules 3, 10). The implementation
 * (composition root) owns the join across indexing, the connector runtime and projects and EVERY visibility decision:
 * an entry the caller may not read is absent and contributes to no count, total or `truncated`. Secrets, connector config,
 * base URLs and raw error text are not part of the shape.
 */
export interface SourceCatalogCaller {
  tenantId: string;
  accessLevel: AccessLevel;
  /** `user:<memberId>`, or null (org-visible documents only). */
  viewer: string | null;
  viewerGroups: string[];
}

export interface SourceCatalogEntry {
  source: string;
  label: string;
  project: { name: string; enabled: boolean } | null;
  enabled: boolean;
  documents: number;
  lastIndexedAt: string | null;
  lastSyncAt: string | null;
  /** `push`: fed by push or generated content, so there is no pull sync to report. */
  syncState: "ok" | "failing" | "quarantined" | "never_synced" | "push";
  errorClass: string | null;
  llmEnrichment: "on" | "off" | "mixed" | null;
  policyTier: "project" | "container" | "tenant_default" | null;
}

export interface SourceCatalogResult {
  sources: SourceCatalogEntry[];
  projectsEnabled: boolean;
  truncated: boolean;
}

export interface SourceCatalogPort {
  list(caller: SourceCatalogCaller): Promise<SourceCatalogResult>;
}

export interface McpServerDeps {
  search: SearchQueryPort;
  getRef: GetRefQueryPort;
  getRelated: GetRelatedQueryPort;
  identityResolver: IdentityResolver;
  /**
   * docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.1-R2.3) —
   * `MCP_COMPACT_FACT_CONTEXT_ENABLED`'s resolved value, read once at the
   * composition root (apps/server/src/main.ts) and threaded here so
   * search-tool.ts/related-tool.ts never read `process.env` directly
   * (architecture rule 13). A flat boolean field, mirroring
   * `SearchDeps.rerankEnabled?: boolean`'s shape (packages/search/src/app/
   * search.ts) exactly rather than a wrapped config object — search-tool.ts/
   * related-tool.ts resolve `useCompact = compactFactContextEnabled &&
   * input.full_context !== true` from it directly. `knowhow_fetch`
   * (fetch-tool.ts) deliberately has no dependency on this field at all
   * (R2.2) — it keeps returning the full `fact_context` shape
   * unconditionally, exactly matching pre-Phase-2 behavior.
   */
  compactFactContextEnabled: boolean;
  /**
   * docs/plans/plan-codebase-conventions.md Phase 5 (R23, R24) - CONVENTIONS_ENABLED's resolved value, read once at the
   * composition root. Off/undefined: `knowhow_search` neither emits the profile `suggested_next` pointer nor tells agents
   * to fetch a conventions profile (an unmaintained profile must not be advertised).
   */
  conventionsEnabled?: boolean;
  /**
   * Observability & rollback (Phase 2 "Observability & rollback"; spec-axi.md
   * Observability NFR) — increments `mcp_full_context_requests_total`
   * whenever a caller explicitly sets `full_context: true` on
   * knowhow_search/knowhow_related (regardless of
   * `compactFactContextEnabled`'s own state), the named signal for whether
   * real traffic requests expansion often enough to reconsider the compact
   * field set. Built in apps/server/src/main.ts (`meter.createCounter`) and
   * threaded down as an explicit callback — the SAME "counter built in
   * main.ts, passed down as an explicit arg" shape already established by
   * `SearchDeps.onRerankOutcome` -> `search_rerank_total` and identity/'s
   * `oauthResolutionFailures` counter. Optional so callers/tests that don't
   * care about this signal (the overwhelming majority) can omit it.
   */
  onFullContextRequested?: () => void;
  /**
   * docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step 5 (spec-axi.md
   * R1.1-R1.4) — `TOON_ENCODING_ENABLED`'s resolved value, threaded through
   * the EXACT SAME three-file path Phase 2 already established for
   * `compactFactContextEnabled` above (apps/server/src/config/
   * mcp-server.config.ts parses it, apps/server/src/main.ts wires it here).
   * Unlike `compactFactContextEnabled` (default OFF — a genuine
   * backward-compat risk), this defaults ON
   * (`enabledUnlessLiterallyFalse`, the same default-on convention
   * `SEARCH_RERANK_ENABLED` uses) — TOON itself is already caller-opt-in via
   * `response_format`, so this flag's only job is a fast, code-revert-free
   * emergency OFF switch (Security review "Secrets/supply chain": a
   * *compromised* pinned package, not a *buggy* one), not adoption gating.
   * `tool-registrations.ts`'s `resolveResponseFormat` reads this directly;
   * `response_format: "toon"` + this `false` short-circuits to
   * `encodingFailed`'s `INVALID_ARGUMENT` WITHOUT ever calling `encodeToon`.
   */
  toonEncodingEnabled: boolean;
  /**
   * The `ToonEncoderPort` this deployment actually encodes TOON responses
   * with (domain/toon-encoder.ts) — `adapters/toon-encoding.ts`'s
   * `toonEncoder` in every real deployment, a fake in tests (rule-testing
   * rule 4). Required, not optional: unlike `onFullContextRequested`/
   * `onResponseFormatOutcome` (genuinely optional observability hooks),
   * every `response_format: "toon"` request needs a real encoder to do
   * anything useful, so there is no meaningful "caller doesn't care" default
   * the way there is for a metrics callback.
   */
  toonEncoder: ToonEncoderPort;
  /**
   * Phase 3 "Observability & rollback" — increments
   * `mcp_response_format_requests_total{format, outcome}` for every
   * `response_format: "toon"` request (deliberately NOT called for plain
   * JSON responses — JSON has no analogous failure mode this counter's
   * `outcome` label distinguishes, so counting it would add a label
   * dimension with no diagnostic value; see tool-registrations.ts's own doc
   * comment on `ResponseFormatOutcome`). Built in apps/server/src/main.ts
   * (`meter.createCounter`) and threaded down as an explicit callback — the
   * SAME shape as `onFullContextRequested` above and
   * `SearchDeps.onRerankOutcome`. Optional so tests/call sites that don't
   * care about this signal can omit it.
   */
  onResponseFormatOutcome?: (format: ResponseFormat, outcome: ResponseFormatOutcome) => void;
  /**
   * Feeds `mcp_fetch_duration_ms{ref_type, outcome}` — one call per
   * knowhow_fetch. Same optional-callback shape as the hooks above. Exists
   * because aggregate (`summary:`) fetches are a new unbounded-input query and
   * their `not_found` rate is the only signal for refs dangling after a RAPTOR
   * rebuild (summary ids change every run).
   */
  onFetchOutcome?: FetchToolDeps["onFetchOutcome"];
  /** absent = `knowhow_sources` is not registered. */
  sourceCatalog?: SourceCatalogPort;
  /** Phase 3: absent = the resource reports `unavailable/projects_disabled`. Wired at the composition root. */
  projectCatalog?: ProjectCatalogPort;
  /** Phase 3 (Q7): minimum `access_level` to read `knowhow://projects`. Default `internal`. */
  projectsResourceMinAccessLevel?: AccessLevel;
  /** Phase 3: feeds `mcp_projects_resource_read_total{outcome}`. */
  onProjectsResourceRead?: (outcome: ProjectsResourceOutcome, reason?: string) => void;
  /** A strict-mode request rejected at the wire (too many scopes, malformed tag) before reaching search/. Feeds `search_strict_scope_total{outcome=rejected_invalid}`. */
  onStrictScopeRejected?: () => void;
  /** Feeds `memory_viewer_missing_total{surface,reason}`; fires when a wire viewer/owner/visibility is rejected. */
  onViewerMissing?: MemoryReadHooks["onViewerMissing"];
  /** Feeds `memory_visibility_reads_total{surface,viewer_kind}`; one call per read tool request that built a context. */
  onVisibilityRead?: MemoryReadHooks["onVisibilityRead"];
  /** Phase 3: audit trail, one info record per read (subject, outcome, result count; never names or tags). */
  auditLog?: (event: "projects_resource_read", fields: { subject: string; outcome: ProjectsResourceOutcome; count: number }) => void;
  /** plan-memory-reflect.md Phase 3: absent = `knowhow_reflect` is not registered. There is no env switch; the tenant's `reflectEnabled` setting is the gate inside `Reflect`. */
  reflect?: ReflectPort;
  /** Feeds `memory_reflect_calls_total{outcome="denied"}`: a reflect call with no member behind the credential. Every other outcome is counted inside `Reflect`. */
  onReflectDenied?: () => void;
  /** Feeds `memory_reflect_calls_total{outcome="invalid"}`: a bad query or a not-configured denial (keeps the outcome denominator complete). */
  onReflectInvalid?: () => void;
  /** Structured sink: tenant and member ids, query LENGTH, status and counts. Never the query, the answer or any note text. `warn` for a budget denial and failures, default info. */
  reflectLog?: (event: string, fields: Record<string, unknown>, level?: "info" | "warn") => void;
  /** Phase 2: absent = the four memory tools are not registered. */
  memoryWrite?: MemoryWritePort;
  /** Feeds `mcp_memory_tool_calls_total{tool,outcome,denied_reason}`; one call per memory tool call. */
  onMemoryToolCall?: (tool: MemoryTool, outcome: MemoryToolOutcome, deniedReason?: MemoryDeniedReason) => void;
  /** Feeds `mcp_memory_tool_duration_seconds{tool,outcome}`. */
  onMemoryToolDuration?: (tool: MemoryTool, seconds: number, outcome: MemoryToolOutcome) => void;
  /** Structured log sink for memory tool denials and failures (ids only, never note text or key material). */
  memoryLog?: (level: "warn" | "error", event: string, fields: Record<string, unknown>) => void;
}
