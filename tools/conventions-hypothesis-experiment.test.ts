import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { syntheticCorpus } from "../packages/conventions/src/testing/hypothesis-repo.js";
import { checkoutReader, extractJsonText, feihoaProposer, generatedAddendumSections, listCheckoutFiles, runSpike, SPIKE_CASES, enumerateHypotheses } from "./conventions-hypothesis-experiment.js";

const ADDENDUM = join(import.meta.dirname, "../packages/conventions/test-fixtures/m2-rubrics/rubric-v3-addendum.md");
/** The freeze: change the addendum (or anything it restates) and this fails until a new dated decision records a new file. */
const FROZEN_ADDENDUM_SHA256 = "aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4";

describe("rubric v3 addendum", () => {
  const text = readFileSync(ADDENDUM, "utf8");
  it("restates the code exactly: the generated sections equal the frozen file's", () => {
    const between = text.split("<!-- BEGIN GENERATED (tools/conventions-hypothesis-experiment.ts addendum) -->\n")[1]!.split("<!-- END GENERATED -->")[0]!;
    expect(between).toBe(generatedAddendumSections());
  });
  it("is frozen", () => {
    expect(createHash("sha256").update(text).digest("hex")).toBe(FROZEN_ADDENDUM_SHA256);
  });
});

describe("extractJsonText", () => {
  it.each([
    ['{"hypotheses":[]}', '{"hypotheses":[]}'],
    ['<think>maybe {"a":1}</think>\n{"hypotheses":[]}', '{"hypotheses":[]}'],
    ['```json\n{"hypotheses":[]}\n```', '{"hypotheses":[]}'],
    ["Sure! here: {}", "Sure! here: {}"], // prose is not repaired: the strict parser rejects it
  ])("%j", (input, out) => expect(extractJsonText(input)).toBe(out));
});

describe("feihoaProposer", () => {
  it("refuses to run without a key, without a network call", () => {
    expect(() => feihoaProposer({})).toThrow(/FEIHOA_API_KEY/);
  });
});

describe("a checkout on disk as a container", () => {
  it("lists tracked and untracked files, skips dependencies, build output, lockfiles and excluded paths, and reads content in batches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conv-exp-"));
    try {
      execFileSync("git", ["init", "-q", dir]);
      for (const [p, c] of [["src/a.ts", "export const a = 1;"], ["docs/x.md", "# x"], ["node_modules/m/i.js", "x"], ["dist/o.js", "x"], ["pnpm-lock.yaml", "x"], ["img.png", "x"], ["b/c.py", "x = 1"]] as const) {
        mkdirSync(join(dir, p, ".."), { recursive: true });
        writeFileSync(join(dir, p), c);
      }
      expect(listCheckoutFiles(dir, [/^docs\//])).toEqual(["b/c.py", "src/a.ts"]);
      const reader = checkoutReader(dir, []);
      const meta = await reader.readMetadata({ tenantId: "t", repo: "r", branch: "b", excludePathRegexes: [] }, 100);
      expect(meta.files.map((f) => [f.path, f.language])).toEqual([["b/c.py", "python"], ["docs/x.md", "markdown"], ["src/a.ts", "typescript"]]);
      const batch = await reader.readContentBatch({ tenantId: "t", repo: "r", branch: "b", excludePathRegexes: [] }, ["src/a.ts"], 1000);
      expect(batch.files).toEqual([{ sourceID: "src/a.ts", content: "export const a = 1;" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the model-free feasibility spike", () => {
  it("covers exactly the rules the pre-registered gate names (1, 3, 4, 5, 8, 10) and reports kept and measurable rules separately", () => {
    expect([...new Set(SPIKE_CASES.map((c) => c.rule))].sort((a, b) => a - b)).toEqual([1, 3, 4, 5, 8, 10]);
    const r = runSpike(syntheticCorpus(), 6);
    expect(r.rows).toHaveLength(SPIKE_CASES.length);
    expect(r.rulesMeasurable).toEqual(expect.arrayContaining([3, 4, 5]));
    expect(r.rulesKept.every((k) => r.rulesMeasurable.includes(k))).toBe(true);
  });
  it("enumerates every expressible hypothesis and accounts for each one by a gate reason", () => {
    const e = enumerateHypotheses(syntheticCorpus(), [], 6);
    expect(Object.values(e.reasons).reduce((a, b) => a + b, 0)).toBe(e.enumerated);
    expect(e.kept.length).toBe(e.reasons.kept ?? 0);
  });
});
