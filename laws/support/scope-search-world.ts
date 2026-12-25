// Shared world for the scope-annotation laws (plan-rag-gaps-2026-12.md Phase 1: LS1, LO1, LX2). Real Search +
// RankingPolicy + QueryPlanner; the only fakes are ports: Embedder, QueryRewriter, IndexQuery (and, in LO1, the hit-source
// lookup). Test data only.
import { qualifiesForStrictScope } from "../../packages/indexing/src/domain/index-query-filters.ts";
import type { QueryContext } from "../../packages/search/src/domain/query-context.ts";
import { QueryPlanner } from "../../packages/search/src/domain/query-planner.ts";
import { RankingPolicy } from "../../packages/search/src/domain/ranking-policy.ts";
import { Search, type SearchDeps } from "../../packages/search/src/app/search.ts";

export const CTX: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
};
export const QUERY = "how does the build work";
export const FLOOR = 6;

export interface Doc {
  id: string;
  base: number;
  /** `null` = a hit with no fact-context row (summary/community style). */
  scopes: string[] | null;
  /** Phase 5: overrides the default content (e.g. an injection payload). */
  content?: string;
}

export const HIT_TAGS = ["project:a", "project:b", "group:g", "group:h", "global", "note:r", "note:s", "note:_", "env:prod"];
export const CALLER_TAGS = ["project:a", "project:b", "group:g", "global", "note:r", "note:_"];

export function factContext(scopes: string[]) {
  return {
    scopes,
    assertedAt: "2026-07-24T00:00:00Z",
    effectiveFrom: "2026-07-24T00:00:00Z", // a pinned window disables staleness decay, isolating scope
    effectiveUntil: null,
    recurrence: null,
    epistemicStatus: "stated" as const,
    trustTier: 1 as const,
    sensitivity: "internal" as const,
    environment: null,
    region: null,
    components: [],
  };
}

/** Faithful to the port: top-`limit` by (base desc, id asc). `wrap` lets a law decorate each fact context. */
export function makeSearch(
  corpus: () => Doc[],
  extra: Partial<SearchDeps> = {},
  wrap: (ctx: ReturnType<typeof factContext>) => ReturnType<typeof factContext> = (c) => c,
  onRelated: () => void = () => {},
  /** Called once per candidate request with the request and the candidate ids the fake returned (LS4 compares them). */
  onRequest: (req: object, ids: string[]) => void = () => {},
): Search {
  return new Search({
    embedder: { embed: async () => new Array(384).fill(0.1), dimensions: 384, model: "fake" },
    queryRewriter: { hypotheticalAnswer: async () => ({ answer: "unused" }) },
    indexQuery: {
      // Honours strict scope mode like the port requires (filter BEFORE the limit), so a law that sets it gets real semantics.
      searchCandidates: async (req: { limit: number; scopeMode?: "strict"; scopes?: string[] }) => {
        const picked = [...corpus()]
          .filter((d) => req.scopeMode !== "strict" || qualifiesForStrictScope(d.scopes, req.scopes ?? []))
          .sort((a, b) => b.base - a.base || (a.id < b.id ? -1 : 1))
          .slice(0, req.limit);
        onRequest(req, picked.map((d) => d.id));
        return picked.map((d) => ({
            ref: { type: "chunk" as const, id: d.id },
            content: d.content ?? `content ${d.id}`,
            baseScore: d.base,
            summary: null,
            matchedExcerpt: null,
            factContext: d.scopes === null ? null : wrap(factContext(d.scopes)),
            conflictFlag: null,
          }));
      },
      relatedEntitiesFor: async () => {
        onRelated();
        return {};
      },
    } as never,
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { model: "fake-reranker", scorePairs: async (_q: string, texts: string[]) => texts.map(() => 40) },
    overfetchFloor: FLOOR,
    overfetchFactor: 1,
    ...extra,
  });
}

/** Drops exactly the annotation (and nothing else): the annotator-less reference for equality checks. */
export function stripScopeAnnotation(result: { results: object[]; inScopeCount?: number }): unknown {
  const { inScopeCount: _count, ...rest } = result;
  return { ...rest, results: result.results.map((r) => { const { scopeMatch: _m, ...item } = r as { scopeMatch?: unknown }; return item; }) };
}

/** Drops exactly the Phase 5 injection flag, the detector-less reference for equality checks. */
export function stripInjectionFlag(result: { results: object[] }): unknown {
  return { ...result, results: result.results.map((r) => { const { injectionSuspected: _i, ...item } = r as { injectionSuspected?: unknown }; return item; }) };
}

/** Bitmask draw: lexlegis has no subset generator, so a law draws `Gen.int(0, 2 ** n - 1)` and decodes it here. */
export const maskMax = (tags: readonly string[]): number => 2 ** tags.length - 1;
export const fromMask = (tags: readonly string[], mask: number): string[] => tags.filter((_, i) => (mask >> i) & 1);
