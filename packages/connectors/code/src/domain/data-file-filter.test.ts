import { describe, expect, it } from "vitest";

import { dataFileSkipReason, MAX_DATA_FILE_SIZE_BYTES, shouldSkipDataFile } from "./data-file-filter.js";

describe("shouldSkipDataFile", () => {
  it("keeps a small data file well under the size cap", () => {
    expect(shouldSkipDataFile("config/error-codes.json", 4_096)).toBe(false);
  });

  it("skips a data file over the size cap", () => {
    expect(shouldSkipDataFile("it-tests-by-duration.csv", 2_770_448)).toBe(true);
  });

  it("keeps a data file exactly at the size cap boundary (only strictly-over is skipped)", () => {
    expect(shouldSkipDataFile("data/glossary.yaml", MAX_DATA_FILE_SIZE_BYTES)).toBe(false);
  });

  it("skips a data file one byte over the size cap boundary", () => {
    expect(shouldSkipDataFile("data/glossary.yaml", MAX_DATA_FILE_SIZE_BYTES + 1)).toBe(true);
  });

  it.each([".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".yaml", ".yml", ".xml", ".sql", ".parquet", ".avro", ".orc"])(
    "applies the size cap to %s files",
    (ext) => {
      expect(shouldSkipDataFile(`fixtures/dump${ext}`, MAX_DATA_FILE_SIZE_BYTES + 1)).toBe(true);
    },
  );

  it("matches extensions case-insensitively", () => {
    expect(shouldSkipDataFile("EXPORT.CSV", MAX_DATA_FILE_SIZE_BYTES + 1)).toBe(true);
  });

  it("never skips source code or docs, no matter how large — a large hand-authored file is a different problem than a data dump", () => {
    expect(shouldSkipDataFile("tests/it/Api/v5/Bookings/CancellationsWithWalletTest.php", 872_669)).toBe(false);
    expect(shouldSkipDataFile("docs/architecture.md", 5_000_000)).toBe(false);
  });

  it.each(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "composer.lock", "Gemfile.lock", "poetry.lock", "Pipfile.lock", "Cargo.lock", "go.sum"])(
    "always skips %s regardless of size — machine-generated, zero narrative content at any size",
    (basename) => {
      expect(shouldSkipDataFile(basename, 10)).toBe(true);
      expect(shouldSkipDataFile(`nested/dir/${basename}`, 10)).toBe(true);
    },
  );

  it("does not treat a file merely named like a lockfile in a different casing as an always-excluded basename (exact match only)", () => {
    // Deliberately strict: avoids accidentally excluding an unrelated file
    // that happens to share a substring, rather than guessing at intent.
    expect(shouldSkipDataFile("PACKAGE-LOCK.JSON", MAX_DATA_FILE_SIZE_BYTES + 1)).toBe(true); // still caught by the .json size cap
    expect(shouldSkipDataFile("PACKAGE-LOCK.JSON", 10)).toBe(false); // not the always-excluded basename, and under the size cap
  });

  it("treats a file with no extension as never subject to the size cap", () => {
    expect(shouldSkipDataFile("Dockerfile", 5_000_000)).toBe(false);
  });
});

describe("dataFileSkipReason", () => {
  it("returns null for a file that isn't skipped", () => {
    expect(dataFileSkipReason("config/error-codes.json", 4_096)).toBeNull();
  });

  it("returns \"lockfile\" for an always-excluded basename, regardless of size", () => {
    expect(dataFileSkipReason("package-lock.json", 10)).toBe("lockfile");
  });

  it("returns \"size_cap\" for a size-capped data extension over the cap", () => {
    expect(dataFileSkipReason("it-tests-by-duration.csv", 2_770_448)).toBe("size_cap");
  });

  it("agrees with shouldSkipDataFile on whether a file is skipped, for every reason", () => {
    expect(dataFileSkipReason("package-lock.json", 10) !== null).toBe(shouldSkipDataFile("package-lock.json", 10));
    expect(dataFileSkipReason("data/glossary.yaml", MAX_DATA_FILE_SIZE_BYTES + 1) !== null).toBe(
      shouldSkipDataFile("data/glossary.yaml", MAX_DATA_FILE_SIZE_BYTES + 1),
    );
    expect(dataFileSkipReason("docs/architecture.md", 5_000_000) !== null).toBe(
      shouldSkipDataFile("docs/architecture.md", 5_000_000),
    );
  });
});
