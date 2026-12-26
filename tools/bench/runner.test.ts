import { describe, expect, it } from "vitest";

import { runBench, type BenchPorts } from "./runner.js";
import type { BenchDataset } from "./types.js";

const dataset: BenchDataset = {
  name: "synthetic",
  license: "test",
  source: "inline",
  documents: [
    { id: "Sess_A", title: "a", content: "alpha" },
    { id: "Sess_B", title: "b", content: "beta" },
  ],
  queries: [{ id: "q1", query: "which is beta", relevant: ["Sess_B"] }],
  skipped: {},
};
const args = { seed: 1, ks: [1, 2], maxDocs: 10, limitQueries: 5, rerank: false };

/** In-memory fake of the ports: ranks documents whose content contains a query word, and records what was ingested. */
function fakePorts(ingested: string[] = []): BenchPorts {
  const store = new Map<string, string>();
  let t = 0;
  return {
    now: () => (t += 5),
    ingest: async (d) => {
      ingested.push(d.content);
      store.set(d.label, d.content);
      return { chunksIndexed: 1 };
    },
    search: async (q, limit) => ({
      rankedLabels: [...store].filter(([, c]) => q.includes(c.split("\n")[0]!)).map(([l]) => l).slice(0, limit),
      responseTokens: 7,
    }),
  };
}

describe("runBench", () => {
  it("is deterministic for fixed inputs and maps labels back to dataset ids", async () => {
    const a = await runBench(fakePorts(), dataset, args, {});
    const b = await runBench(fakePorts(), dataset, args, {});
    expect(a).toEqual(b);
    expect(a.perQuery[0]!.rankedDocuments).toEqual(["Sess_B"]);
    expect(a.aggregates.recallAtK).toEqual({ "1": 1, "2": 1 });
    expect(a.aggregates.responseTokens).toEqual({ mean: 7, total: 7 });
  });
  it("appends a marker-safe judgment label to every ingested document", async () => {
    const ingested: string[] = [];
    await runBench(fakePorts(ingested), dataset, args, {});
    expect(ingested).toEqual(["alpha\n\n[[DOC:d0]]", "beta\n\n[[DOC:d1]]"]);
  });
  it("has exactly the documented top-level keys", async () => {
    const r = await runBench(fakePorts(), dataset, args, {});
    expect(Object.keys(r).sort()).toEqual(["aggregates", "benchmark", "corpus", "environment", "ks", "perQuery", "queries", "seed"]);
  });
  it("fails loudly above --max-docs instead of truncating", async () => {
    await expect(runBench(fakePorts(), dataset, { ...args, maxDocs: 1 }, {})).rejects.toThrow(/--max-docs/);
  });
  it("rejects a query whose relevant id is not in the corpus", async () => {
    const bad = { ...dataset, queries: [{ id: "q", query: "x", relevant: ["nope"] }] };
    await expect(runBench(fakePorts(), bad, args, {})).rejects.toThrow(/missing: nope/);
  });
  it("rejects content that already carries a judgment marker", async () => {
    const bad = { ...dataset, documents: [{ id: "x", title: "x", content: "hi [[DOC:x]]" }], queries: [{ id: "q", query: "x", relevant: ["x"] }] };
    await expect(runBench(fakePorts(), bad, args, {})).rejects.toThrow(/marker/);
  });
});
