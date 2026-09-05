// The ACTUAL stable JSON API contract (plan-phase-6.md "7. The HTTP edge...":
// "A thin JSON API over WikiContent... the actual stable contract"),
// expressed here as plain functions rather than as wire bytes — the JSON
// route handlers in wiki-http-server.ts just serialize these functions'
// return values, and the reference display app (display.ts) calls the SAME
// functions to get its data.
//
// JUDGMENT CALL (see this stage's final report): the task brief requires the
// reference display app be "a genuine consumer of ONLY the JSON API, never
// reaching into WikiContent/StructureStore directly itself" (Key invariant
// 4). Rather than having display.ts perform a real self-addressed HTTP
// round-trip back into this same process (extra latency/complexity/failure
// modes for no additional coverage — the transport framing is already
// proven by this module's own JSON-API transport test), this file factors
// the actual data-fetching logic OUT of the JSON route handlers into these
// plain, transport-agnostic functions; `display.ts` depends on THESE
// functions, never on `WikiServerDeps.getPage`/`getStructureTree`/`search`
// (the `WikiContent` use cases) directly, and never on `structureStore`
// directly either. This is the same "shared data-fetching layer, two
// renderers" pattern common to SSR frameworks (e.g. a Next.js route handler
// and a server component sharing one loader function) — it keeps display.ts
// a genuine consumer of this module's own JSON-API-shaped functions, not of
// the underlying ports, while avoiding a real network hop to itself.
import type { AnswerResult, PageContent, SearchResults, StructureTree } from "../../domain/dtos.js";
import type { StructureStore } from "../../domain/ports.js";
import { PageNotFoundError } from "../../app/errors.js";
import type { QueryContext } from "../../domain/dtos.js";
import type { AnswerPort, GetPagePort, GetStructureTreePort, SearchPort } from "./ports.js";

export type PageLookup =
  | { kind: "page"; page: PageContent }
  | { kind: "redirect"; newSlug: string }
  | { kind: "not_found" };

/**
 * `GET /wiki/api/page/{ref}`'s underlying data fetch — resolves `slug` via
 * `WikiContent.getPage`, and on a miss, checks `wiki.redirect` BEFORE
 * reporting not-found (FR6 — "a retired slug must 302/301 to its new_slug,
 * not 404" — the redirect check the task brief requires happen "before any
 * 404"). `PageNotFoundError` is the ONLY error this catches to trigger the
 * redirect check — any other thrown error (a degraded/unavailable
 * dependency) propagates, becoming the route's 500, never silently
 * reinterpreted as "not found".
 */
export async function lookupPage(
  deps: { getPage: GetPagePort; structureStore: Pick<StructureStore, "getRedirect"> },
  slug: string,
  queryContext: QueryContext,
): Promise<PageLookup> {
  try {
    const page = await deps.getPage.execute({ slug }, queryContext);
    return { kind: "page", page };
  } catch (error) {
    if (!(error instanceof PageNotFoundError)) {
      throw error;
    }
    const redirect = await deps.structureStore.getRedirect(queryContext.tenantId, slug);
    if (redirect !== null) {
      return { kind: "redirect", newSlug: redirect.newSlug };
    }
    return { kind: "not_found" };
  }
}

/** `GET /wiki/api/structure`'s underlying data fetch. */
export async function lookupStructureTree(deps: { getStructureTree: GetStructureTreePort }, queryContext: QueryContext): Promise<StructureTree> {
  return deps.getStructureTree.execute(queryContext);
}

export interface SearchRequestBody {
  query: string;
  limit?: number;
  cursor?: string;
  includeRelated?: boolean;
}

/** `POST /wiki/api/search`'s underlying data fetch — a thin pass-through to
 * `WikiContent.search`, which is itself the SAME in-process
 * `search/app.Search` call `knowhow_search` uses (FR10; Key invariant 3). */
export async function runSearch(deps: { search: SearchPort }, body: SearchRequestBody, queryContext: QueryContext): Promise<SearchResults> {
  return deps.search.execute(body.query, queryContext, {
    limit: body.limit,
    cursor: body.cursor,
    includeRelated: body.includeRelated,
  });
}

/**
 * Bound on `POST /wiki/api/search`'s `query` length — the SAME reasoning
 * `MAX_ANSWER_QUERY_LENGTH` below documents, applied to search instead of
 * answer: `search/app.Search`'s query-planner routes any non-symbol-like
 * query through HyDE (`enrichment/`'s `layer5-hyde.ts`), which interpolates
 * the RAW query text verbatim into an LLM prompt with no length cap of its
 * own (`buildLayer5Prompt`). `rateLimiterFor`'s bucket only bounds request
 * VOLUME, not per-request LLM TOKEN COST, so an oversized query on this route
 * — or `GET /wiki/search`, the display route calling the exact same
 * `WikiContent.search`/HyDE path underneath — could inflate synthesis cost
 * or serve as a cost-based DoS lever exactly like the gap
 * `MAX_ANSWER_QUERY_LENGTH` already closes for `/wiki/api/answer`/`/wiki/ask`.
 */
export const MAX_SEARCH_QUERY_LENGTH = 500;

/**
 * Bounds on `POST /wiki/api/search`'s `limit`, matching `knowhow_search`'s
 * own `MIN_LIMIT`/`MAX_LIMIT` (mcp-server/app/search-tool.ts) since both are
 * a thin pass-through to the SAME `search/app.Search.execute` call
 * (spec-mcp-server.md "Pagination/limit defaults": "limit default 10, max
 * 50"). Without this bound, `search/app.Search.execute`'s `page =
 * remaining.slice(0, limit)` silently drops every result for `limit <= 0`
 * (bug found by code review: an empty page is returned with `hasMore: true`
 * but no `nextCursor`, since `buildNextCursor` requires a last page item to
 * anchor on — a dead-end for the caller) and, for a negative `limit`,
 * `hasMore = remaining.length > limit` is always `true`, so pagination never
 * terminates.
 */
export const MIN_SEARCH_LIMIT = 1;
export const MAX_SEARCH_LIMIT = 50;

/** Validates a parsed JSON search request body — a real branch worth its own
 * unit test (rule-testing rule 1), not folded silently into the route
 * handler. */
export function parseSearchRequestBody(raw: unknown): SearchRequestBody {
  if (typeof raw !== "object" || raw === null || !("query" in raw) || typeof (raw as { query: unknown }).query !== "string") {
    throw new InvalidSearchRequestError();
  }
  const body = raw as { query: string; limit?: unknown; cursor?: unknown; includeRelated?: unknown };
  if (body.query.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new InvalidSearchRequestError();
  }
  const limit = typeof body.limit === "number" ? body.limit : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < MIN_SEARCH_LIMIT || limit > MAX_SEARCH_LIMIT)) {
    throw new InvalidSearchRequestError();
  }
  return {
    query: body.query,
    limit,
    cursor: typeof body.cursor === "string" ? body.cursor : undefined,
    includeRelated: typeof body.includeRelated === "boolean" ? body.includeRelated : undefined,
  };
}

export class InvalidSearchRequestError extends Error {
  constructor() {
    super(
      `wiki/adapters/http: POST /wiki/api/search requires a JSON body with a string "query" field (<=${MAX_SEARCH_QUERY_LENGTH} chars) and an optional numeric "limit" field (integer, ${MIN_SEARCH_LIMIT}-${MAX_SEARCH_LIMIT})`,
    );
    this.name = "InvalidSearchRequestError";
  }
}

export interface AnswerRequestBody {
  query: string;
  limit?: number;
}

/**
 * Bounds on `POST /wiki/api/answer`'s request body beyond what
 * `parseSearchRequestBody` needs (docs/plans/plan-complete-wiki.md Phase 3
 * — a `plan-review` finding on the first draft: "the count-based rate
 * limiter alone bounds request VOLUME, not per-request LLM TOKEN COST — an
 * oversized query/`limit` inside an allowed request could still inflate
 * synthesis cost"). These two caps close that gap directly, independent of
 * `rateLimiterFor`'s answer-specific bucket (which only bounds how OFTEN a
 * caller may ask, not how EXPENSIVE any one ask is).
 */
export const MAX_ANSWER_QUERY_LENGTH = 500;
export const MAX_ANSWER_LIMIT = 20;

/** `POST /wiki/api/answer`'s underlying data fetch — a thin pass-through to
 * `WikiContent.answer`, itself backed by the SAME in-process
 * `search/app.SynthesizeAnswer` call (Phase 2). */
export async function runAnswer(deps: { answer: AnswerPort }, body: AnswerRequestBody, queryContext: QueryContext): Promise<AnswerResult> {
  return deps.answer.execute(body.query, queryContext, { limit: body.limit });
}

/** Validates a parsed JSON answer request body — a real branch worth its own
 * unit test (rule-testing rule 1), not folded silently into the route
 * handler. Rejects a non-integer `limit` (e.g. `5.5`) same as
 * `parseSearchRequestBody` does: `search/app.Search`'s downstream Postgres
 * query binds `limit` straight into a `LIMIT $n` clause with no explicit
 * cast, and Postgres infers that placeholder as `bigint` — a fractional
 * value there is a 500 ("invalid input syntax for type bigint"), not a
 * graceful degradation, so this must be caught here as a clean 400 instead. */
export function parseAnswerRequestBody(raw: unknown): AnswerRequestBody {
  if (typeof raw !== "object" || raw === null || !("query" in raw) || typeof (raw as { query: unknown }).query !== "string") {
    throw new InvalidAnswerRequestError();
  }
  const body = raw as { query: string; limit?: unknown };
  if (body.query.length > MAX_ANSWER_QUERY_LENGTH) {
    throw new InvalidAnswerRequestError();
  }
  const limit = typeof body.limit === "number" ? body.limit : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_ANSWER_LIMIT)) {
    throw new InvalidAnswerRequestError();
  }
  return { query: body.query, limit };
}

export class InvalidAnswerRequestError extends Error {
  constructor() {
    super(
      `wiki/adapters/http: POST /wiki/api/answer requires a JSON body with a string "query" field (<=${MAX_ANSWER_QUERY_LENGTH} chars) and an optional numeric "limit" field (integer, 1-${MAX_ANSWER_LIMIT})`,
    );
    this.name = "InvalidAnswerRequestError";
  }
}
