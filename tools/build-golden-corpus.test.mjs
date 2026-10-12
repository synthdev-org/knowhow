// Unit tests for tools/build-golden-corpus.mjs — the deterministic generator
// for tools/fixtures/golden-set-corpus.json (docs/plans/plan-workstream-2.md
// Phase 3, "Real-content corpus + 100+ labeled queries"; the query-labeling
// half is a separate deliverable and is NOT exercised here).
//
// Picked up by `pnpm run test:unit` via vitest.config.ts's
// "tools/**/*.test.mjs" include glob; importing the generator does NOT write
// anything (its isMain guard mirrors tools/build-bundle.mjs's).
//
// The contract under test (plan-workstream-2.md Assumptions + Phase 3 Tests):
//   - --check passes on the checked-in fixture — i.e. regenerating from the
//     current tree is a byte-level no-op, so a docs edit can never change
//     CI's retrieval inputs without an explicit, reviewable regeneration
//     commit (this test failing is the signal to run
//     `node tools/build-golden-corpus.mjs` and commit the diff);
//   - every sourceID matches the harness's marker alphabet [a-z0-9-]+
//     (golden-set-search-eval.ts MARKER_PATTERN) and is unique — a violated
//     ID would append a marker the eval can never match, silently scoring 0
//     on every query forever;
//   - every document has non-empty content, nothing is truncated (the
//     chunker owns sizing at seed time), and no document carries a
//     [[DOC:...]] marker (the harness appends them at seed time);
//   - the corpus clears the plan's >=60 real-content document floor;
//   - generation is deterministic: two builds in the same process serialize
//     identically (the plan's "regenerate on an unchanged tree" check,
//     exercised in-memory; the cross-run byte check is --check's own job,
//     covered against the real checked-in file by the first test).
import { describe, it, expect } from "vitest";

import {
  ASSERTED_AT_MAX_DAYS_AGO,
  ASSERTED_AT_MIN_DAYS_AGO,
  CONTEXT_DEFAULTS_TEMPLATE,
  CORPUS_SOURCE,
  HARD_TOTAL_CONTENT_BUDGET_CHARS,
  MARKER_PATTERN,
  MIN_DOCUMENTS,
  SOURCE_ID_PATTERN,
  buildCorpus,
  buildUnitsForFile,
  checkCheckedInFixture,
  compareCorpusTexts,
  daysAgoForKey,
  deriveSourceIdBase,
  serializeCorpus,
  slugify,
  splitMarkdownIntoSegments,
} from "./build-golden-corpus.mjs";

/** One in-memory build of the real corpus — every assertion below runs
 * against the same generated shape the CLI writes to the checked-in fixture. */
function build() {
  return buildCorpus();
}

describe("build-golden-corpus --check", () => {
  it("passes on the checked-in fixture (regeneration from the current tree is a no-op)", () => {
    const result = checkCheckedInFixture();
    expect(result.ok).toBe(true);
  });

  it("fails with a diff summary when the checked-in file is stale", () => {
    const { corpus } = build();
    const stale = JSON.parse(serializeCorpus(corpus));
    stale.documents[0].content = `${stale.documents[0].content} (edited after generation)`;
    // Only readOutput is stubbed — the corpus itself is rebuilt from the real
    // tree, exactly as the CLI's --check does.
    const result = checkCheckedInFixture({ readOutput: () => serializeCorpus(stale) });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("DIFFERS");
    expect(result.message).toContain("changed:");
  });

  it("fails with a regeneration hint when the checked-in file does not exist", () => {
    const result = checkCheckedInFixture({
      readOutput: () => {
        throw new Error("ENOENT");
      },
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("does not exist");
  });

  it("reports byte-level formatting drift as a failure even when the JSON parses equal", () => {
    const { corpus } = build();
    const compact = JSON.stringify(corpus); // same value, different bytes
    const comparison = compareCorpusTexts(serializeCorpus(corpus), `${compact}\n`);
    expect(comparison.identical).toBe(false);
  });
});

describe("build-golden-corpus document invariants", () => {
  const { corpus, totalContentChars } = build();

  it("clears the plan's >=60 real-content document floor", () => {
    expect(corpus.documents.length).toBeGreaterThanOrEqual(MIN_DOCUMENTS);
  });

  it("keeps every document's content non-empty (never truncated to nothing)", () => {
    for (const doc of corpus.documents) {
      expect(doc.content.trim().length).toBeGreaterThan(0);
      expect(typeof doc.title).toBe("string");
      expect(doc.title.trim().length).toBeGreaterThan(0);
    }
  });

  it("keeps every sourceID in the harness marker alphabet and unique", () => {
    const ids = corpus.documents.map((d) => d.sourceID);
    for (const id of ids) {
      expect(id).toMatch(SOURCE_ID_PATTERN);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("carries no [[DOC:...]] markers — the harness appends them at seed time", () => {
    for (const doc of corpus.documents) {
      expect(MARKER_PATTERN.test(doc.content)).toBe(false);
    }
  });

  it("spreads assertedAtDaysAgo deterministically over the 1..400-day window", () => {
    const ages = corpus.documents.map((d) => d.assertedAtDaysAgo);
    for (const age of ages) {
      expect(Number.isInteger(age)).toBe(true);
      expect(age).toBeGreaterThanOrEqual(ASSERTED_AT_MIN_DAYS_AGO);
      expect(age).toBeLessThanOrEqual(ASSERTED_AT_MAX_DAYS_AGO);
    }
    // Real temporal structure: not everything the same age (81 distinct ages
    // in the current corpus; a degenerate all-equal spread would make the
    // temporal stratum's queries meaningless).
    expect(new Set(ages).size).toBeGreaterThan(10);
  });

  it("stays under the hard total-content budget", () => {
    expect(totalContentChars).toBeLessThanOrEqual(HARD_TOTAL_CONTENT_BUDGET_CHARS);
    const summed = corpus.documents.reduce((total, doc) => total + doc.content.length, 0);
    expect(summed).toBe(totalContentChars);
  });

  it("copies the legacy fixture's contextDefaultsTemplate verbatim", () => {
    expect(corpus.contextDefaultsTemplate).toEqual(CONTEXT_DEFAULTS_TEMPLATE);
    expect(corpus.source).toBe(CORPUS_SOURCE);
  });

  it("is deterministic: two builds serialize identically", () => {
    const first = build();
    const second = build();
    expect(serializeCorpus(second.corpus)).toBe(serializeCorpus(first.corpus));
  });
});

describe("build-golden-corpus slicing and slugging", () => {
  it("slugifies into the [a-z0-9-]+ alphabet", () => {
    expect(slugify("Search — Technical PRD")).toBe("search-technical-prd");
    expect(slugify("  Already-slug-like_2026! ")).toBe("already-slug-like-2026");
    expect(slugify("***")).toBe("");
  });

  it("derives sourceID bases from repo-relative paths", () => {
    expect(deriveSourceIdBase("docs/specs/spec-search.md")).toBe("specs-spec-search");
    expect(deriveSourceIdBase("docs/adr/0008-indexing-scoped-llm-provider.md")).toBe(
      "adr-0008-indexing-scoped-llm-provider",
    );
    expect(deriveSourceIdBase("packages/search/src/domain/ranking-policy.ts")).toBe(
      "search-domain-ranking-policy",
    );
    expect(deriveSourceIdBase("docs/roadmap.md")).toBe("roadmap");
  });

  it("splits at column-0 '## ' headings only, never inside code fences", () => {
    // Section bodies sit above MIN_SEGMENT_CHARS so the merge pass leaves all
    // three segments intact (the real generator only splits files > 12K
    // chars, whose sections clear the threshold).
    const content = [
      "# Title",
      "",
      "Preamble paragraph. " + "a".repeat(650),
      "",
      "## Section A",
      "",
      "```markdown",
      "## not a heading — inside a fence",
      "```",
      "",
      "b".repeat(650),
      "",
      "## Section B",
      "",
      "c".repeat(650),
      "",
    ].join("\n");
    const segments = splitMarkdownIntoSegments(content);
    expect(segments.map((s) => s.heading)).toEqual([null, "Section A", "Section B"]);
    // Byte-exact contiguous slices: the segments, concatenated, reproduce the
    // input (offset-based slicing — the split/join idiom loses the newline
    // before every heading).
    expect(segments.map((s) => s.content).join("")).toBe(content);
    expect(segments[1].content).toContain("## Section A");
    expect(segments[1].content).toContain("## not a heading");
  });

  it("merges too-short segments into a neighbor so no junk-length documents are emitted", () => {
    const content = [
      "# T",
      "",
      "tiny",
      "",
      "## Real section",
      "",
      "x".repeat(1200),
      "",
    ].join("\n");
    const segments = splitMarkdownIntoSegments(content);
    expect(segments).toHaveLength(1);
    // The tiny preamble merged FORWARD into the section, so the merged
    // segment's own first line is the H1 — heading null, but the content is
    // the contiguous "preamble + section" slice.
    expect(segments[0].heading).toBe(null);
    expect(segments[0].content).toContain("tiny");
    expect(segments[0].content).toContain("## Real section");
  });

  it("treats source files and small prose files as one whole-file unit, larger prose as sections", () => {
    const sourceUnit = buildUnitsForFile("packages/search/src/domain/ranking-policy.ts", "export const x = 1;\n");
    expect(sourceUnit).toHaveLength(1);
    expect(sourceUnit[0].title).toBe("packages/search/src/domain/ranking-policy.ts");
    const prose = buildUnitsForFile("docs/x/small.md", ["# Small", "", "Short body."].join("\n"));
    expect(prose).toHaveLength(1);
    expect(prose[0].title).toBe("Small");
    const sectioned = buildUnitsForFile(
      "docs/x/big.md",
      ["# Big", "", "p".repeat(20000), "", "## One", "", "q".repeat(20000)].join("\n"),
    );
    expect(sectioned.length).toBeGreaterThan(1);
    expect(sectioned[1].title).toBe("Big — One");
  });
});

describe("build-golden-corpus failure modes", () => {
  it("throws loudly when a PRIORITY-listed file is missing from the tree", () => {
    expect(() => buildCorpus({ priority: ["docs/does-not-exist.md"], readFile: () => {
      throw new Error("ENOENT");
    } })).toThrow(/PRIORITY-listed file/);
  });

  it("refuses source content that already matches the harness's marker pattern", () => {
    expect(() =>
      buildCorpus({
        priority: ["docs/marked.md"],
        readFile: () => "Some text [[DOC:pricing-fresh]] already marked.",
      }),
    ).toThrow(/MARKER_PATTERN/);
  });

  it("derives stable assertion ages from the document key", () => {
    expect(daysAgoForKey("docs/specs/spec-search.md")).toBe(daysAgoForKey("docs/specs/spec-search.md"));
    expect(daysAgoForKey("docs/specs/spec-search.md")).not.toBe(
      daysAgoForKey("docs/specs/spec-search.md#ranking-model"),
    );
  });
});
