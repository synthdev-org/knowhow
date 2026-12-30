// `knowhow_fetch` tool handler — maps 1:1 onto `search/app.GetRef`
// (spec-mcp-server.md "knowhow_fetch"). `GetRef`/its underlying
// `parseDetailRef` (search/'s own, reused verbatim — never re-implemented
// here) already enforces the full identifier-scheme contract this tool
// needs with ZERO extra logic in this module:
//   - `entity:` ref            -> `InvalidRefError` thrown -> INVALID_ARGUMENT
//   - unrecognized prefix      -> `InvalidRefError` thrown -> INVALID_ARGUMENT
//   - `prop:` ref, not found   -> `NotFound` returned      -> NOT_FOUND
//     (propositions aren't populated until Phase 5 — degrade-to-empty, NOT
//     INVALID_ARGUMENT, because the prefix itself is valid)
//   - `summary:<uuid>`, absent or hard-filtered -> `NotFound` -> NOT_FOUND
//   - `doc:`/`chunk:`, absent OR hard-filtered -> `NotFound` -> NOT_FOUND
//     (deliberately conflated — spec-mcp-server.md "knowhow_fetch")
import { InvalidRefError } from "@knowhow/search";

import {
  isChunkDetail,
  isDocumentDetail,
  isNotFound,
  isPropositionDetail,
  isSummaryDetail,
} from "../domain/detail-types.js";
import { invalidArgument, McpToolError, notFound } from "../domain/errors.js";
import { renderConflictFlag, renderFactContext } from "../domain/fact-context.js";
import { buildObservedQueryContext, type MemoryReadHooks, type ResolvedIdentityForQuery, type WireQueryContext } from "../domain/query-context.js";
import { renderRef } from "../domain/refs.js";
import type { GetRefQueryPort } from "./ports.js";

export interface WireFetchInput {
  ref: string;
  query_context?: WireQueryContext;
}

/** R20d (docs/plans/plan-agent-notes.md Phase 4): present ONLY for a result from an unverified source (an agent note). */
export interface WireUnverifiedMark {
  unverified?: true;
  origin?: string;
}

function renderUnverifiedMark(detail: { unverified?: true; origin?: string }): WireUnverifiedMark {
  return detail.unverified === true ? { unverified: true, ...(detail.origin !== undefined ? { origin: detail.origin } : {}) } : {};
}

/** plan-rag-gaps-2026-12.md Phase 5: present ONLY when the read-time detector fired. Advisory; absence proves nothing. */
export interface WireInjectionMark {
  injection_suspected?: true;
}

function renderInjectionMark(detail: { injectionSuspected?: true }): WireInjectionMark {
  return detail.injectionSuspected === true ? { injection_suspected: true } : {};
}

export interface WireDocumentDetail extends WireUnverifiedMark, WireInjectionMark {
  ref: string;
  title: string | null;
  source: string;
  source_url: string | null;
  content: string;
  updated_at: string;
  // spec-search.md decision 6 / spec-reconciliation.md decision 6 — always
  // null for a document ref (no fact_context of its own), same as indexing/'s
  // own PgIndexQuery.getDetail document arm.
  conflict_flag: ReturnType<typeof renderConflictFlag>;
}

export interface WireChunkDetail extends WireUnverifiedMark, WireInjectionMark {
  ref: string;
  document_ref: string;
  content: string;
  fact_context: ReturnType<typeof renderFactContext>;
  summary: string | null;
  conflict_flag: ReturnType<typeof renderConflictFlag>;
}

export interface WirePropositionDetail extends WireUnverifiedMark, WireInjectionMark {
  ref: string;
  chunk_ref: string;
  document_ref: string;
  content: string;
  fact_context: ReturnType<typeof renderFactContext>;
  conflict_flag: ReturnType<typeof renderConflictFlag>;
}

// Aggregate (RAPTOR summary) detail — plan-workstream-4.md A7: member_refs
// are the caller-visible member chunks, silently capped at 200 by the data
// owner; no truncation flag (it would be an oracle for hidden members).
/** Wire-level backstop for the adapter's own cap (plan A7); silent, no flag. */
const AGGREGATE_MEMBER_REF_CAP = 200;

export interface WireSummaryDetail extends WireInjectionMark {
  ref: string;
  level: number;
  content: string;
  member_refs: string[];
}

export type WireFetchOutput = WireDocumentDetail | WireChunkDetail | WirePropositionDetail | WireSummaryDetail;

export type FetchRefType = "doc" | "chunk" | "prop" | "summary" | "unknown";
export type FetchOutcome = "found" | "not_found" | "invalid_ref" | "error";

/** Closed-enum label for the metric: never the raw ref (unbounded cardinality). */
function fetchRefType(ref: string): FetchRefType {
  const prefix = ref.split(":", 1)[0];
  return prefix === "doc" || prefix === "chunk" || prefix === "prop" || prefix === "summary" ? prefix : "unknown";
}

export interface FetchToolDeps extends MemoryReadHooks {
  getRef: GetRefQueryPort;
  /**
   * Observability: one call per fetch with its ref type, outcome and wall
   * time (plan-workstream-4.md follow-up). Feeds `mcp_fetch_duration_ms`; the
   * `summary` / `not_found` series is the only signal for aggregate refs
   * dangling after a RAPTOR rebuild. Must not throw — failures are swallowed.
   */
  onFetchOutcome?: (refType: FetchRefType, outcome: FetchOutcome, durationMs: number) => void;
}

export async function handleFetchTool(
  input: WireFetchInput,
  identity: ResolvedIdentityForQuery,
  deps: FetchToolDeps,
): Promise<WireFetchOutput> {
  const startedAt = Date.now();
  let outcome: FetchOutcome = "error";
  try {
    const result = await fetchDetail(input, identity, deps);
    outcome = "found";
    return result;
  } catch (error) {
    if (error instanceof McpToolError) {
      outcome = error.code === "NOT_FOUND" ? "not_found" : "invalid_ref";
    }
    throw error;
  } finally {
    try {
      deps.onFetchOutcome?.(fetchRefType(input.ref), outcome, Date.now() - startedAt);
    } catch {
      // a metrics callback must never fail a fetch
    }
  }
}

async function fetchDetail(
  input: WireFetchInput,
  identity: ResolvedIdentityForQuery,
  deps: { getRef: GetRefQueryPort } & MemoryReadHooks,
): Promise<WireFetchOutput> {
  const queryContext = buildObservedQueryContext("fetch", identity, input.query_context, false, deps);

  let detail;
  try {
    detail = await deps.getRef.execute(input.ref, queryContext);
  } catch (cause) {
    if (cause instanceof InvalidRefError) {
      throw invalidArgument(cause.message);
    }
    throw cause;
  }

  if (isNotFound(detail)) {
    throw notFound(`ref ${JSON.stringify(input.ref)} not found`);
  }
  return renderDetail(detail);
}

type FoundDetail = Exclude<Awaited<ReturnType<GetRefQueryPort["execute"]>>, { kind: "NotFound" }>;

function renderDetail(detail: FoundDetail): WireFetchOutput {
  if (isDocumentDetail(detail)) {
    return {
      ref: renderRef(detail.ref),
      title: detail.title,
      source: detail.source,
      source_url: detail.sourceURL,
      content: detail.content,
      updated_at: detail.updatedAt,
      conflict_flag: renderConflictFlag(detail.conflictFlag),
      ...renderUnverifiedMark(detail),
      ...renderInjectionMark(detail),
    };
  }
  if (isChunkDetail(detail)) {
    return {
      ref: renderRef(detail.ref),
      document_ref: renderRef(detail.documentRef),
      content: detail.content,
      fact_context: renderFactContext(detail.factContext),
      summary: detail.summary,
      conflict_flag: renderConflictFlag(detail.conflictFlag),
      ...renderUnverifiedMark(detail),
      ...renderInjectionMark(detail),
    };
  }
  if (isPropositionDetail(detail)) {
    return {
      ref: renderRef(detail.ref),
      chunk_ref: renderRef(detail.chunkRef),
      document_ref: renderRef(detail.documentRef),
      content: detail.content,
      fact_context: renderFactContext(detail.factContext),
      conflict_flag: renderConflictFlag(detail.conflictFlag),
      ...renderUnverifiedMark(detail),
      ...renderInjectionMark(detail),
    };
  }
  if (isSummaryDetail(detail)) {
    return {
      ref: renderRef(detail.ref),
      level: detail.level,
      content: detail.content,
      member_refs: detail.memberRefs.slice(0, AGGREGATE_MEMBER_REF_CAP).map(renderRef),
      ...renderInjectionMark(detail),
    };
  }
  // Defensive: unreachable, the guards above cover the closed union.
  throw new Error("mcp-server: GetRef returned an unrecognized detail shape");
}
