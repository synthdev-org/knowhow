// Skips low-value structured-data files from indexing (README.md "Known
// gap: the connector has no include/exclude/path-filtering knob" — this is
// the first, deliberately narrow slice of that: a size cap on a curated set
// of "data" extensions, plus an always-exclude list for machine-generated
// lockfiles). Judgment call: small files in these extensions are usually
// curated reference data worth indexing (a glossary, an error-code mapping,
// a feature-flag config) while large ones are usually generated dumps,
// exports, or test fixtures with no narrative content — size is a cheap,
// effective proxy for that distinction without inspecting file content.
// Source code, docs, and markdown are never subject to this cap regardless
// of size; a large hand-authored file is a different problem than a large
// data dump.

/** 512 KB — chosen to comfortably fit real reference data (glossaries,
 *  mappings, small config/lookup tables) while excluding generated
 *  dumps/exports/fixtures, which tend to be multiple megabytes. */
export const MAX_DATA_FILE_SIZE_BYTES = 512 * 1024;

/** Extensions where "small = curated reference data, large = generated
 *  dump/export/fixture" reliably holds. */
const SIZE_CAPPED_DATA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".ndjson",
  ".yaml",
  ".yml",
  ".xml",
  ".sql",
  ".parquet",
  ".avro",
  ".orc",
]);

/** Machine-generated manifests with zero narrative content at ANY size —
 *  matched by exact basename, not gated by the size cap above. */
const ALWAYS_EXCLUDED_BASENAMES: ReadonlySet<string> = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "composer.lock",
  "Gemfile.lock",
  "poetry.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "go.sum",
]);

function basename(path: string): string {
  const slashIndex = path.lastIndexOf("/");
  return slashIndex === -1 ? path : path.slice(slashIndex + 1);
}

function extension(path: string): string {
  const base = basename(path);
  const dotIndex = base.lastIndexOf(".");
  return dotIndex === -1 ? "" : base.slice(dotIndex).toLowerCase();
}

/** Why {@link shouldSkipDataFile} excluded a path — `"lockfile"` for an
 *  always-excluded basename match, `"size_cap"` for a size-capped data
 *  extension over {@link MAX_DATA_FILE_SIZE_BYTES}, or `null` when the file
 *  isn't skipped at all. Split out from the boolean predicate below so a
 *  caller that wants to label a skip (e.g. for a metric) doesn't have to
 *  re-derive which branch matched by duplicating this module's logic. */
export function dataFileSkipReason(path: string, contentByteLength: number): "lockfile" | "size_cap" | null {
  if (ALWAYS_EXCLUDED_BASENAMES.has(basename(path))) {
    return "lockfile";
  }
  if (SIZE_CAPPED_DATA_EXTENSIONS.has(extension(path)) && contentByteLength > MAX_DATA_FILE_SIZE_BYTES) {
    return "size_cap";
  }
  return null;
}

/** `true` when `path` should be excluded from indexing — either an
 *  always-excluded lockfile basename, or a size-capped data extension whose
 *  content exceeds {@link MAX_DATA_FILE_SIZE_BYTES}. `contentByteLength`
 *  must be a UTF-8 byte count (`Buffer.byteLength(content, "utf8")`), not a
 *  UTF-16 code-unit count (`string.length`), to match what the size cap is
 *  actually bounding. */
export function shouldSkipDataFile(path: string, contentByteLength: number): boolean {
  return dataFileSkipReason(path, contentByteLength) !== null;
}
