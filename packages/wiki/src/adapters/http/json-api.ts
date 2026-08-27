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

/** Validates a parsed JSON search request body — a real branch worth its own
 * unit test (rule-testing rule 1), not folded silently into the route
 * handler. */
export function parseSearchRequestBody(raw: unknown): SearchRequestBody {
  if (typeof raw !== "object" || raw === null || !("query" in raw) || typeof (raw as { query: unknown }).query !== "string") {
    throw new InvalidSearchRequestError();
  }
  const body = raw as { query: string; limit?: unknown; cursor?: unknown; includeRelated?: unknown };
  return {
    query: body.query,
    limit: typeof body.limit === "number" ? body.limit : undefined,
    cursor: typeof body.cursor === "string" ? body.cursor : undefined,
    includeRelated: typeof body.includeRelated === "boolean" ? body.includeRelated : undefined,
  };
}

export class InvalidSearchRequestError extends Error {
  constructor() {
    super('wiki/adapters/http: POST /wiki/api/search requires a JSON body with a string "query" field');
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
 * handler. */
export function parseAnswerRequestBody(raw: unknown): AnswerRequestBody {
  if (typeof raw !== "object" || raw === null || !("query" in raw) || typeof (raw as { query: unknown }).query !== "string") {
    throw new InvalidAnswerRequestError();
  }
  const body = raw as { query: string; limit?: unknown };
  if (body.query.length > MAX_ANSWER_QUERY_LENGTH) {
    throw new InvalidAnswerRequestError();
  }
  const limit = typeof body.limit === "number" ? body.limit : undefined;
  if (limit !== undefined && (limit < 1 || limit > MAX_ANSWER_LIMIT)) {
    throw new InvalidAnswerRequestError();
  }
  return { query: body.query, limit };
}

export class InvalidAnswerRequestError extends Error {
  constructor() {
    super(
      `wiki/adapters/http: POST /wiki/api/answer requires a JSON body with a string "query" field (<=${MAX_ANSWER_QUERY_LENGTH} chars) and an optional numeric "limit" field (1-${MAX_ANSWER_LIMIT})`,
    );
    this.name = "InvalidAnswerRequestError";
  }
}
