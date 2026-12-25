// Unit coverage for golden-set-search-eval.ts's pure helper functions,
// extracted from main() to reduce its cognitive complexity (SonarQube
// typescript:S3776). Per rule-testing.md rule 1 ("New logic requires a unit
// test in the same change"), these had zero prior coverage — this file is a
// standalone eval script (tools/**, excluded from the coverage report but
// still included in vitest.config.ts's test:unit run) that main() otherwise
// only exercises against a real Postgres/embedding stack.
//
// Workstream 2 extension (docs/plans/plan-workstream-2.md Phase 2): coverage
// for the new CLI parsing (--corpus/--queries/--json/--gate), the
// corpus/queries composition, seed-time marker appending, latency
// percentiles, aggregate/category computation, the --json contract's EXACT
// key sets, and the --gate baseline parsing/evaluation. The metric functions
// themselves are covered by packages/search/src/domain/
// retrieval-metrics.test.ts — this file only covers the harness's own glue.
//
// STDERR BUDGET extension (2026-10-11, see golden-set-search-eval.ts's own
// header block of that name): coverage for enrichmentDegradeLayer's exact
// three-prefix matching and summarizeEnrichmentDegrades' count-don't-echo
// behavior — per-layer counts, verbatim pass-through for every unmatched
// console.error, finally-block restoration even on a throwing wrapped call,
// and the disabled (live-LLM) mode intercepting nothing.
import { NOT_FOUND } from "@knowhow/search";
import { checkMultiQueryCompatibility, loadSearchConfig } from "../apps/server/src/config/search.config.js";
import { describe, expect, it, vi } from "vitest";

import {
  aggregateByCategory,
  aggregateMetrics,
  answerableOutcomes,
  buildAbstentionReport,
  buildJsonReport,
  parseEfArms,
  parseHnswEnv,
  parseRoutingEnv,
  routingEnvironmentFields,
  buildEvalSearch,
  comparePaired,
  composeFixture,
  judgeAggregateLabel,
  judgeHits,
  labelsFromHits,
  seedGuarded,
  sourceTypeReport,
  temporalTop1Flips,
  enrichmentDegradeLayer,
  ENRICHMENT_LAYERS,
  evaluateGate,
  formatRerankStatus,
  parseGateBaseline,
  parseHarnessArgs,
  percentile,
  resolveHydeTimeoutMs,
  resolveRerankModel,
  summarizeEnrichmentDegrades,
  withDocMarker,
  type AggregateMetrics,
  type CorpusFile,
  type Fixture,
  type JsonReportEnvironment,
  type QueriesFile,
  type QueryOutcome,
} from "./golden-set-search-eval.js";

/** Builds a minimal QueryOutcome for the aggregate/report tests — every
 * metric defaults to 0/empty so each test names only what it asserts on. */
function outcome(overrides: Partial<QueryOutcome> & Pick<QueryOutcome, "id">): QueryOutcome {
  return {
    query: `query for ${overrides.id}`,
    precisionAt10: 0,
    reciprocalRank: 0,
    recallAt10: 0,
    ndcgAt10: 0,
    latencyMs: 0,
    rankedLabels: [],
    relevant: [],
    inferenceOutcome: "fallback",
    inferenceWidened: false,
    rerankApplied: false,
    rerankFallback: false,
    ...overrides,
  };
}

const LEGACY_FIXTURE: Fixture = {
  source: "golden-harness",
  contextDefaultsTemplate: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
  corpus: [{ sourceID: "legacy-doc", title: "Legacy doc", assertedAtDaysAgo: 3, content: "legacy [[DOC:legacy-doc]]" }],
  queries: [{ id: "q-legacy", query: "legacy query", relevant: ["legacy-doc"] }],
};

const CORPUS_FILE: CorpusFile = {
  source: "real-corpus",
  contextDefaultsTemplate: { scopes: ["project:x"], trustTier: 1, sensitivity: "internal" },
  documents: [{ sourceID: "real-doc", title: "Real doc", assertedAtDaysAgo: 30, content: "real prose" }],
};

const QUERIES_FILE: QueriesFile = {
  queries: [{ id: "q-new", query: "new query", relevant: ["real-doc"], category: "narrow" }],
};

describe("resolveHydeTimeoutMs", () => {
  it("returns undefined when neither env var is set (production default, no live LLM)", () => {
    expect(resolveHydeTimeoutMs({})).toBeUndefined();
  });

  it("widens to 60s when a live LLM provider is configured, with no explicit override", () => {
    expect(resolveHydeTimeoutMs({ GOLDEN_SET_LLM_PROVIDER: "lm-studio" })).toBe(60_000);
  });

  it("prefers an explicit GOLDEN_SET_HYDE_TIMEOUT_MS override over the live-LLM widening", () => {
    expect(
      resolveHydeTimeoutMs({ GOLDEN_SET_HYDE_TIMEOUT_MS: "5000", GOLDEN_SET_LLM_PROVIDER: "bedrock" }),
    ).toBe(5000);
  });

  it("honors an explicit override even with no live LLM provider configured", () => {
    expect(resolveHydeTimeoutMs({ GOLDEN_SET_HYDE_TIMEOUT_MS: "1234" })).toBe(1234);
  });
});

describe("resolveRerankModel", () => {
  it("returns undefined for an unset value", () => {
    expect(resolveRerankModel(undefined)).toBeUndefined();
  });

  it("returns undefined for a blank string, rather than passing '' through to XenovaReranker", () => {
    expect(resolveRerankModel("")).toBeUndefined();
    expect(resolveRerankModel("   ")).toBeUndefined();
  });

  it("passes a real model id through unchanged", () => {
    expect(resolveRerankModel("Xenova/ms-marco-MiniLM-L-6-v2")).toBe("Xenova/ms-marco-MiniLM-L-6-v2");
  });
});

describe("formatRerankStatus", () => {
  it("reports 'applied' when the query's rerank stage applied", () => {
    expect(formatRerankStatus({ rerankApplied: true, rerankFallback: false })).toBe("applied");
  });

  it("reports 'fallback' when rerank was attempted but fell back", () => {
    expect(formatRerankStatus({ rerankApplied: false, rerankFallback: true })).toBe("fallback");
  });

  it("reports 'disabled' when rerank neither applied nor fell back", () => {
    expect(formatRerankStatus({ rerankApplied: false, rerankFallback: false })).toBe("disabled");
  });
});

describe("parseHarnessArgs", () => {
  it("defaults to the legacy fixture run: no paths, gate off", () => {
    expect(parseHarnessArgs([])).toEqual({ gate: false });
  });

  it("parses all four flags together", () => {
    expect(parseHarnessArgs(["--corpus", "c.json", "--queries", "q.json", "--json", "out/r.json", "--gate"])).toEqual({
      corpusPath: "c.json",
      queriesPath: "q.json",
      jsonPath: "out/r.json",
      gate: true,
    });
  });

  it("parses a single flag alone", () => {
    expect(parseHarnessArgs(["--json", "r.json"])).toEqual({ jsonPath: "r.json", gate: false });
    expect(parseHarnessArgs(["--gate"])).toEqual({ gate: true });
  });

  it("throws on an unrecognized argument — a typo'd flag must not silently run with defaults", () => {
    expect(() => parseHarnessArgs(["--fixtur", "x.json"])).toThrow(/unrecognized argument "--fixtur"/);
    expect(() => parseHarnessArgs(["positional.json"])).toThrow(/unrecognized argument "positional\.json"/);
  });

  it("throws when a value flag has no path argument", () => {
    expect(() => parseHarnessArgs(["--corpus"])).toThrow(/--corpus requires a path argument/);
    expect(() => parseHarnessArgs(["--queries"])).toThrow(/--queries requires a path argument/);
    expect(() => parseHarnessArgs(["--json"])).toThrow(/--json requires a path argument/);
  });
});

describe("composeFixture", () => {
  it("returns the legacy fixture unchanged when neither flag is set", () => {
    expect(composeFixture(LEGACY_FIXTURE)).toEqual(LEGACY_FIXTURE);
  });

  it("replaces the corpus half (source, contextDefaultsTemplate, documents) and keeps legacy queries", () => {
    const composed = composeFixture(LEGACY_FIXTURE, CORPUS_FILE);
    expect(composed.source).toBe("real-corpus");
    expect(composed.contextDefaultsTemplate).toEqual(CORPUS_FILE.contextDefaultsTemplate);
    expect(composed.corpus).toEqual(CORPUS_FILE.documents);
    expect(composed.queries).toEqual(LEGACY_FIXTURE.queries);
  });

  it("replaces the query half and keeps the legacy corpus half", () => {
    const composed = composeFixture(LEGACY_FIXTURE, undefined, QUERIES_FILE);
    expect(composed.source).toBe(LEGACY_FIXTURE.source);
    expect(composed.contextDefaultsTemplate).toEqual(LEGACY_FIXTURE.contextDefaultsTemplate);
    expect(composed.corpus).toEqual(LEGACY_FIXTURE.corpus);
    expect(composed.queries).toEqual(QUERIES_FILE.queries);
  });

  it("replaces both halves when both flags are set", () => {
    const composed = composeFixture(LEGACY_FIXTURE, CORPUS_FILE, QUERIES_FILE);
    expect(composed.corpus).toEqual(CORPUS_FILE.documents);
    expect(composed.queries).toEqual(QUERIES_FILE.queries);
  });

  it("carries the queries file's adjudication record (the adjudication belongs to the query half)", () => {
    const adjudicated: QueriesFile = {
      adjudication: { queriesInspected: 121, labelsChanged: 19 },
      queries: [{ id: "q-new", query: "new query", relevant: ["real-doc"], category: "narrow" }],
    };
    const composed = composeFixture(LEGACY_FIXTURE, undefined, adjudicated);
    expect(composed.adjudication).toEqual({ queriesInspected: 121, labelsChanged: 19 });
  });

  it("omits adjudication entirely when neither the legacy fixture nor the queries file carries one", () => {
    const composed = composeFixture(LEGACY_FIXTURE, CORPUS_FILE, undefined);
    expect(composed).not.toHaveProperty("adjudication");
  });
});

describe("withDocMarker", () => {
  it("appends the document's own marker after a blank line when the content carries none", () => {
    expect(withDocMarker("real prose", "real-doc")).toBe("real prose\n\n[[DOC:real-doc]]");
  });

  it("returns content unchanged when it already contains its own marker (legacy seeding byte-identical)", () => {
    expect(withDocMarker("legacy prose [[DOC:legacy-doc]]", "legacy-doc")).toBe("legacy prose [[DOC:legacy-doc]]");
  });

  it("returns content unchanged when it contains ANY marker, even another doc's — never doubled", () => {
    expect(withDocMarker("shared prose [[DOC:other-doc]]", "this-doc")).toBe("shared prose [[DOC:other-doc]]");
  });

  it("throws on a sourceID outside MARKER_PATTERN's [a-z0-9-] alphabet — the appended marker would silently never match", () => {
    expect(() => withDocMarker("prose", "Pricing-Fresh")).toThrow(/does not match/);
    expect(() => withDocMarker("prose", "has space")).toThrow(/does not match/);
  });
});

describe("enrichmentDegradeLayer", () => {
  it("matches the pipeline's exact per-layer degrade log first argument (ingest-pipeline.ts logEnrichmentFailure)", () => {
    expect(enrichmentDegradeLayer("indexing: enrichChunk enrichment failed")).toBe("enrichChunk");
    expect(enrichmentDegradeLayer("indexing: extractPropositions enrichment failed")).toBe("extractPropositions");
    expect(enrichmentDegradeLayer("indexing: extractEntities enrichment failed")).toBe("extractEntities");
    expect(ENRICHMENT_LAYERS).toEqual(["enrichChunk", "extractPropositions", "extractEntities"]);
  });

  it("returns null for anything else — only the three known-by-design prefixes may ever be summarized", () => {
    expect(enrichmentDegradeLayer("indexing: summarizeCluster enrichment failed")).toBeNull();
    expect(enrichmentDegradeLayer("indexing: enrichChunk enrichment failed (extra)")).toBeNull();
    expect(enrichmentDegradeLayer("indexing: enrichChunk enrichment failed ")).toBeNull();
    expect(enrichmentDegradeLayer("some other console.error payload")).toBeNull();
    expect(enrichmentDegradeLayer({ notAString: true })).toBeNull();
    expect(enrichmentDegradeLayer(undefined)).toBeNull();
  });
});

describe("summarizeEnrichmentDegrades", () => {
  /** Installs a capturing console.error for the body's duration so the
   * pass-through assertions can inspect what reached stderr. */
  async function captureConsoleError(body: () => Promise<void>): Promise<unknown[][]> {
    const seen: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      seen.push(args);
    };
    try {
      await body();
    } finally {
      console.error = original;
    }
    return seen;
  }

  it("counts matched degrade events per layer and passes every unmatched console.error through verbatim", async () => {
    const seen = await captureConsoleError(async () => {
      const { result, degrades } = await summarizeEnrichmentDegrades(true, async () => {
        console.error("indexing: enrichChunk enrichment failed", { chunkId: "a" });
        console.error("indexing: extractPropositions enrichment failed", { chunkId: "b" });
        console.error("indexing: enrichChunk enrichment failed", { chunkId: "c" });
        console.error("unmatched error", { reaches: "stderr" });
        return "seeded";
      });
      expect(result).toBe("seeded");
      expect(degrades.get("enrichChunk")).toBe(2);
      expect(degrades.get("extractPropositions")).toBe(1);
      expect(degrades.get("extractEntities")).toBeUndefined();
    });
    expect(seen).toEqual([["unmatched error", { reaches: "stderr" }]]);
  });

  it("restores console.error even when the wrapped call throws — a crashed run must not lose stderr", async () => {
    const original = console.error;
    await expect(
      summarizeEnrichmentDegrades(true, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(console.error).toBe(original);
  });

  it("disabled mode intercepts nothing (a live-LLM run's enrichment failures stay per-event)", async () => {
    const seen = await captureConsoleError(async () => {
      const { degrades } = await summarizeEnrichmentDegrades(false, async () => {
        console.error("indexing: enrichChunk enrichment failed", { chunkId: "a" });
        return null;
      });
      expect(degrades.size).toBe(0);
    });
    expect(seen).toHaveLength(1);
  });
});

describe("percentile", () => {
  it("nearest-rank p50 is the middle value of the ascending sort", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    // Even count: ceil(0.5 × 4) = 2 → the 2nd smallest, not an interpolation.
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
  });

  it("p95 of ten samples is the maximum (ceil(9.5) = 10)", () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
  });

  it("p100 is the maximum, and the input array is never mutated", () => {
    const values = [3, 1, 2];
    expect(percentile(values, 100)).toBe(3);
    expect(values).toEqual([3, 1, 2]);
  });

  it("throws on an empty sample and on p outside (0, 100]", () => {
    expect(() => percentile([], 50)).toThrow(/values must not be empty/);
    expect(() => percentile([1], 0)).toThrow(/must be a finite number in \(0, 100\]/);
    expect(() => percentile([1], 101)).toThrow(/must be a finite number in \(0, 100\]/);
  });
});

describe("aggregateMetrics", () => {
  it("means the per-query metrics over the outcome list (hand: two queries)", () => {
    const outcomes = [
      outcome({ id: "q1", precisionAt10: 0.5, reciprocalRank: 1, recallAt10: 1, ndcgAt10: 1 }),
      outcome({ id: "q2", precisionAt10: 0, reciprocalRank: 0, recallAt10: 0.5, ndcgAt10: 0.5 }),
    ];
    expect(aggregateMetrics(outcomes)).toEqual({ precisionAt10: 0.25, mrr: 0.5, recallAt10: 0.75, ndcgAt10: 0.75 });
  });
});

describe("aggregateByCategory", () => {
  it("one row per distinct category in first-appearance order; uncategorized queries excluded", () => {
    const outcomes = [
      outcome({ id: "q1", category: "temporal", precisionAt10: 1, reciprocalRank: 1, recallAt10: 1, ndcgAt10: 1 }),
      outcome({ id: "q2", precisionAt10: 0.5, reciprocalRank: 1, recallAt10: 1, ndcgAt10: 1 }), // no category
      outcome({ id: "q3", category: "temporal", precisionAt10: 0, reciprocalRank: 0, recallAt10: 0, ndcgAt10: 0 }),
      outcome({ id: "q4", category: "symbol-like", precisionAt10: 1, reciprocalRank: 1, recallAt10: 1, ndcgAt10: 1 }),
    ];
    const rows = aggregateByCategory(outcomes);
    expect(rows.map((r) => r.category)).toEqual(["temporal", "symbol-like"]);
    expect(rows[0]!.queries).toBe(2);
    expect(rows[0]!.precisionAt10).toBeCloseTo(0.5, 15);
    expect(rows[0]!.mrr).toBeCloseTo(0.5, 15);
    expect(rows[0]!.recallAt10).toBeCloseTo(0.5, 15);
    expect(rows[0]!.ndcgAt10).toBeCloseTo(0.5, 15);
    expect(rows[1]!.queries).toBe(1);
  });

  it("returns no rows when no query carries a category (the legacy fixture's shape)", () => {
    expect(aggregateByCategory([outcome({ id: "q1" }), outcome({ id: "q2" })])).toEqual([]);
  });
});

describe("unanswerable slice exclusion (plan-rag-gaps-2026-12.md Phase 4a, INV-E1)", () => {
  const answerable = [
    outcome({ id: "q1", category: "narrow", precisionAt10: 0.5, reciprocalRank: 1, recallAt10: 1, ndcgAt10: 1, topScore: 0.6 }),
    outcome({ id: "q2", category: "narrow", precisionAt10: 0.5, reciprocalRank: 1, recallAt10: 1, ndcgAt10: 1, topScore: 0.3 }),
  ];
  const unanswerable = [
    outcome({ id: "u1", category: "unanswerable", topScore: 0.5 }),
    outcome({ id: "u2", category: "unanswerable", topScore: 0.2 }),
    outcome({ id: "u3", category: "unanswerable" }),
  ];
  const all = [...answerable, ...unanswerable];

  it("leaves every existing aggregate unchanged by the new slice", () => {
    expect(aggregateMetrics(all)).toEqual(aggregateMetrics(answerable));
  });

  it("gives the slice no per-category row and no per-query JSON record", () => {
    expect(aggregateByCategory(all).map((r) => r.category)).toEqual(["narrow"]);
    const env = { corpusPath: "c", queriesPath: "q", rankingOverrides: [], rerankEnabled: false, rerankerModel: "m", inferQueryContext: false, tenantId: "t", durationMs: 1 } as JsonReportEnvironment;
    const report = buildJsonReport(all, env);
    expect(report.queries.map((q) => q.id)).toEqual(["q1", "q2"]);
    expect(report.aggregates).toEqual(aggregateMetrics(answerable));
    expect(answerableOutcomes(all)).toHaveLength(2);
  });

  it("reports answerable-recall and abstain-rate per floor, counting a query with no result as abstaining", () => {
    const report = buildAbstentionReport(all)!;
    expect(report.answerableQueries).toBe(2);
    expect(report.unanswerableQueries).toBe(3);
    const at = (floor: number) => report.sweep.find((row) => row.floor === floor)!;
    expect(at(0.4)).toMatchObject({ answerableRecall: 0.5, abstainRate: 2 / 3 });
    expect(at(0.2)).toMatchObject({ answerableRecall: 1, abstainRate: 1 / 3 });
    expect(report.unanswerable.map((u) => u.topScore)).toEqual([0.5, 0.2, null]);
  });

  it("has no abstention report when the fixture has no unanswerable queries", () => {
    expect(buildAbstentionReport(answerable)).toBeUndefined();
  });
});

describe("buildJsonReport", () => {
  const outcomes = [
    outcome({
      id: "q1",
      category: "narrow",
      precisionAt10: 0.5,
      reciprocalRank: 1,
      recallAt10: 1,
      ndcgAt10: 1,
      latencyMs: 120,
      rankedLabels: ["a"],
      relevant: ["a"],
    }),
    outcome({
      id: "q2",
      precisionAt10: 0,
      reciprocalRank: 0,
      recallAt10: 0.5,
      ndcgAt10: 0.5,
      latencyMs: 340,
      relevant: ["b"],
    }),
  ];

  const fullEnvironment: JsonReportEnvironment = {
    corpusPath: "c.json",
    queriesPath: "q.json",
    rankingOverrides: ["SEARCH_RANKING_X"],
    rerankEnabled: true,
    rerankerModel: "Xenova/ms-marco-MiniLM-L-6-v2",
    inferQueryContext: false,
    labelingAdjudication: { queriesInspected: 121, labelsChanged: 19 },
    tenantId: "tenant-1",
    durationMs: 4321,
  };

  it("appends layersSeeded (per-layer counts) only when supplied", () => {
    const layersSeeded = { documents: 2, chunks: 5, propositions: 7, entities: 3, communities: 1, summaries: 4 };
    const report = buildJsonReport(outcomes, fullEnvironment, { layersSeeded }) as unknown as { layersSeeded: unknown };
    expect(report.layersSeeded).toEqual(layersSeeded);
    expect(Object.keys(buildJsonReport(outcomes, fullEnvironment))).not.toContain("layersSeeded");
  });

  it("appends efArms only when supplied", () => {
    const cmp = comparePaired(outcomes, outcomes);
    const report = buildJsonReport(outcomes, fullEnvironment, { efArms: [{ efSearch: 100, ...cmp }] });
    expect(report.efArms?.[0]?.efSearch).toBe(100);
    expect(Object.keys(buildJsonReport(outcomes, fullEnvironment))).not.toContain("efArms");
  });

  it("carries EXACTLY the contract's key sets at all three levels (the workflow consumes this shape)", () => {
    const report = buildJsonReport(outcomes, fullEnvironment);
    expect(Object.keys(report)).toEqual(["aggregates", "queries", "environment"]);
    expect(Object.keys(report.aggregates)).toEqual(["precisionAt10", "mrr", "recallAt10", "ndcgAt10"]);
    expect(Object.keys(report.queries[0]!)).toEqual([
      "id",
      "precisionAt10",
      "reciprocalRank",
      "recallAt10",
      "ndcgAt10",
      "latencyMs",
      "rankedLabels",
      "relevant",
    ]);
    expect(Object.keys(report.environment)).toEqual([
      "corpusPath",
      "queriesPath",
      "rankingOverrides",
      "rerankEnabled",
      "rerankerModel",
      "inferQueryContext",
      "labelingAdjudication",
      "tenantId",
      "durationMs",
    ]);
  });

  it("per-query records never leak the print-only diagnostics (query text, category, inference, rerank)", () => {
    const report = buildJsonReport(outcomes, fullEnvironment);
    const first = report.queries[0]!;
    expect(first).not.toHaveProperty("query");
    expect(first).not.toHaveProperty("category");
    expect(first).not.toHaveProperty("inferenceOutcome");
    expect(first).not.toHaveProperty("inferenceWidened");
    expect(first).not.toHaveProperty("rerankApplied");
    expect(first).not.toHaveProperty("rerankFallback");
  });

  it("omits labelingAdjudication from the serialized environment when the fixture carries no record (legacy fixture)", () => {
    const report = buildJsonReport(outcomes, {
      corpusPath: "tools/fixtures/golden-set.json",
      queriesPath: "tools/fixtures/golden-set.json",
      rankingOverrides: [],
      rerankEnabled: false,
      rerankerModel: "Xenova/ms-marco-MiniLM-L-6-v2",
      inferQueryContext: false,
      tenantId: "t",
      durationMs: 1,
    });
    const serialized = JSON.parse(JSON.stringify(report)) as { environment: Record<string, unknown> };
    expect(serialized.environment).not.toHaveProperty("labelingAdjudication");
    // corpusPath/queriesPath are ALWAYS present now — every artifact
    // identifies the fixture it ran, even a no-flag legacy run.
    expect(serialized.environment.corpusPath).toBe("tools/fixtures/golden-set.json");
    expect(serialized.environment.queriesPath).toBe("tools/fixtures/golden-set.json");
  });

  it("aggregates are the means of the per-query records, and latency is carried per query", () => {
    const report = buildJsonReport(outcomes, fullEnvironment);
    expect(report.aggregates).toEqual({ precisionAt10: 0.25, mrr: 0.5, recallAt10: 0.75, ndcgAt10: 0.75 });
    expect(report.queries.map((q) => q.latencyMs)).toEqual([120, 340]);
    expect(report.environment).toEqual(fullEnvironment);
  });
});

describe("parseGateBaseline", () => {
  it("accepts a valid baseline keyed by known aggregate metrics", () => {
    expect(
      parseGateBaseline({
        precisionAt10: { value: 0.86, tolerance: 0.02 },
        recallAt10: { value: 0.9, tolerance: 0 },
      }),
    ).toEqual({
      precisionAt10: { value: 0.86, tolerance: 0.02 },
      recallAt10: { value: 0.9, tolerance: 0 },
    });
  });

  it("rejects an unknown metric name — a typo'd key would silently ungate that metric", () => {
    expect(() => parseGateBaseline({ precisonAt10: { value: 1, tolerance: 0 } })).toThrow(/not a known aggregate/);
  });

  it("rejects a baseline with no entries — it would vacuously pass every run", () => {
    expect(() => parseGateBaseline({})).toThrow(/names no aggregates/);
  });

  it("rejects malformed entries: non-object, missing/NaN value, negative tolerance", () => {
    expect(() => parseGateBaseline({ mrr: "high" })).toThrow(/must be an object/);
    expect(() => parseGateBaseline({ mrr: { tolerance: 0.1 } })).toThrow(/value must be a finite number/);
    expect(() => parseGateBaseline({ mrr: { value: Number.NaN, tolerance: 0.1 } })).toThrow(
      /value must be a finite number/,
    );
    expect(() => parseGateBaseline({ mrr: { value: 0.9, tolerance: -0.1 } })).toThrow(
      /tolerance must be a finite non-negative number/,
    );
  });

  it("rejects non-object input", () => {
    expect(() => parseGateBaseline(null)).toThrow(/must be a JSON object/);
    expect(() => parseGateBaseline([1])).toThrow(/must be a JSON object/);
  });
});

describe("evaluateGate", () => {
  const aggregates: AggregateMetrics = { precisionAt10: 0.8, mrr: 0.9, recallAt10: 0.7, ndcgAt10: 0.6 };

  it("breaches when an aggregate is strictly below baseline value minus tolerance", () => {
    expect(evaluateGate(aggregates, { precisionAt10: { value: 0.9, tolerance: 0.05 } })).toEqual([
      { metric: "precisionAt10", baselineValue: 0.9, tolerance: 0.05, actual: 0.8 },
    ]);
  });

  it("passes exactly at the tolerance edge and above it — only 'beyond tolerance' is a breach", () => {
    expect(evaluateGate(aggregates, { precisionAt10: { value: 0.85, tolerance: 0.05 } })).toEqual([]);
    expect(evaluateGate(aggregates, { precisionAt10: { value: 0.8, tolerance: 0.05 } })).toEqual([]);
  });

  it("ignores metrics the baseline does not name (unchecked, not failing)", () => {
    // mrr at 0.9 is far below any plausible bar, but the baseline doesn't name it.
    expect(evaluateGate(aggregates, { ndcgAt10: { value: 0.6, tolerance: 0.1 } })).toEqual([]);
  });

  it("treats an improved aggregate as a pass, not a breach", () => {
    expect(evaluateGate(aggregates, { recallAt10: { value: 0.5, tolerance: 0.1 } })).toEqual([]);
  });

  it("reports every breached metric, not just the first", () => {
    const breaches = evaluateGate(aggregates, {
      precisionAt10: { value: 0.9, tolerance: 0.05 },
      ndcgAt10: { value: 0.9, tolerance: 0.1 },
    });
    expect(breaches.map((b) => b.metric)).toEqual(["precisionAt10", "ndcgAt10"]);
  });
});


// --- Workstream 4 Phase 4 ----------------------------------------------------

const CTX = { tenantId: "t", asOf: "2026-01-01T00:00:00Z", accessLevel: "confidential", includeSuperseded: true, includeExpired: true } as never;

/** Fake GetRef: summary:<id> -> members, chunk:<id> -> doc, doc:<id> -> marker content. */
function fakeGetRef(opts: { summaries: Record<string, string[]>; chunkDoc: Record<string, string>; docLabel: Record<string, string> }) {
  const notFound = NOT_FOUND; // the real GetRef sentinel, not a lookalike
  return {
    execute: vi.fn(async (ref: string) => {
      const [kind, id] = ref.split(":") as [string, string];
      if (kind === "summary") {
        const m = opts.summaries[id];
        return m === undefined ? notFound : { memberRefs: m.map((c) => ({ type: "chunk", id: c })) };
      }
      if (kind === "chunk") {
        const d = opts.chunkDoc[id];
        return d === undefined ? notFound : { documentRef: { id: d } };
      }
      const l = opts.docLabel[id];
      return l === undefined ? notFound : { content: `body [[DOC:${l}]]` };
    }),
  } as never;
}

describe("aggregate-hit judgment (A5)", () => {
  const getRef = fakeGetRef({
    summaries: { s1: ["c1", "c2"], s2: ["c3"], s3: [], s4: ["cX", "c3"] },
    chunkDoc: { c1: "d1", c2: "d2", c3: "d3" },
    docLabel: { d1: "doc-a", d2: "doc-b", d3: "doc-c" },
  });

  it("credits the first relevant member's document", async () => {
    expect(await judgeAggregateLabel("s1", getRef, CTX, new Map(), new Set(["doc-b"]))).toBe("doc-b");
  });
  it("falls back to the first labeled member when none is relevant", async () => {
    expect(await judgeAggregateLabel("s1", getRef, CTX, new Map(), new Set(["zzz"]))).toBe("doc-a");
  });
  it("is undefined with zero resolvable members, a NOT_FOUND summary, or unlabeled documents", async () => {
    expect(await judgeAggregateLabel("s3", getRef, CTX, new Map(), new Set(["doc-a"]))).toBeUndefined();
    expect(await judgeAggregateLabel("nope", getRef, CTX, new Map(), new Set(["doc-a"]))).toBeUndefined();
    const unlabeled = fakeGetRef({ summaries: { s: ["c"] }, chunkDoc: { c: "d" }, docLabel: {} });
    expect(await judgeAggregateLabel("s", unlabeled, CTX, new Map(), new Set(["doc-a"]))).toBeUndefined();
  });
  it("skips a member whose chunk is NOT_FOUND mid-judgment", async () => {
    expect(await judgeAggregateLabel("s4", getRef, CTX, new Map(), new Set(["doc-c"]))).toBe("doc-c");
  });
  it("is undefined when every member chunk is filtered or absent (all NOT_FOUND)", async () => {
    const allGone = fakeGetRef({ summaries: { s: ["x", "y"] }, chunkDoc: {}, docLabel: {} });
    expect(await judgeAggregateLabel("s", allGone, CTX, new Map(), new Set(["doc-a"]))).toBeUndefined();
  });
  it("judgeHits never reads a summary's own text marker", async () => {
    const hits = await judgeHits(
      [{ ref: { type: "summary", id: "s3" }, content: "[[DOC:doc-a]]" }],
      getRef,
      CTX,
      new Map(),
      new Set(["doc-a"]),
    );
    expect(hits).toEqual([{ sourceType: "summary" }]);
  });
});

describe("source-type report (T9, T16)", () => {
  const hits = [
    { sourceType: "summary", label: "doc-a" },
    { sourceType: "chunk", label: "doc-a" },
    { sourceType: "chunk", label: "doc-b" },
    { sourceType: "summary", label: "doc-z" },
  ];

  it("counts a document once and reports overlap and share", () => {
    expect(labelsFromHits(hits)).toEqual(["doc-a", "doc-b", "doc-z"]);
    const r = sourceTypeReport([{ hits, relevant: ["doc-a", "doc-b"] }]);
    const summary = r.perSourceType.find((m) => m.sourceType === "summary")!;
    const chunk = r.perSourceType.find((m) => m.sourceType === "chunk")!;
    expect(summary).toMatchObject({ hits: 2, relevantHits: 1, precision: 0.5 });
    expect(chunk).toMatchObject({ hits: 2, relevantHits: 1 }); // doc-a already credited to the summary
    expect(r.aggregateShare).toBe(0.5);
    expect(r.overlapRate).toBe(0.5);
  });
  it("is all zero without hits", () => {
    expect(sourceTypeReport([{ relevant: [] }])).toEqual({ perSourceType: [], aggregateHits: 0, aggregateShare: 0, overlapRate: 0 });
  });
});

describe("paired comparison and temporal flips (T14)", () => {
  const off = [
    outcome({ id: "t1", category: "temporal", rankedLabels: ["cur"], relevant: ["cur"], ndcgAt10: 1, latencyMs: 10 }),
    outcome({ id: "t2", category: "temporal", rankedLabels: ["cur2"], relevant: ["cur2"], ndcgAt10: 1, latencyMs: 20 }),
    outcome({ id: "b1", category: "broad", rankedLabels: [], relevant: ["x"], ndcgAt10: 0, latencyMs: 30 }),
  ];
  const on = [
    outcome({ id: "t1", category: "temporal", rankedLabels: ["old"], relevant: ["cur"], ndcgAt10: 0, latencyMs: 12 }),
    outcome({ id: "t2", category: "temporal", rankedLabels: ["cur2"], relevant: ["cur2"], ndcgAt10: 1, latencyMs: 22 }),
    outcome({ id: "b1", category: "broad", rankedLabels: ["x"], relevant: ["x"], ndcgAt10: 1, latencyMs: 40 }),
  ];

  it("flags only current -> non-current top-1 changes in the temporal stratum", () => {
    expect(temporalTop1Flips(off, on)).toEqual([{ id: "t1", from: "cur", to: "old" }]);
  });
  it("reports deltas per category and p95", () => {
    const c = comparePaired(off, on);
    expect(c.delta.ndcgAt10).toBeCloseTo(0);
    expect(c.categories.find((x) => x.category === "broad")!.deltaNdcgAt10).toBe(1);
    expect(c.p95LatencyMs).toEqual({ off: 30, on: 40 });
    expect(c.temporalTop1Flips).toHaveLength(1);
  });
});

describe("rule-10 guard ordering and Search plumbing", () => {
  it("runs the guard before seeding or Layer 3", async () => {
    const order: string[] = [];
    await seedGuarded({
      guard: () => order.push("guard"),
      seedCorpus: async () => order.push("seed"),
      buildLayer3: async () => order.push("raptor"),
    });
    expect(order).toEqual(["guard", "seed", "raptor"]);
  });
  it("seeds nothing when the guard throws", async () => {
    const seedCorpus = vi.fn();
    const buildLayer3 = vi.fn();
    await expect(
      seedGuarded({
        guard: () => {
          throw new Error("REFUSING");
        },
        seedCorpus,
        buildLayer3,
      }),
    ).rejects.toThrow("REFUSING");
    expect(seedCorpus).not.toHaveBeenCalled();
    expect(buildLayer3).not.toHaveBeenCalled();
  });
  it("buildEvalSearch plumbs the source-type set to searchCandidates", async () => {
    const searchCandidates = vi.fn(async () => []);
    const deps = {
      embedder: { embed: async () => [[0.1]], embedQuery: async () => [0.1], model: "m", dimensions: 1 },
      queryRewriter: { hypotheticalAnswer: async () => ({ text: "" }) },
      indexQuery: { searchCandidates, relatedEntitiesFor: async () => ({}) },
      queryPlanner: { plan: () => ({ strategy: "raw", isSymbolLike: true, isQuestionShapedSeekingQuestions: false }) },
      rankingPolicy: { rank: () => [] },
    } as never;
    await buildEvalSearch(deps, true).execute("q", CTX, { limit: 5 }).catch(() => undefined);
    const call = (searchCandidates.mock.calls[0] as unknown as [{ sourceTypes: string[] }] | undefined)?.[0];
    expect(call?.sourceTypes).toEqual(["chunk", "proposition", "summary"]);
  });
});

describe("parseHnswEnv / parseEfArms", () => {
  it("is inert when unset or off", () => {
    expect(parseHnswEnv({})).toEqual({ efSearch: undefined, iterativeScan: undefined });
    expect(parseHnswEnv({ INDEXING_HNSW_ITERATIVE_SCAN: "off" }).iterativeScan).toBeUndefined();
  });

  it("parses valid values", () => {
    expect(parseHnswEnv({ INDEXING_HNSW_EF_SEARCH: "100", INDEXING_HNSW_ITERATIVE_SCAN: "strict_order" })).toEqual({
      efSearch: 100,
      iterativeScan: "strict_order",
    });
    expect(parseEfArms("40,100")).toEqual([40, 100]);
    expect(parseEfArms(undefined)).toEqual([]);
  });

  it.each([{ INDEXING_HNSW_EF_SEARCH: "0" }, { INDEXING_HNSW_EF_SEARCH: "1.5" }, { INDEXING_HNSW_ITERATIVE_SCAN: "on" }])(
    "rejects %j",
    (env) => {
      expect(() => parseHnswEnv(env)).toThrow();
    },
  );

  it.each(["abc", "40,0", "1001"])("parseEfArms rejects %j", (raw) => {
    expect(() => parseEfArms(raw)).toThrow();
  });
});

describe("parseRoutingEnv", () => {
  it("defaults both switches off when unset or blank", () => {
    expect(parseRoutingEnv({})).toEqual({ adaptiveRouting: false, multiQuery: 0 });
    expect(parseRoutingEnv({ SEARCH_MULTI_QUERY: " " })).toEqual({ adaptiveRouting: false, multiQuery: 0 });
  });
  it("enables routing only on the literal string true", () => {
    expect(parseRoutingEnv({ SEARCH_ADAPTIVE_ROUTING: "true" }).adaptiveRouting).toBe(true);
    expect(parseRoutingEnv({ SEARCH_ADAPTIVE_ROUTING: "TRUE" }).adaptiveRouting).toBe(false);
  });
  it("accepts 0 through 3 extra rewrites", () => {
    expect(parseRoutingEnv({ SEARCH_MULTI_QUERY: "0" }).multiQuery).toBe(0);
    expect(parseRoutingEnv({ SEARCH_MULTI_QUERY: "3" }).multiQuery).toBe(3);
  });
  it.each(["4", "-1", "1.5", "x"])("rejects SEARCH_MULTI_QUERY=%s", (value) => {
    expect(() => parseRoutingEnv({ SEARCH_MULTI_QUERY: value })).toThrow(/SEARCH_MULTI_QUERY/);
  });
});

describe("buildJsonReport route field", () => {
  it("omits route when the outcome has none and carries it when present", () => {
    const base = { id: "a", query: "q", precisionAt10: 0, reciprocalRank: 0, recallAt10: 0, ndcgAt10: 0, latencyMs: 1, rankedLabels: [], relevant: [], inferenceOutcome: "nothing", inferenceWidened: false, rerankApplied: false, rerankFallback: false } as never;
    const env = {} as never;
    expect(buildJsonReport([base], env).queries[0]).not.toHaveProperty("route");
    expect(buildJsonReport([{ ...(base as object), route: "lookup" } as never], env).queries[0]).toHaveProperty("route", "lookup");
  });
});

describe("parseRoutingEnv hybrid x multi-query (plan-workstream-6.md D4)", () => {
  it("rejects multi-query with hybrid retrieval on, accepts it with hybrid off or multi-query 0", () => {
    expect(() => parseRoutingEnv({ SEARCH_MULTI_QUERY: "1", INDEXING_HYBRID_RETRIEVAL: "true" })).toThrow(/HYBRID/);
    expect(parseRoutingEnv({ SEARCH_MULTI_QUERY: "1" }).multiQuery).toBe(1);
    expect(parseRoutingEnv({ SEARCH_MULTI_QUERY: "0", INDEXING_HYBRID_RETRIEVAL: "true" }).multiQuery).toBe(0);
  });
});

describe("parseRoutingEnv SEARCH_MULTI_QUERY_CONTINUATION_MAX (plan-workstream-6.md D6)", () => {
  it("is absent when unset and parsed when set", () => {
    expect(parseRoutingEnv({}).multiQueryContinuationMax).toBeUndefined();
    expect(parseRoutingEnv({ SEARCH_MULTI_QUERY_CONTINUATION_MAX: "2" }).multiQueryContinuationMax).toBe(2);
  });
  it("rejects a value outside 0-3", () => {
    expect(() => parseRoutingEnv({ SEARCH_MULTI_QUERY_CONTINUATION_MAX: "4" })).toThrow(/CONTINUATION_MAX/);
  });
});

describe("routingEnvironmentFields", () => {
  it("adds nothing to the --json environment block when both knobs are unset", () => {
    const base: JsonReportEnvironment = {
      corpusPath: "c.json",
      queriesPath: "q.json",
      rankingOverrides: [],
      rerankEnabled: true,
      rerankerModel: "m",
      inferQueryContext: false,
      tenantId: "t",
      durationMs: 1,
    };
    expect({ ...base, ...routingEnvironmentFields(parseRoutingEnv({})) }).toEqual(base);
    expect(routingEnvironmentFields(parseRoutingEnv({ SEARCH_ADAPTIVE_ROUTING: "true", SEARCH_MULTI_QUERY: "2" }))).toEqual({
      adaptiveRouting: true,
      multiQuery: 2,
    });
  });
});

// Parity with the server's parsing (apps/server is a composition root, not a
// module: a test-only import of its config loader is the only way to keep the
// hand-copied mirror honest).
describe("parseRoutingEnv parity with apps/server search.config", () => {
  const cases: Array<Record<string, string>> = [
    {},
    { SEARCH_MULTI_QUERY: " " },
    { SEARCH_ADAPTIVE_ROUTING: "true" },
    { SEARCH_ADAPTIVE_ROUTING: "TRUE" },
    { SEARCH_ADAPTIVE_ROUTING: "1" },
    { SEARCH_MULTI_QUERY: "0" },
    { SEARCH_MULTI_QUERY: "3" },
    { SEARCH_MULTI_QUERY: "4" },
    { SEARCH_MULTI_QUERY: "-1" },
    { SEARCH_MULTI_QUERY: "1.5" },
    { SEARCH_MULTI_QUERY: "x" },
    { SEARCH_MULTI_QUERY: "2", SEARCH_MULTI_QUERY_CONTINUATION_MAX: "3" },
    { SEARCH_MULTI_QUERY_CONTINUATION_MAX: "0" },
    { SEARCH_MULTI_QUERY_CONTINUATION_MAX: "4" },
    { SEARCH_MULTI_QUERY_CONTINUATION_MAX: "x" },
    { SEARCH_MULTI_QUERY: "2", INDEXING_HYBRID_RETRIEVAL: "true" },
    { SEARCH_MULTI_QUERY: "0", INDEXING_HYBRID_RETRIEVAL: "true" },
    { SEARCH_MULTI_QUERY: "2", INDEXING_HYBRID_RETRIEVAL: "false" },
  ];

  function server(env: Record<string, string>) {
    const saved = { ...process.env };
    for (const k of ["SEARCH_ADAPTIVE_ROUTING", "SEARCH_MULTI_QUERY", "SEARCH_MULTI_QUERY_CONTINUATION_MAX"]) delete process.env[k];
    Object.assign(process.env, env);
    try {
      const c = loadSearchConfig();
      checkMultiQueryCompatibility(c, { hybridRetrievalEnabled: env.INDEXING_HYBRID_RETRIEVAL === "true" });
      return {
        adaptiveRouting: c.adaptiveRouting,
        multiQuery: c.multiQueryRewrites,
        ...(c.multiQueryContinuationMax !== undefined ? { multiQueryContinuationMax: c.multiQueryContinuationMax } : {}),
      };
    } catch {
      return "reject" as const;
    } finally {
      process.env = saved;
    }
  }

  it.each(cases)("agrees on %j", (env) => {
    let tool: unknown;
    try {
      tool = parseRoutingEnv(env);
    } catch {
      tool = "reject";
    }
    expect(tool).toEqual(server(env));
  });
});
