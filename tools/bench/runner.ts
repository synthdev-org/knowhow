// Dataset-agnostic benchmark loop over injected ports. The Postgres/embedder wiring lives in cli.ts, so this
// file stays unit-testable with fakes at the ports only.
import { withDocMarker } from "../golden-set-search-eval.js";
import { aggregate, scoreQuery, type BenchArgs } from "./core.js";
import type { BenchDataset } from "./types.js";

export interface BenchPorts {
  /** Indexes one document through DocumentIngest; `label` is the marker-safe id the judge resolves hits to. */
  ingest(doc: { label: string; title: string; content: string }): Promise<{ chunksIndexed: number }>;
  /** Runs knowhow_search; returns ranked document LABELS (best first, one per document) and the serialized response's token count. */
  search(query: string, limit: number): Promise<{ rankedLabels: string[]; responseTokens: number }>;
  /** Monotonic milliseconds. */
  now(): number;
}

export type BenchReport = Awaited<ReturnType<typeof runBench>>;

export async function runBench(
  ports: BenchPorts,
  dataset: BenchDataset,
  args: Pick<BenchArgs, "seed" | "ks" | "maxDocs" | "limitQueries" | "rerank">,
  environment: Record<string, unknown>,
) {
  if (dataset.documents.length > args.maxDocs) {
    throw new Error(`dataset has ${dataset.documents.length} documents, above --max-docs ${args.maxDocs}; raise it or lower --limit-questions`);
  }
  // Marker-safe labels (`d0`, `d1`, ...) because dataset ids may not fit the judge's [a-z0-9-] marker alphabet.
  const labelOf = new Map<string, string>(dataset.documents.map((d, i) => [d.id, `d${i}`]));
  if (labelOf.size !== dataset.documents.length) {
    throw new Error("dataset has duplicate document ids");
  }
  const idOf = new Map<string, string>([...labelOf].map(([id, label]) => [label, id]));
  for (const q of dataset.queries) {
    const missing = q.relevant.filter((r) => !labelOf.has(r));
    if (q.relevant.length === 0 || missing.length > 0) {
      throw new Error(`query ${q.id}: relevant ids must be non-empty and present in the corpus (missing: ${missing.join(", ") || "none"})`);
    }
  }

  const startedAt = ports.now();
  let chunks = 0;
  for (const doc of dataset.documents) {
    if (doc.content.includes("[[DOC:")) {
      throw new Error(`document ${doc.id} already contains a [[DOC:...]] marker; adapters must supply marker-free content`);
    }
    const label = labelOf.get(doc.id)!;
    chunks += (await ports.ingest({ label, title: doc.title, content: withDocMarker(doc.content, label) })).chunksIndexed;
  }

  const limit = Math.max(...args.ks);
  const records = [];
  for (const q of dataset.queries) {
    const t0 = ports.now();
    const { rankedLabels, responseTokens } = await ports.search(q.query, limit);
    const latencyMs = Math.round(ports.now() - t0);
    const ranked = rankedLabels.map((l) => idOf.get(l) ?? l);
    records.push(scoreQuery(q, ranked, args.ks, latencyMs, responseTokens));
  }

  return {
    benchmark: { adapter: dataset.name, license: dataset.license, source: dataset.source },
    seed: args.seed,
    ks: args.ks,
    corpus: { documents: dataset.documents.length, chunks },
    queries: { evaluated: records.length, skipped: dataset.skipped },
    aggregates: aggregate(records, args.ks),
    environment: { ...environment, rerankEnabled: args.rerank, durationMs: Math.round(ports.now() - startedAt) },
    perQuery: records,
  };
}
