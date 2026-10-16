import { describe, expect, it } from "vitest";
import { CURSOR_VECTOR_DIMENSIONS, encodeCursor } from "@knowhow/search";

import type { AnswerResult, PageContent, QueryContext, RedirectRecord, StructureTree } from "../../domain/dtos.js";
import type { StructureStore } from "../../domain/ports.js";
import { PageNotFoundError } from "../../app/errors.js";
import {
  InvalidAnswerRequestError,
  InvalidSearchRequestError,
  lookupPage,
  lookupStructureTree,
  MAX_ANSWER_LIMIT,
  MAX_ANSWER_QUERY_LENGTH,
  MAX_SEARCH_LIMIT,
  MAX_SEARCH_QUERY_LENGTH,
  parseAnswerRequestBody,
  parseSearchRequestBody,
  runAnswer,
  runSearch,
} from "./json-api.js";
import type { AnswerPort, GetPagePort, GetStructureTreePort, SearchPort } from "./ports.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "t-1",
  accessLevel: "internal",
  asOf: "2026-07-24T00:00:00.000Z",
  includeSuperseded: false,
  includeExpired: false,
};

function samplePage(): PageContent {
  return {
    ref: "wikipage:1",
    slug: "widgets",
    title: "Widgets",
    body: "# Widgets\n\nAll about widgets.",
    citations: [],
    memberEntities: [],
    breadcrumbs: [],
    updatedAt: "2026-07-24T00:00:00.000Z",
  };
}

describe("lookupPage", () => {
  it("returns the page when GetPage resolves it", async () => {
    const getPage: GetPagePort = { execute: async () => samplePage() };
    const structureStore: Pick<StructureStore, "getRedirect"> = { getRedirect: async () => null };

    const result = await lookupPage({ getPage, structureStore }, "widgets", QUERY_CONTEXT);

    expect(result).toEqual({ kind: "page", page: samplePage() });
  });

  it("checks wiki.redirect BEFORE reporting not-found, on a PageNotFoundError (FR6)", async () => {
    const getPage: GetPagePort = {
      execute: async () => {
        throw new PageNotFoundError("old-slug");
      },
    };
    const redirect: RedirectRecord = { id: "r-1", tenantId: "t-1", oldSlug: "old-slug", newSlug: "new-slug", retiredAt: "2026-07-24T00:00:00.000Z" };
    const structureStore: Pick<StructureStore, "getRedirect"> = { getRedirect: async () => redirect };

    const result = await lookupPage({ getPage, structureStore }, "old-slug", QUERY_CONTEXT);

    expect(result).toEqual({ kind: "redirect", newSlug: "new-slug" });
  });

  it("reports not_found when there is neither a page nor a redirect", async () => {
    const getPage: GetPagePort = {
      execute: async () => {
        throw new PageNotFoundError("nope");
      },
    };
    const structureStore: Pick<StructureStore, "getRedirect"> = { getRedirect: async () => null };

    const result = await lookupPage({ getPage, structureStore }, "nope", QUERY_CONTEXT);

    expect(result).toEqual({ kind: "not_found" });
  });

  it("rethrows any error other than PageNotFoundError — never silently reinterpreted as not-found", async () => {
    const getPage: GetPagePort = {
      execute: async () => {
        throw new Error("search/app is down");
      },
    };
    const structureStore: Pick<StructureStore, "getRedirect"> = { getRedirect: async () => null };

    await expect(lookupPage({ getPage, structureStore }, "widgets", QUERY_CONTEXT)).rejects.toThrow("search/app is down");
  });
});

describe("lookupStructureTree", () => {
  it("passes the QueryContext straight through to GetStructureTree", async () => {
    const tree: StructureTree = { nodes: [{ slug: "widgets", title: "Widgets", kind: "cluster", children: [] }] };
    const getStructureTree: GetStructureTreePort = { execute: async () => tree };

    const result = await lookupStructureTree({ getStructureTree }, QUERY_CONTEXT);

    expect(result).toBe(tree);
  });
});

describe("runSearch", () => {
  it("maps the request body onto Search.execute's opts argument", async () => {
    let capturedArgs: unknown;
    const search: SearchPort = {
      execute: async (query, queryContext, opts) => {
        capturedArgs = { query, queryContext, opts };
        return { results: [] };
      },
    };

    await runSearch({ search }, { query: "widgets", limit: 5, cursor: "c1", includeRelated: true }, QUERY_CONTEXT);

    expect(capturedArgs).toEqual({
      query: "widgets",
      queryContext: QUERY_CONTEXT,
      opts: { limit: 5, cursor: "c1", includeRelated: true },
    });
  });
});

describe("parseSearchRequestBody", () => {
  it("accepts a minimal valid body", () => {
    expect(parseSearchRequestBody({ query: "widgets" })).toEqual({
      query: "widgets",
      limit: undefined,
      cursor: undefined,
      includeRelated: undefined,
    });
  });

  it("accepts every optional field when present with the right type", () => {
    expect(parseSearchRequestBody({ query: "widgets", limit: 5, cursor: "c1", includeRelated: true })).toEqual({
      query: "widgets",
      limit: 5,
      cursor: "c1",
      includeRelated: true,
    });
  });

  it("throws InvalidSearchRequestError when query is missing or not a string", () => {
    expect(() => parseSearchRequestBody({})).toThrow(InvalidSearchRequestError);
    expect(() => parseSearchRequestBody({ query: 5 })).toThrow(InvalidSearchRequestError);
    expect(() => parseSearchRequestBody(null)).toThrow(InvalidSearchRequestError);
    expect(() => parseSearchRequestBody("widgets")).toThrow(InvalidSearchRequestError);
  });

  it("throws InvalidSearchRequestError when limit is 0 or negative", () => {
    expect(() => parseSearchRequestBody({ query: "widgets", limit: 0 })).toThrow(InvalidSearchRequestError);
    expect(() => parseSearchRequestBody({ query: "widgets", limit: -1 })).toThrow(InvalidSearchRequestError);
  });

  it("throws InvalidSearchRequestError when limit exceeds MAX_SEARCH_LIMIT", () => {
    expect(() => parseSearchRequestBody({ query: "widgets", limit: MAX_SEARCH_LIMIT + 1 })).toThrow(InvalidSearchRequestError);
  });

  it("throws InvalidSearchRequestError when limit is not an integer", () => {
    expect(() => parseSearchRequestBody({ query: "widgets", limit: 1.5 })).toThrow(InvalidSearchRequestError);
  });

  it("accepts a limit exactly at MAX_SEARCH_LIMIT (boundary, not off-by-one)", () => {
    expect(() => parseSearchRequestBody({ query: "widgets", limit: MAX_SEARCH_LIMIT })).not.toThrow();
  });

  it("throws InvalidSearchRequestError when the query exceeds MAX_SEARCH_QUERY_LENGTH", () => {
    const tooLong = "a".repeat(MAX_SEARCH_QUERY_LENGTH + 1);
    expect(() => parseSearchRequestBody({ query: tooLong })).toThrow(InvalidSearchRequestError);
  });

  it("accepts a query exactly at MAX_SEARCH_QUERY_LENGTH (boundary, not off-by-one)", () => {
    const atLimit = "a".repeat(MAX_SEARCH_QUERY_LENGTH);
    expect(() => parseSearchRequestBody({ query: atLimit })).not.toThrow();
  });
});

describe("runAnswer", () => {
  it("maps the request body onto Answer.execute's opts argument", async () => {
    let capturedArgs: unknown;
    const answer: AnswerPort = {
      execute: async (query, queryContext, opts) => {
        capturedArgs = { query, queryContext, opts };
        return { status: "no_results" };
      },
    };

    await runAnswer({ answer }, { query: "widgets", limit: 5 }, QUERY_CONTEXT);

    expect(capturedArgs).toEqual({
      query: "widgets",
      queryContext: QUERY_CONTEXT,
      opts: { limit: 5 },
    });
  });

  it("returns the AnswerResult from Answer.execute verbatim", async () => {
    const answerResult: AnswerResult = { status: "answered", answer: "The answer.", citations: [] };
    const answer: AnswerPort = { execute: async () => answerResult };

    const result = await runAnswer({ answer }, { query: "widgets" }, QUERY_CONTEXT);

    expect(result).toEqual(answerResult);
  });
});

describe("parseAnswerRequestBody", () => {
  it("accepts a minimal valid body", () => {
    expect(parseAnswerRequestBody({ query: "widgets" })).toEqual({ query: "widgets", limit: undefined });
  });

  it("accepts a valid body with a numeric limit within bounds", () => {
    expect(parseAnswerRequestBody({ query: "widgets", limit: 5 })).toEqual({ query: "widgets", limit: 5 });
  });

  it("throws InvalidAnswerRequestError when query is missing or not a string", () => {
    expect(() => parseAnswerRequestBody({})).toThrow(InvalidAnswerRequestError);
    expect(() => parseAnswerRequestBody({ query: 5 })).toThrow(InvalidAnswerRequestError);
    expect(() => parseAnswerRequestBody(null)).toThrow(InvalidAnswerRequestError);
    expect(() => parseAnswerRequestBody("widgets")).toThrow(InvalidAnswerRequestError);
  });

  it("throws InvalidAnswerRequestError when the query exceeds MAX_ANSWER_QUERY_LENGTH", () => {
    const tooLong = "a".repeat(MAX_ANSWER_QUERY_LENGTH + 1);
    expect(() => parseAnswerRequestBody({ query: tooLong })).toThrow(InvalidAnswerRequestError);
  });

  it("accepts a query exactly at MAX_ANSWER_QUERY_LENGTH (boundary, not off-by-one)", () => {
    const atLimit = "a".repeat(MAX_ANSWER_QUERY_LENGTH);
    expect(() => parseAnswerRequestBody({ query: atLimit })).not.toThrow();
  });

  it("throws InvalidAnswerRequestError when limit exceeds MAX_ANSWER_LIMIT", () => {
    expect(() => parseAnswerRequestBody({ query: "widgets", limit: MAX_ANSWER_LIMIT + 1 })).toThrow(InvalidAnswerRequestError);
  });

  it("throws InvalidAnswerRequestError when limit is below 1", () => {
    expect(() => parseAnswerRequestBody({ query: "widgets", limit: 0 })).toThrow(InvalidAnswerRequestError);
  });

  it("throws InvalidAnswerRequestError when limit is not an integer", () => {
    expect(() => parseAnswerRequestBody({ query: "widgets", limit: 5.5 })).toThrow(InvalidAnswerRequestError);
  });

  it("accepts a limit exactly at MAX_ANSWER_LIMIT (boundary, not off-by-one)", () => {
    expect(() => parseAnswerRequestBody({ query: "widgets", limit: MAX_ANSWER_LIMIT })).not.toThrow();
  });

  it("ignores a non-numeric limit field rather than rejecting the whole request", () => {
    expect(parseAnswerRequestBody({ query: "widgets", limit: "five" })).toEqual({ query: "widgets", limit: undefined });
  });
});

describe("parseSearchRequestBody worst-case multi-query cursor (plan-workstream-6.md D6)", () => {
  // wiki-http-server.ts's readJsonBody imposes no body-size cap of its own (it
  // buffers the stream), so the bound asserted here is the 8 KiB default
  // header limit the plan names for any surface that would carry it in a header.
  it("round-trips a real minted worst-case cursor through the JSON body, well under 8 KiB", () => {
    const cursor = encodeCursor(
      Array.from({ length: CURSOR_VECTOR_DIMENSIONS }, (_, i) => Math.sin(i) * 0.5),
      "hash",
      { score: 0.5, ref: { type: "chunk", id: "c1" } },
      { route: "lookup", rewrites: ["x".repeat(300), "y".repeat(300), "z".repeat(300)] },
    );
    const bodyText = JSON.stringify({ query: "q", cursor });
    expect(Buffer.byteLength(bodyText)).toBeLessThan(8 * 1024);
    expect(parseSearchRequestBody(JSON.parse(bodyText)).cursor).toBe(cursor);
  });
});
