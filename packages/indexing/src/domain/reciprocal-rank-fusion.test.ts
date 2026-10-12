import { describe, expect, it } from "vitest";

import {
  fuseRankedLists,
  gatherHybridCandidates,
  guardLexicalQueryText,
  MAX_LEXICAL_QUERY_CHARS,
  RRF_K,
  type RankedRef,
} from "./reciprocal-rank-fusion.js";

const c = (id: string): RankedRef => ({ ref: { type: "chunk", id } });
const p = (id: string): RankedRef => ({ ref: { type: "proposition", id } });
const ids = (fused: { item: RankedRef }[]) => fused.map((f) => `${f.item.ref.type}:${f.item.ref.id}`);

describe("fuseRankedLists", () => {
  it("returns [] for no lists and for only empty lists", () => {
    expect(fuseRankedLists([])).toEqual([]);
    expect(fuseRankedLists([[], []])).toEqual([]);
  });

  it("a single list keeps its order, top ref scores exactly 1", () => {
    const fused = fuseRankedLists([[c("a"), c("b"), c("c")]]);
    expect(ids(fused)).toEqual(["chunk:a", "chunk:b", "chunk:c"]);
    expect(fused[0]!.score).toBe(1);
  });

  it("ranks refs present in both lists ahead of single-list refs", () => {
    const fused = fuseRankedLists([[c("a"), c("shared")], [c("shared"), c("z")]]);
    expect(ids(fused)[0]).toBe("chunk:shared");
  });

  it("keeps a ref that appears in only one list", () => {
    const fused = fuseRankedLists([[c("a")], [c("b")]]);
    expect(ids(fused).sort()).toEqual(["chunk:a", "chunk:b"]);
  });

  it("breaks score ties by (type, id) ascending, regardless of input order", () => {
    const one = fuseRankedLists([[c("b")], [c("a")]]);
    const two = fuseRankedLists([[c("a")], [c("b")]]);
    expect(ids(one)).toEqual(["chunk:a", "chunk:b"]);
    expect(ids(two)).toEqual(ids(one));
    // same id, different type: type decides
    expect(ids(fuseRankedLists([[p("x")], [c("x")]]))).toEqual(["chunk:x", "proposition:x"]);
  });

  it("treats the same id under different types as different refs", () => {
    expect(fuseRankedLists([[c("x"), p("x")]])).toHaveLength(2);
  });

  it("counts a duplicate inside one list once, at its best position", () => {
    const dup = fuseRankedLists([[c("a"), c("b"), c("a")]]);
    const clean = fuseRankedLists([[c("a"), c("b")]]);
    expect(dup).toEqual(clean);
  });

  it("returns the item from the first list carrying the ref (dense wins)", () => {
    const dense = { ref: { type: "chunk" as const, id: "a" }, from: "dense" };
    const lex = { ref: { type: "chunk" as const, id: "a" }, from: "lex" };
    expect(fuseRankedLists([[dense], [lex]])[0]!.item.from).toBe("dense");
  });

  it("every score is in (0, 1] and strictly decreasing with fused rank (no ties)", () => {
    const fused = fuseRankedLists([[c("a"), c("b"), c("c"), c("d")], [c("d"), c("x")]]);
    for (const f of fused) {
      expect(f.score).toBeGreaterThan(0);
      expect(f.score).toBeLessThanOrEqual(1);
    }
    for (let i = 1; i < fused.length; i++) {
      expect(fused[i]!.score).toBeLessThanOrEqual(fused[i - 1]!.score);
    }
  });

  it("a ref at rank 1 in every arm scores exactly 1", () => {
    expect(fuseRankedLists([[c("a")], [c("a")]])[0]!.score).toBeCloseTo(1, 12);
  });

  it("an empty arm does not rescale the other arm's scores", () => {
    const withEmpty = fuseRankedLists([[c("a"), c("b")], []]);
    const alone = fuseRankedLists([[c("a"), c("b")]]);
    expect(withEmpty).toEqual(alone);
  });

  it("handles k extremes: 0 (1/rank) and very large (near-flat) stay in (0, 1]", () => {
    const zero = fuseRankedLists([[c("a"), c("b")]], 0);
    expect(zero.map((f) => f.score)).toEqual([1, 0.5]);
    const huge = fuseRankedLists([[c("a"), c("b")]], 1e9);
    expect(huge[0]!.score).toBe(1);
    expect(huge[1]!.score).toBeLessThan(1);
    expect(huge[1]!.score).toBeGreaterThan(0);
  });

  it("rejects a negative or non-finite k", () => {
    expect(() => fuseRankedLists([[c("a")]], -1)).toThrow(RangeError);
    expect(() => fuseRankedLists([[c("a")]], Number.NaN)).toThrow(RangeError);
    expect(() => fuseRankedLists([[c("a")]], Infinity)).toThrow(RangeError);
  });

  it("defaults k to RRF_K = 60", () => {
    const [top, second] = fuseRankedLists([[c("a"), c("b")]]);
    expect(top!.score).toBe(1);
    expect(second!.score).toBeCloseTo((1 / (RRF_K + 2)) / (1 / (RRF_K + 1)), 12);
  });
});

describe("fuseRankedLists — monotonicity property (mirrors baseScoreFromCosineDistance's)", () => {
  // Deterministic LCG so a failure reproduces; no property-test dependency.
  function lcg(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1664525 + 1013904223) % 4294967296;
      return s / 4294967296;
    };
  }

  it("over generated list pairs: scores in (0,1], non-increasing in output order, order stable under list-internal duplicates", () => {
    const rand = lcg(42);
    for (let trial = 0; trial < 200; trial++) {
      const make = () =>
        Array.from({ length: Math.floor(rand() * 12) }, () => c(`r${Math.floor(rand() * 15)}`));
      const a = make();
      const b = make();
      const k = [0, 1, 60, 1000][trial % 4]!;
      const fused = fuseRankedLists([a, b], k);

      const unique = new Set([...a, ...b].map((r) => r.ref.id));
      expect(fused).toHaveLength(unique.size);
      for (let i = 0; i < fused.length; i++) {
        expect(fused[i]!.score).toBeGreaterThan(0);
        expect(fused[i]!.score).toBeLessThanOrEqual(1 + 1e-12);
        if (i > 0) {
          expect(fused[i]!.score).toBeLessThanOrEqual(fused[i - 1]!.score);
        }
      }
      // determinism: reversing arm order must not change the ranking
      expect(ids(fuseRankedLists([b, a], k))).toEqual(ids(fused));
    }
  });
});

describe("guardLexicalQueryText", () => {
  it("trims and returns usable text", () => {
    expect(guardLexicalQueryText("  foo_bar  ")).toBe("foo_bar");
  });

  it("rejects empty and whitespace-only text", () => {
    expect(guardLexicalQueryText("")).toBeNull();
    expect(guardLexicalQueryText(" \n\t ")).toBeNull();
  });

  it("accepts exactly the max length and rejects one over (measured after trim)", () => {
    expect(guardLexicalQueryText("a".repeat(MAX_LEXICAL_QUERY_CHARS))).toHaveLength(MAX_LEXICAL_QUERY_CHARS);
    expect(guardLexicalQueryText("a".repeat(MAX_LEXICAL_QUERY_CHARS + 1))).toBeNull();
    expect(guardLexicalQueryText(` ${"a".repeat(MAX_LEXICAL_QUERY_CHARS)} `)).not.toBeNull();
  });
});

describe("gatherHybridCandidates", () => {
  it("fuses dense and lexical and reports `contributed`", async () => {
    const r = await gatherHybridCandidates({
      dense: async () => [c("a"), c("b")],
      lexical: async () => [c("b")],
      limit: 10,
    });
    expect(r.lexicalOutcome).toBe("contributed");
    expect(ids(r.fused)[0]).toBe("chunk:b");
  });

  it("a rejecting lexical thunk yields the dense list with outcome `error`", async () => {
    const r = await gatherHybridCandidates({
      dense: async () => [c("a"), c("b")],
      lexical: async () => {
        throw new Error("fts boom");
      },
      limit: 10,
    });
    expect(r.lexicalOutcome).toBe("error");
    expect(ids(r.fused)).toEqual(["chunk:a", "chunk:b"]);
  });

  it("a rejecting dense thunk propagates and never runs lexical", async () => {
    let lexicalRan = false;
    await expect(
      gatherHybridCandidates({
        dense: async () => {
          throw new Error("dense boom");
        },
        lexical: async () => {
          lexicalRan = true;
          return [];
        },
        limit: 10,
      }),
    ).rejects.toThrow("dense boom");
    expect(lexicalRan).toBe(false);
  });

  it("an empty lexical result preserves dense order with outcome `empty`", async () => {
    const r = await gatherHybridCandidates({
      dense: async () => [c("z"), c("a"), c("m")],
      lexical: async () => [],
      limit: 10,
    });
    expect(r.lexicalOutcome).toBe("empty");
    expect(ids(r.fused)).toEqual(["chunk:z", "chunk:a", "chunk:m"]);
  });

  it("truncates to limit, including limit 0", async () => {
    const dense = async () => [c("a"), c("b"), c("c")];
    expect((await gatherHybridCandidates({ dense, lexical: async () => [], limit: 2 })).fused).toHaveLength(2);
    expect((await gatherHybridCandidates({ dense, lexical: async () => [], limit: 0 })).fused).toEqual([]);
  });

  it("runs dense before lexical (sequential, A1)", async () => {
    const order: string[] = [];
    await gatherHybridCandidates({
      dense: async () => {
        order.push("dense");
        return [];
      },
      lexical: async () => {
        order.push("lexical");
        return [];
      },
      limit: 1,
    });
    expect(order).toEqual(["dense", "lexical"]);
  });
});
