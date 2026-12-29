// spec-shared-memory.md finding 1: every read-port method is classified, and the viewer is never optional.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, expectTypeOf, it } from "vitest";

import type {
  GetAggregateDetailRequest,
  GetDetailRequest,
  ListReq,
  NeighborsRequest,
  RelatedEntitiesForRequest,
  ResolveEntityRequest,
  SearchCandidatesRequest,
} from "./dtos.js";
import type { DocumentCatalogListRequest, HitSourceLookup } from "./ports.js";
import { BELIEF_DOCUMENT_LOOKUP_SURFACE, DOCUMENT_CATALOG_SURFACE, HIT_SOURCE_LOOKUP_SURFACE, INDEX_QUERY_SURFACE, NOTE_CORPUS_READER_SURFACE } from "./read-surfaces.js";

const PORTS_SOURCE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ports.ts"), "utf8");

/** Method names declared directly inside `export interface <name> { ... }` (two-space indent, `name(`). */
function methodsOf(name: string): string[] {
  const start = PORTS_SOURCE.indexOf(`export interface ${name} {`);
  expect(start, `${name} not found in ports.ts`).toBeGreaterThan(-1);
  const end = PORTS_SOURCE.indexOf("\n}\n", start);
  return [...PORTS_SOURCE.slice(start, end).matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1]!);
}

describe("read-surface registries are live against ports.ts", () => {
  it.each([
    ["IndexQuery", INDEX_QUERY_SURFACE],
    ["DocumentCatalog", DOCUMENT_CATALOG_SURFACE],
    ["HitSourceLookup", HIT_SOURCE_LOOKUP_SURFACE],
    ["NoteCorpusReader", NOTE_CORPUS_READER_SURFACE],
    ["BeliefDocumentLookup", BELIEF_DOCUMENT_LOOKUP_SURFACE],
  ])("%s: registry keys equal the port's method names", (name, registry) => {
    expect(Object.keys(registry).sort()).toEqual(methodsOf(name).sort());
  });

  it("the corpus readers are writer-side only", () => {
    expect(Object.values(NOTE_CORPUS_READER_SURFACE)).toEqual(["W"]);
    expect(Object.values(BELIEF_DOCUMENT_LOOKUP_SURFACE)).toEqual(["W"]);
  });

  it("only countAll, countByVisibility, listExpired and listGroupNotes are writer-side", () => {
    expect(Object.entries(DOCUMENT_CATALOG_SURFACE).filter(([, c]) => c === "W")).toEqual([
      ["countAll", "W"],
      ["countByVisibility", "W"],
      ["listExpired", "W"],
      ["listGroupNotes", "W"],
    ]);
    expect(Object.values(INDEX_QUERY_SURFACE)).not.toContain("W");
  });
});

describe("viewer is a required, nullable field on every read request", () => {
  it("is `string | null`, never optional", () => {
    expectTypeOf<SearchCandidatesRequest["viewer"]>().toEqualTypeOf<string | null>();
    expectTypeOf<GetDetailRequest["viewer"]>().toEqualTypeOf<string | null>();
    expectTypeOf<GetAggregateDetailRequest["viewer"]>().toEqualTypeOf<string | null>();
    expectTypeOf<ResolveEntityRequest["viewer"]>().toEqualTypeOf<string | null>();
    expectTypeOf<NeighborsRequest["viewer"]>().toEqualTypeOf<string | null>();
    expectTypeOf<RelatedEntitiesForRequest["viewer"]>().toEqualTypeOf<string | null>();
    expectTypeOf<ListReq["viewer"]>().toEqualTypeOf<string | null>();
    expectTypeOf<DocumentCatalogListRequest["viewer"]>().toEqualTypeOf<string | null>();
    expectTypeOf<Parameters<HitSourceLookup["lookup"]>[0]["viewer"]>().toEqualTypeOf<string | null>();
  });

  it("a request without a viewer does not compile", () => {
    // @ts-expect-error viewer is required on ListReq
    const missingList: ListReq = { tenantId: "t", accessLevel: "public", asOf: "2026-01-01T00:00:00Z", limit: 1 };
    // @ts-expect-error viewer is required on GetDetailRequest
    const missingDetail: GetDetailRequest = { tenantId: "t", ref: { type: "chunk", id: "x" }, accessLevel: "public", asOf: "2026-01-01T00:00:00Z", includeSuperseded: false, includeExpired: false };
    expect([missingList, missingDetail]).toHaveLength(2);
  });
});
