// The repo's own golden set (tools/fixtures/golden-set-corpus.json + golden-set-queries.json, the pair CI's
// retrieval-eval job runs). No download, no LLM.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sampleItems } from "../core.js";
import type { BenchDataset, DatasetAdapter } from "../types.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures");

interface CorpusFile { documents: Array<{ sourceID: string; title: string; content: string }> }
interface QueriesFile { queries: Array<{ id: string; query: string; relevant: string[]; category?: string }> }

export function goldenSetDataset(corpus: CorpusFile, queries: QueriesFile, limitQueries: number, seed: number): BenchDataset {
  const answerable = queries.queries.filter((q) => q.relevant.length > 0);
  const chosen = sampleItems(answerable, Math.min(limitQueries, answerable.length), seed);
  return {
    name: "golden-set",
    license: "repo-internal (this repository's own fixtures)",
    source: "tools/fixtures/golden-set-corpus.json + golden-set-queries.json",
    // The checked-in corpus is marker-free by convention; strip defensively so the runner's own marker is the only one.
    documents: corpus.documents.map((d) => ({ id: d.sourceID, title: d.title, content: d.content.replace(/\[\[DOC:[a-z0-9-]+\]\]/g, "").trim() })),
    queries: chosen.map((q) => ({ id: q.id, query: q.query, relevant: q.relevant, ...(q.category !== undefined ? { category: q.category } : {}) })),
    skipped: { unanswerableQueries: queries.queries.length - answerable.length },
  };
}

export const goldenSetAdapter: DatasetAdapter = {
  name: "golden-set",
  load: ({ limitQueries, seed }) =>
    goldenSetDataset(
      JSON.parse(readFileSync(path.join(FIXTURES, "golden-set-corpus.json"), "utf-8")) as CorpusFile,
      JSON.parse(readFileSync(path.join(FIXTURES, "golden-set-queries.json"), "utf-8")) as QueriesFile,
      limitQueries,
      seed,
    ),
};
