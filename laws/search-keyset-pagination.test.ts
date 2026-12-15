// lexlegis law (stateful property test) for Search keyset pagination
// (docs/specs/spec-search.md "Pagination"; packages/search/src/app/search.ts startIndex/isAfterMarker/
// buildNextCursor/assertRerankScaleConsistent, domain/cursor.ts). Real Search + RankingPolicy +
// QueryPlanner; fakes only at ports (Embedder, QueryRewriter, IndexQuery, Reranker).
//
// Oracle: candidates carry no fact context, so the final score IS baseScore (RankingPolicy neutral
// multipliers). The reranker fake returns raw score 40 => sigmoid multiplier exactly 1.0, so a
// reranked page has the plain order but still exercises the cursor's rerankApplied scale guard.
// Model: sort corpus by (baseScore desc, ref asc); a page with limit L sees pool P = max(3, L)
// (overfetchFloor 3, factor 1); page = sorted[pos .. min(P, N)) first L items; nextCursor iff
// more than L remain in the pool. Static corpus within one session (restartFromPage1 rebuilds it).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { InvalidCursorError } from "../packages/search/src/domain/cursor.ts";
import { QueryPlanner } from "../packages/search/src/domain/query-planner.ts";
import type { QueryContext } from "../packages/search/src/domain/query-context.ts";
import { RankingPolicy, compareScoredResults } from "../packages/search/src/domain/ranking-policy.ts";
import { Search } from "../packages/search/src/app/search.ts";

const CTX: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  scopes: ["project:go"],
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
};
const QUERY = "IndexQuery.searchCandidates()";
const LEVELS = [0.9, 0.8, 0.7, 0.6];
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_=!";
const FLOOR = 3;
const TOP_N = 3;

interface Item {
  id: string;
  base: number;
}

function buildCorpus(n: number, seed: number): Item[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `c${String(i).padStart(2, "0")}`,
    base: LEVELS[Math.floor(seed / 4 ** i) % 4]!, // base-4 digit i of seed: plenty of score ties
  }));
}

// Independent oracle order: (score desc, ref asc). Ids are fixed-width lowercase, so plain string
// comparison agrees with the production localeCompare.
function oracleOrder(corpus: Item[]): Item[] {
  return [...corpus].sort((a, b) => b.base - a.base || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

class SearchKeysetPaginationLaw extends Law {
  corpus: Item[] = [];
  order: Item[] = [];
  mode: "ok" | "throw" = "ok";
  cursor: string | undefined;
  cursorApplied = false;
  pos = 0;
  finished = false;
  seen = new Set<string>();
  last: { score: number; ref: { type: string; id: string } } | undefined;
  violations: string[] = [];
  lastRequestLimit = -1;
  search!: Search;

  given() {
    this.setCorpus(7, 0b11_10_01_00_11_10_01);
    this.mode = "ok";
    this.violations = [];
    this.search = new Search({
      embedder: { embed: async () => new Array(384).fill(0.1), dimensions: 384, model: "fake" },
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "unused" }) },
      indexQuery: {
        // Faithful to the port contract: top-`limit` by relevance (here baseScore desc, ref asc).
        searchCandidates: async (req: { limit: number }) => {
          this.lastRequestLimit = req.limit;
          return oracleOrder(this.corpus)
            .slice(0, req.limit)
            .map((it) => ({
              ref: { type: "chunk" as const, id: it.id },
              content: `content ${it.id}`,
              baseScore: it.base,
              summary: null,
              matchedExcerpt: null,
              factContext: null,
              conflictFlag: null,
            }));
        },
        relatedEntitiesFor: async () => ({}),
      } as never,
      queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
      rankingPolicy: new RankingPolicy(),
      reranker: {
        model: "fake-reranker",
        scorePairs: async (_q: string, texts: string[]) => {
          if (this.mode === "throw") throw new Error("reranker down");
          return texts.map(() => 40);
        },
      },
      rerankEnabled: true,
      rerankTopN: TOP_N,
      overfetchFloor: FLOOR,
      overfetchFactor: 1,
    });
  }

  setCorpus(n: number, seed: number) {
    this.corpus = buildCorpus(n, seed);
    this.order = oracleOrder(this.corpus);
    this.cursor = undefined;
    this.cursorApplied = false;
    this.pos = 0;
    this.finished = false;
    this.seen = new Set();
    this.last = undefined;
  }

  actions() {
    return [
      action("nextPage", { limit: Gen.int(1, 6) }, async ({ limit }) => {
        const isFirst = this.cursor === undefined;
        const pool = Math.min(Math.max(FLOOR, limit), this.corpus.length);
        // Scale guard: a cursor minted with reranking applied cannot continue on a page whose
        // rerank fell back (reranker down); a plain-scale cursor force-skips and is always fine.
        const expectReject = !isFirst && this.cursorApplied && this.mode === "throw";
        let res;
        try {
          res = await this.search.execute(QUERY, CTX, { limit, ...(isFirst ? {} : { cursor: this.cursor }) });
        } catch (e) {
          if (expectReject && e instanceof InvalidCursorError && e.rejection === "rerank_scale") return; // accepted rejection, state unchanged
          this.violations.push(`page threw ${String(e)} (expectReject=${expectReject})`);
          return;
        }
        if (expectReject) {
          this.violations.push("cursor minted with rerank applied continued although the reranker fell back");
          return;
        }
        if (this.lastRequestLimit !== Math.max(FLOOR, limit)) this.violations.push(`overfetch limit ${this.lastRequestLimit}, want ${Math.max(FLOOR, limit)}`);
        const want = this.order.slice(this.pos, pool).slice(0, limit);
        const got = res.results.map((r) => r.ref.id);
        if (got.join() !== want.map((w) => w.id).join()) this.violations.push(`limit ${limit} pos ${this.pos}: got [${got}] want [${want.map((w) => w.id)}]`);
        for (const r of res.results) {
          if (this.seen.has(r.ref.id)) this.violations.push(`duplicate ${r.ref.id}`);
          this.seen.add(r.ref.id);
          if (this.last && compareScoredResults(this.last, r) >= 0) this.violations.push(`${r.ref.id} not strictly after previous page's last`);
          this.last = { score: r.score, ref: r.ref };
        }
        const hasMore = Math.min(pool, this.corpus.length) - this.pos > limit;
        if ((res.nextCursor !== undefined) !== hasMore) this.violations.push(`nextCursor defined=${res.nextCursor !== undefined}, want ${hasMore}`);
        this.pos += got.length;
        // The page applied rerank iff it was a fresh page with the reranker up, or a continuation of an applied cursor.
        this.cursorApplied = isFirst ? this.mode === "ok" : this.cursorApplied;
        this.cursor = res.nextCursor;
        if (res.nextCursor === undefined) this.finished = true;
      }).when(() => !this.finished),

      action("restartFromPage1", { n: Gen.int(1, 10), seed: Gen.int(0, 4 ** 10 - 1) }, ({ n, seed }) => {
        this.setCorpus(n, seed);
      }),

      action("flipReranker", { mode: Gen.choice(["ok", "throw"] as const) }, ({ mode }) => {
        this.mode = mode;
      }),

      action(
        "changeContext",
        { what: Gen.choice(["query", "asOf", "accessLevel", "includeSuperseded", "tenantId"] as const) },
        async ({ what }) => {
          const ctx: QueryContext = { ...CTX };
          let query = QUERY;
          if (what === "query") query = `${QUERY} changed`;
          if (what === "asOf") ctx.asOf = "2026-07-25T00:00:00Z";
          if (what === "accessLevel") ctx.accessLevel = "public";
          if (what === "includeSuperseded") ctx.includeSuperseded = true;
          if (what === "tenantId") ctx.tenantId = "22222222-2222-2222-2222-222222222222";
          try {
            await this.search.execute(query, ctx, { limit: 2, cursor: this.cursor });
            this.violations.push(`cursor replayed with changed ${what} was accepted`);
          } catch (e) {
            if (!(e instanceof InvalidCursorError)) this.violations.push(`changed ${what}: threw ${String(e)}, want InvalidCursorError`);
          }
        },
      ).when(() => this.cursor !== undefined),

      action("tamperCursor", { at: Gen.int(0, 1_000_000), to: Gen.int(0, B64.length - 1) }, async ({ at, to }) => {
        const orig = this.cursor!;
        const i = at % orig.length;
        const mutated = orig.slice(0, i) + B64[to]! + orig.slice(i + 1);
        if (mutated === orig) return;
        // base64 can ignore a change in discarded trailing bits / padding; only those mutations may be accepted.
        const equivalent = Buffer.from(mutated, "base64").equals(Buffer.from(orig, "base64"));
        try {
          await this.search.execute(QUERY, CTX, { limit: 2, cursor: mutated });
          if (!equivalent) this.violations.push(`mutation at ${i} -> ${B64[to]} accepted`);
        } catch (e) {
          if (!(e instanceof InvalidCursorError)) this.violations.push(`mutation at ${i}: threw ${String(e)}, want InvalidCursorError`);
          else if (equivalent) this.violations.push(`byte-identical mutation at ${i} rejected`);
        }
      }).when(() => this.cursor !== undefined),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
    c.verify(this.seen.size === this.pos, `seen ${this.seen.size} != delivered ${this.pos}`);
    c.verify(!this.finished || this.cursor === undefined, "finished session still holds a cursor");
  }
}

lawTest(() => new SearchKeysetPaginationLaw());
