// Unit tests for GetRef (docs/plans/plan-phase-4.md testing requirements:
// "GetRef's null->NotFound"; every IndexQuery.* degradation row that applies
// to GetRef). IndexQuery is faked at the port boundary (rule-testing rule 4).

import type { ChunkDetail, GetDetailRequest, IndexQuery } from "@knowhow/indexing";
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
});
