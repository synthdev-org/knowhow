// Unit tests for GetRef (docs/plans/plan-phase-4.md testing requirements:
// "GetRef's null->NotFound"; every IndexQuery.* degradation row that applies
// to GetRef). IndexQuery is faked at the port boundary (rule-testing rule 4).

import type { ChunkDetail, DocumentDetail, GetDetailRequest, IndexQuery } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import { IndexQueryUnavailable, NOT_FOUND } from "../domain/degradation.js";
import type { QueryContext } from "../domain/query-context.js";
import { InvalidRefError } from "./errors.js";
import { GetRef } from "./get-ref.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  scopes: ["project:go"],
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  environment: "production",
  region: "eu",
  includeSuperseded: false,
  includeExpired: false,
};

function fakeIndexQuery(overrides: Partial<IndexQuery> = {}): IndexQuery {
  return {
    searchCandidates: vi.fn(),
    getDetail: vi.fn(async () => null),
    getAggregateDetail: vi.fn(async () => null),
    resolveEntity: vi.fn(async () => []),
    neighbors: vi.fn(async () => []),
    relatedEntitiesFor: vi.fn(async () => ({})),
    listDocuments: vi.fn(),
    listEntities: vi.fn(),
    listSummaries: vi.fn(),
    listCommunities: vi.fn(),
    listLinks: vi.fn(),
    ...overrides,
  } as unknown as IndexQuery;
}

describe("GetRef", () => {
  it("parses a chunk: ref and forwards every hard-filter field from QueryContext verbatim", async () => {
    const chunkDetail: ChunkDetail = {
      ref: { type: "chunk", id: "c1" },
      documentRef: { type: "document", id: "d1" },
      content: "hello",
      factContext: null,
      summary: null,
      conflictFlag: null,
    };
    const indexQuery = fakeIndexQuery({ getDetail: vi.fn(async () => chunkDetail) });
    const useCase = new GetRef({ indexQuery });

    const result = await useCase.execute("chunk:c1", QUERY_CONTEXT);

    expect(result).toBe(chunkDetail);
    const expectedRequest: GetDetailRequest = {
      viewer: null, viewerGroups: [],
      tenantId: QUERY_CONTEXT.tenantId,
      ref: { type: "chunk", id: "c1" },
      accessLevel: QUERY_CONTEXT.accessLevel,
      asOf: QUERY_CONTEXT.asOf,
      includeSuperseded: QUERY_CONTEXT.includeSuperseded,
      includeExpired: QUERY_CONTEXT.includeExpired ?? false,
    };
    expect(indexQuery.getDetail).toHaveBeenCalledWith(expectedRequest);
  });

  it("maps a null getDetail result to the typed NotFound value", async () => {
    const indexQuery = fakeIndexQuery({ getDetail: vi.fn(async () => null) });
    const useCase = new GetRef({ indexQuery });

    const result = await useCase.execute("doc:d1", QUERY_CONTEXT);

    expect(result).toBe(NOT_FOUND);
  });

  // doc: refs are sensitivity-gated in the adapter; denied must be
  // indistinguishable from nonexistent, and the caller's level must be forwarded.
  it("forwards accessLevel on a doc: ref and returns the identical NotFound for denied and nonexistent", async () => {
    const getDetail = vi.fn(async () => null);
    const useCase = new GetRef({ indexQuery: fakeIndexQuery({ getDetail }) });

    const denied = await useCase.execute("doc:d-secret", { ...QUERY_CONTEXT, accessLevel: "public" });
    const missing = await useCase.execute("doc:d-missing", { ...QUERY_CONTEXT, accessLevel: "public" });

    expect(denied).toStrictEqual(missing);
    expect(denied).toBe(NOT_FOUND);
    expect(getDetail).toHaveBeenCalledWith(
      expect.objectContaining({ ref: { type: "document", id: "d-secret" }, accessLevel: "public" }),
    );
  });

  it("returns the document detail when the port allows it", async () => {
    const detail = { ref: { type: "document", id: "d1" } } as unknown as DocumentDetail;
    const useCase = new GetRef({ indexQuery: fakeIndexQuery({ getDetail: vi.fn(async () => detail) }) });
    expect(await useCase.execute("doc:d1", QUERY_CONTEXT)).toBe(detail);
  });

  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A8.2) — GetRef never infers (no query text to infer from),
  // so it resolves the caller-omitted includeExpired tri-state to `false`
  // itself, rather than forwarding `undefined` into a port that requires a
  // definite boolean.
  it("resolves an omitted (undefined) includeExpired to false before calling IndexQuery.getDetail", async () => {
    const omittedContext: QueryContext = { ...QUERY_CONTEXT, includeExpired: undefined };
    const indexQuery = fakeIndexQuery({ getDetail: vi.fn(async () => null) });
    const useCase = new GetRef({ indexQuery });

    await useCase.execute("chunk:c1", omittedContext);

    const call = vi.mocked(indexQuery.getDetail).mock.calls[0]?.[0];
    expect(call?.includeExpired).toBe(false);
  });

  it("throws InvalidRefError before ever calling IndexQuery for a malformed/unrecognized ref", async () => {
    const indexQuery = fakeIndexQuery();
    const useCase = new GetRef({ indexQuery });

    await expect(useCase.execute("entity:e1", QUERY_CONTEXT)).rejects.toThrow(InvalidRefError);
    expect(indexQuery.getDetail).not.toHaveBeenCalled();
  });

  it("degradation: throws IndexQueryUnavailable when getDetail fails after one retry", async () => {
    const getDetail = vi.fn(async () => {
      throw new Error("db down");
    });
    const indexQuery = fakeIndexQuery({ getDetail });
    const useCase = new GetRef({ indexQuery });

    await expect(useCase.execute("chunk:c1", QUERY_CONTEXT)).rejects.toThrow(IndexQueryUnavailable);
    expect(getDetail).toHaveBeenCalledTimes(2);
  });

  it("degradation: recovers via the one immediate retry and returns the retried result", async () => {
    let call = 0;
    const detail: ChunkDetail = {
      ref: { type: "chunk", id: "c1" },
      documentRef: { type: "document", id: "d1" },
      content: "recovered",
      factContext: null,
      summary: null,
      conflictFlag: null,
    };
    const getDetail = vi.fn(async () => {
      call++;
      if (call === 1) throw new Error("transient");
      return detail;
    });
    const indexQuery = fakeIndexQuery({ getDetail });
    const useCase = new GetRef({ indexQuery });

    const result = await useCase.execute("chunk:c1", QUERY_CONTEXT);

    expect(result).toBe(detail);
    expect(getDetail).toHaveBeenCalledTimes(2);
  });

  describe("aggregate (summary:) refs", () => {
    const UUID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

    it("routes summary:<uuid> to getAggregateDetail with the caller's access level, never to getDetail", async () => {
      const detail = {
        ref: { type: "summary" as const, id: UUID },
        level: 1,
        content: "agg",
        memberRefs: [],
      };
      const indexQuery = fakeIndexQuery({ getAggregateDetail: vi.fn(async () => detail) });

      const result = await new GetRef({ indexQuery }).execute(`summary:${UUID}`, QUERY_CONTEXT);

      expect(result).toBe(detail);
      expect(indexQuery.getAggregateDetail).toHaveBeenCalledWith({
        tenantId: QUERY_CONTEXT.tenantId,
        viewer: null, viewerGroups: [],
        ref: { type: "summary", id: UUID },
        accessLevel: QUERY_CONTEXT.accessLevel,
      });
      expect(indexQuery.getDetail).not.toHaveBeenCalled();
    });

    it("maps null (absent or filtered, indistinguishable) to the same NOT_FOUND value a chunk miss yields", async () => {
      const indexQuery = fakeIndexQuery();
      const useCase = new GetRef({ indexQuery });

      const aggregateMiss = await useCase.execute(`summary:${UUID}`, QUERY_CONTEXT);
      const chunkMiss = await useCase.execute(`chunk:${UUID}`, QUERY_CONTEXT);

      expect(aggregateMiss).toBe(NOT_FOUND);
      expect(aggregateMiss).toEqual(chunkMiss);
    });

    it("throws InvalidRefError for a non-UUID id before the adapter is reached", async () => {
      const indexQuery = fakeIndexQuery();
      await expect(new GetRef({ indexQuery }).execute("summary:nope", QUERY_CONTEXT)).rejects.toBeInstanceOf(
        InvalidRefError,
      );
      expect(indexQuery.getAggregateDetail).not.toHaveBeenCalled();
    });

    it("throws IndexQueryUnavailable after one retry when getAggregateDetail keeps failing", async () => {
      const getAggregateDetail = vi.fn(async () => {
        throw new Error("db down");
      });
      const indexQuery = fakeIndexQuery({ getAggregateDetail });
      await expect(new GetRef({ indexQuery }).execute(`summary:${UUID}`, QUERY_CONTEXT)).rejects.toBeInstanceOf(
        IndexQueryUnavailable,
      );
      expect(getAggregateDetail).toHaveBeenCalledTimes(2);
    });
  });
});
