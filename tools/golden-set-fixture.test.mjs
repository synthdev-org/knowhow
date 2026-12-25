// Consistency test for the checked-in golden-set FIXTURE files themselves —
// docs/plans/plan-workstream-2.md Phase 3 Tests: "a tiny assertion that every
// query's `relevant` set resolves to corpus `sourceID`s (dangling labels are
// the classic silent fixture rot — a typo'd id makes recall@10 read as 0
// forever)". This assertion is what catches the rot the corpus regeneration
// rule (build-golden-corpus.test.mjs's --check test) cannot: a doc removed or
// renamed in the corpus leaves its queriers' labels dangling even when the
// corpus itself is perfectly in sync with the tree.
//
// Picked up by `pnpm run test:unit` via vitest.config.ts's
// "tools/**/*.test.mjs" include glob; reads the checked-in fixtures only,
// writes nothing. Both shipped fixture forms are covered:
//   - tools/fixtures/golden-set.json — the legacy single-file fixture (corpus
//     + queries in one file, queries labeled against its own corpus);
//   - tools/fixtures/golden-set-corpus.json + tools/fixtures/golden-set-
//     queries.json — the Phase 3 real-content pair passed via --corpus/--queries.
// It also checks the pair's Phase 3 labeling-adjudication record (plan
// labeling protocol: "record the adjudication pass (query count inspected,
// labels changed) in the JSON artifact's environment record") — the record
// must exist and its "queries inspected" count must match the fixture it
// describes, so the harness's environment record can never carry a stale
// adjudication claim. The legacy fixture predates the protocol and is
// asserted to carry none (the harness omits the record for it).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(CURRENT_DIR, "fixtures");

const legacy = JSON.parse(readFileSync(path.join(FIXTURES_DIR, "golden-set.json"), "utf-8"));
const corpusFile = JSON.parse(readFileSync(path.join(FIXTURES_DIR, "golden-set-corpus.json"), "utf-8"));
const queriesFile = JSON.parse(readFileSync(path.join(FIXTURES_DIR, "golden-set-queries.json"), "utf-8"));

/** Every `relevant` label across `queries` must name a sourceID in `docs` —
 * returns the dangling [queryId, label] pairs (empty = every label resolves). */
function danglingLabels(queries, docs) {
  const ids = new Set(docs.map((d) => d.sourceID));
  const dangling = [];
  for (const query of queries) {
    for (const label of query.relevant ?? []) {
      if (!ids.has(label)) {
        dangling.push([query.id, label]);
      }
    }
  }
  return dangling;
}

describe("golden-set fixture label resolution (plan-workstream-2.md Phase 3 Tests)", () => {
  it("resolves every legacy-fixture query label against the legacy fixture's own corpus", () => {
    expect(danglingLabels(legacy.queries, legacy.corpus)).toEqual([]);
  });

  it("resolves every queries-file label against the corpus file (the --corpus/--queries pair)", () => {
    expect(danglingLabels(queriesFile.queries, corpusFile.documents)).toEqual([]);
  });

  it("gives every queries-file query at least one relevant label or an explicit unanswerable note", () => {
    // The Phase 3 strata have no empty-relevant members today; a query that
    // loses its last label to a corpus change must be re-adjudicated or
    // explicitly marked unanswerable (the plan's optional unanswerable
    // stratum), never silently left labeling a vanished doc.
    for (const query of queriesFile.queries) {
      const relevant = query.relevant ?? [];
      if (relevant.length === 0) {
        expect(query.note, `query ${query.id} has no relevant labels and no unanswerable note`).toMatch(
          /unanswerable/i,
        );
      }
    }
  });
});

describe("golden-set unanswerable slice (plan-rag-gaps-2026-12.md Phase 4a, INV-E1)", () => {
  const unanswerable = queriesFile.queries.filter((query) => query.category === "unanswerable");

  it("has at least 20 unanswerable queries, each with an empty relevant set and an unanswerable note", () => {
    expect(unanswerable.length).toBeGreaterThanOrEqual(20);
    for (const query of unanswerable) {
      expect(query.relevant, `query ${query.id}`).toEqual([]);
      expect(query.note, `query ${query.id}`).toMatch(/unanswerable/i);
    }
  });

  it("keeps every answerable query labelled: only the unanswerable category may have an empty relevant set", () => {
    for (const query of queriesFile.queries.filter((q) => q.category !== "unanswerable")) {
      expect((query.relevant ?? []).length, `query ${query.id}`).toBeGreaterThan(0);
    }
  });

  it("uses unique ids", () => {
    const ids = queriesFile.queries.map((query) => query.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("golden-set queries fixture labeling-adjudication record (plan Phase 3)", () => {
  it("carries the adjudication record the harness copies into the --json environment", () => {
    expect(queriesFile.adjudication).toBeDefined();
    expect(Object.keys(queriesFile.adjudication).sort()).toEqual(["labelsChanged", "queriesInspected"]);
    expect(queriesFile.adjudication.queriesInspected).toBe(queriesFile.queries.length);
    expect(Number.isInteger(queriesFile.adjudication.labelsChanged)).toBe(true);
    expect(queriesFile.adjudication.labelsChanged).toBeGreaterThanOrEqual(0);
  });

  it("carries no adjudication record in the legacy fixture (predates the protocol)", () => {
    expect(legacy.adjudication).toBeUndefined();
  });
});
