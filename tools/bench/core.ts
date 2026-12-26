// Pure parts of the benchmark harness: seeded sampling, CLI parsing, aggregation, report shape.
import { ndcgAtK, recallAtK, reciprocalRank } from "@knowhow/search";

import { percentile } from "../golden-set-search-eval.js";

/** mulberry32: a tiny deterministic PRNG, so a seed fixes every sampling decision. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded Fisher-Yates over a copy; first `n` of the shuffle, kept in the original order. Throws when n exceeds the pool. */
export function sampleItems<T>(items: readonly T[], n: number, seed: number): T[] {
  if (n > items.length) {
    throw new Error(`cannot sample ${n} items from a pool of ${items.length}`);
  }
  const rand = mulberry32(seed);
  const idx = items.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [idx[i], idx[j]] = [idx[j]!, idx[i]!];
  }
  return idx
    .slice(0, n)
    .sort((a, b) => a - b)
    .map((i) => items[i]!);
}

export interface BenchArgs {
  adapter: string;
  dataPath?: string;
  seed: number;
  ks: number[];
  limitQueries: number;
  maxDocs: number;
  jsonPath?: string;
  rerank: boolean;
}

const MAX_K = 50; // knowhow_search's wire limit cap
const DEFAULTS = { adapter: "golden-set", seed: 1, ks: [1, 5, 10], limitQueries: 50, maxDocs: 2000 };

function intFlag(flag: string, value: string | undefined, min: number): number {
  if (value === undefined || !/^\d+$/.test(value) || Number(value) < min) {
    throw new Error(`${flag} requires an integer >= ${min}, got ${value === undefined ? "nothing" : `"${value}"`}`);
  }
  return Number(value);
}

export function parseBenchArgs(args: readonly string[]): BenchArgs {
  const parsed: BenchArgs = { ...DEFAULTS, ks: [...DEFAULTS.ks], rerank: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--rerank") {
      parsed.rerank = true;
      continue;
    }
    const value = args[++i];
    switch (flag) {
      case "--adapter":
      case "--data":
      case "--json":
        if (value === undefined) throw new Error(`${flag} requires a value`);
        if (flag === "--adapter") parsed.adapter = value;
        else if (flag === "--data") parsed.dataPath = value;
        else parsed.jsonPath = value;
        break;
      case "--seed":
        parsed.seed = intFlag(flag, value, 0);
        break;
      case "--limit-questions":
        parsed.limitQueries = intFlag(flag, value, 1);
        break;
      case "--max-docs":
        parsed.maxDocs = intFlag(flag, value, 1);
        break;
      case "--k": {
        const ks = (value ?? "").split(",").map((k) => intFlag(flag, k, 1));
        if (ks.some((k) => k > MAX_K) || new Set(ks).size !== ks.length) {
          throw new Error(`--k must be distinct integers in 1..${MAX_K}, got "${value}"`);
        }
        parsed.ks = ks.sort((a, b) => a - b);
        break;
      }
      default:
        throw new Error(
          `unrecognized argument "${flag}" (supported: --adapter, --data, --seed, --k, --limit-questions, --max-docs, --json, --rerank)`,
        );
    }
  }
  return parsed;
}

export interface QueryRecord {
  id: string;
  category?: string;
  rankedDocuments: string[];
  relevant: string[];
  recall: Record<string, number>;
  ndcg: Record<string, number>;
  reciprocalRank: number;
  latencyMs: number;
  responseTokens: number;
}

const mean = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

/** Scores one query's ranked document ids (best first, one entry per document) at every k. Ids here are dataset-native. */
export function scoreQuery(
  q: { id: string; category?: string; relevant: string[] },
  ranked: readonly string[],
  ks: readonly number[],
  latencyMs: number,
  responseTokens: number,
): QueryRecord {
  const relevant = new Set(q.relevant);
  const recall: Record<string, number> = {};
  const ndcg: Record<string, number> = {};
  for (const k of ks) {
    recall[String(k)] = recallAtK(ranked, relevant, k);
    ndcg[String(k)] = ndcgAtK(ranked, relevant, k);
  }
  return {
    id: q.id,
    ...(q.category !== undefined ? { category: q.category } : {}),
    rankedDocuments: [...ranked],
    relevant: q.relevant,
    recall,
    ndcg,
    reciprocalRank: reciprocalRank(ranked, relevant),
    latencyMs,
    responseTokens,
  };
}

export function aggregate(records: readonly QueryRecord[], ks: readonly number[]) {
  if (records.length === 0) {
    throw new Error("no queries were evaluated; refusing to report means over zero queries");
  }
  const latencies = records.map((r) => r.latencyMs);
  const tokens = records.map((r) => r.responseTokens);
  return {
    recallAtK: Object.fromEntries(ks.map((k) => [String(k), mean(records.map((r) => r.recall[String(k)]!))])),
    ndcgAtK: Object.fromEntries(ks.map((k) => [String(k), mean(records.map((r) => r.ndcg[String(k)]!))])),
    mrr: mean(records.map((r) => r.reciprocalRank)),
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    responseTokens: { mean: mean(tokens), total: tokens.reduce((a, b) => a + b, 0) },
  };
}

/** No tenancy/indexing purge port exists (and architecture rules forbid cross-module SQL), so a run's tenant and documents stay behind. */
export const benchCleanupNote = (tenantKey: string): string =>
  `bench: tenant "${tenantKey}" and its ingested documents were left in ${process.env.POSTGRES_DB ?? "the test database"}; no purge port exists, so reset that database afterwards (e.g. recreate knowhow_test and re-run migrations).`;
