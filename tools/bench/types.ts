// Retrieval benchmark harness (`just bench`): the dataset-adapter contract. Standalone tooling, like
// tools/golden-set-search-eval.ts (architecture rule 14 governs module surfaces, not eval scripts).

export interface BenchDocument {
  /** Dataset-native id; queries refer to documents by it. */
  id: string;
  title: string;
  /** Marker-free text: the runner appends its own judgment marker. */
  content: string;
}

export interface BenchQuery {
  id: string;
  query: string;
  /** Ids of the documents that answer the query (dataset-native ids). */
  relevant: string[];
  category?: string;
}

export interface BenchDataset {
  name: string;
  license: string;
  /** Where the data came from, for the report. */
  source: string;
  documents: BenchDocument[];
  queries: BenchQuery[];
  /** Counts of things the adapter dropped on purpose (e.g. abstention questions), never silent. */
  skipped: Record<string, number>;
}

export interface LoadOptions {
  dataPath?: string;
  seed: number;
  /** Seeded subsample size; the adapter must fail loudly rather than truncate silently when it cannot honour it. */
  limitQueries: number;
}

export interface DatasetAdapter {
  name: string;
  load(options: LoadOptions): Promise<BenchDataset> | BenchDataset;
}
