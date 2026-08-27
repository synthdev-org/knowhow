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
//   - `doc:`/`chunk:`, absent OR hard-filtered -> `NotFound` -> NOT_FOUND
//     (deliberately conflated — spec-mcp-server.md "knowhow_fetch")
import { InvalidRefError } from "@knowhow/search";

import {
  isChunkDetail,
  isDocumentDetail,
  isNotFound,
  isPropositionDetail,
} from "../domain/detail-types.js";
import { invalidArgument, notFound } from "../domain/errors.js";
import { renderConflictFlag, renderFactContext } from "../domain/fact-context.js";
import { buildQueryContext, type ResolvedIdentityForQuery, type WireQueryContext } from "../domain/query-context.js";
import { renderRef } from "../domain/refs.js";
import type { GetRefQueryPort } from "./ports.js";

export interface WireFetchInput {
  ref: string;
  query_context?: WireQueryContext;
}

export interface WireDocumentDetail {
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

export interface WireChunkDetail {
  ref: string;
  document_ref: string;
  content: string;
  fact_context: ReturnType<typeof renderFactContext>;
  summary: string | null;
  conflict_flag: ReturnType<typeof renderConflictFlag>;
}

export interface WirePropositionDetail {
  ref: string;
  chunk_ref: string;
  document_ref: string;
  content: string;
  fact_context: ReturnType<typeof renderFactContext>;
  conflict_flag: ReturnType<typeof renderConflictFlag>;
}

export type WireFetchOutput = WireDocumentDetail | WireChunkDetail | WirePropositionDetail;

export async function handleFetchTool(
  input: WireFetchInput,
  identity: ResolvedIdentityForQuery,
  deps: { getRef: GetRefQueryPort },
): Promise<WireFetchOutput> {
  const queryContext = buildQueryContext(identity, input.query_context);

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
  if (isDocumentDetail(detail)) {
    return {
      ref: renderRef(detail.ref),
      title: detail.title,
      source: detail.source,
      source_url: detail.sourceURL,
      content: detail.content,
      updated_at: detail.updatedAt,
      conflict_flag: renderConflictFlag(detail.conflictFlag),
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
    };
  }
  // Defensive: `DetailResult`'s union is closed (NotFound | Document | Chunk |
  // Proposition) — unreachable given the three type-guards above already
  // covered every non-NotFound branch.
  throw new Error("mcp-server: GetRef returned an unrecognized detail shape");
}
