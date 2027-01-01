// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module (in practice, only the
// composition root — apps/server/src/main.ts — since mcp-server/ has no
// downstream module consumers of its own) reaches mcp-server/ only through
// these names, never by deep-importing a file under domain/, app/, or
// adapters/.
//
// This slice (docs/plans/plan-phase-4.md's mcp-server/ slice) is this
// module's first real content — a thin transport adapter over search/app's
// Query port, with request-edge identity resolution via identity/'s
// IdentityResolver. See spec-mcp-server.md (tool/resource surface, JSON
// shapes, error semantics, identifier scheme) and this phase's plan
// ("F. mcp-server").

// domain/ — pure types, wire-shape mapping, and the two error vocabularies
// (McpToolError's three codes; McpAuthError's two auth failure modes) —
// all SDK-agnostic, unit-tested independently of the MCP SDK/transport.
export { McpToolError, NotImplementedUntilPhase6Error, ambiguousReference, invalidArgument, notFound } from "./domain/errors.js";
export type { ToolErrorCode } from "./domain/errors.js";
export { McpAuthError, resolvePrincipal } from "./domain/auth-error.js";
export { buildQueryContext } from "./domain/query-context.js";
export type { ResolvedIdentityForQuery, WireQueryContext } from "./domain/query-context.js";
export { renderFactContext } from "./domain/fact-context.js";
// `WireCompactFactContext` exported alongside `WireFactContext` (code-review
// finding) so tools/golden-set-mcp-payload-eval.ts can build its fixtures
// against the real wire types instead of hand-mirroring narrower ones that
// drift from domain/fact-context.ts's actual literal-union field types.
export type { WireCompactFactContext, WireFactContext } from "./domain/fact-context.js";
export { renderEntityRef, renderRef } from "./domain/refs.js";
export type { ToonEncoderPort } from "./domain/toon-encoder.js";
// docs/plans/plan-axi-mcp-adaptation.md Phase 1 — exported (not just used
// internally by search-tool.ts) so tools/golden-set-mcp-payload-eval.ts can
// build its own fixtures' `suggested_next` field with the SAME logic
// `knowhow_search` actually ships, instead of a hand-rolled duplicate
// (code-review finding).
export { suggestedNextFor } from "./domain/suggested-next.js";
export type { SuggestedNextHint } from "./domain/suggested-next.js";
export { isChunkDetail, isDocumentDetail, isNotFound, isPropositionDetail } from "./domain/detail-types.js";
export type { ChunkDetail, DocumentDetail, PropositionDetail } from "./domain/detail-types.js";

// app/ — the three tool handlers + the three resource handlers, each 1:1
// over one search/app Query use case, zero business logic (rule 7). Also
// the narrow per-consumer port interfaces (`McpServerDeps`) this module
// depends on — the composition root supplies the concrete instances.
export { handleSearchTool, DEFAULT_WIRE_SEARCH_LIMIT } from "./app/search-tool.js";
export type { WireSearchInput, WireSearchOutput, WireSearchResultItem, WireRelatedEntity } from "./app/search-tool.js";
export { handleFetchTool } from "./app/fetch-tool.js";
export type { WireFetchInput, WireFetchOutput, WireDocumentDetail, WireChunkDetail, WirePropositionDetail } from "./app/fetch-tool.js";
export { handleRelatedTool, DEFAULT_WIRE_RELATED_DEPTH } from "./app/related-tool.js";
export type { WireRelatedInput, WireRelatedOutput, WireEntityRef, WireRelatedEdge } from "./app/related-tool.js";
export { DEFAULT_PROJECTS_MIN_ACCESS_LEVEL, handleDocumentsResource, handleGraphResource, handleProjectsResource, handleStatsResource } from "./app/resources.js";
export type { WireProjectsOutput } from "./app/resources.js";
export { handleForgetTool, handleMyMemoriesTool, handleRememberTool, handleShareTool } from "./app/memory-tools.js";
export type { WireForgetInput, WireMyMemoriesInput, WireRememberInput, WireShareInput } from "./app/memory-tools.js";
export { EXPECTED_SEARCHABLE_WITHIN_S } from "./domain/memory-wire.js";
export type {
  MemoryCaller,
  MemoryDeniedReason,
  MemoryFailure,
  MemoryForgetAck,
  MemoryForgetAllAck,
  MemoryListing,
  MemoryListItem,
  MemoryNoteFields,
  MemoryResult,
  MemoryShareAck,
  MemoryTool,
  MemoryToolOutcome,
  MemoryReadVisibility,
  MemoryVisibility,
  MemoryWriteAck,
} from "./domain/memory-wire.js";
export type {
  MemoryWritePort,
  GetRefQueryPort,
  GetRelatedQueryPort,
  McpServerDeps,
  ProjectCatalogEntry,
  ProjectCatalogPort,
  ProjectCatalogResult,
  SourceCatalogCaller,
  SourceCatalogEntry,
  SourceCatalogPort,
  SourceCatalogResult,
  ProjectsResourceOutcome,
  SearchQueryPort,
} from "./app/ports.js";

// adapters/ — `toonEncoder` is the sole production `ToonEncoderPort`
// implementation (domain/toon-encoder.ts); the composition root
// (apps/server/src/main.ts) wires it into `McpServerDeps.toonEncoder`,
// never constructed inside this module's own app/adapters layers (rule 5).
export { toonEncoder } from "./adapters/toon-encoding.js";

// adapters/http/ — the one HTTP adapter this module owns: the real
// StreamableHTTPServerTransport wiring (stateless, mounted at /mcp) plus
// /health and /ready. `createMcpServer` is this module's server-construction
// entry point (the composition root's later-stage wiring calls it with the
// real Query-port instances and IdentityResolver — never constructed here,
// rule 5).
export { createMcpServer } from "./adapters/http/mcp-http-server.js";
export type { McpHttpServerOptions } from "./adapters/http/mcp-http-server.js";
export { authenticateRequest, extractCredential } from "./adapters/http/edge.js";
// docs/plans/plan-axi-mcp-adaptation.md Phase 3 — `successResult` is the
// one shared serialization seam both wire formats (JSON/TOON) funnel
// through (tool-registrations.ts's own header comment). Exported so
// tools/golden-set-mcp-payload-eval.ts can drive it directly on
// hand-constructed fixtures (architecture rule 14 — an external consumer,
// even a standalone eval script, may only reach a symbol that is part of
// this module's declared exports; deep-importing adapters/http/
// tool-registrations.ts from outside the module would violate that).
export { successResult } from "./adapters/http/tool-registrations.js";
export type { ResponseFormat, ResponseFormatOptions, ResponseFormatOutcome, ToolCallResult } from "./adapters/http/tool-registrations.js";
