import { describe, expect, it } from "vitest";
import { scoreSource, type LabelledDoc, type Out } from "./entity-gate-eval.js";

const docs = (n: number): LabelledDoc[] =>
  Array.from({ length: n }, (_, i) => ({ id: `d${i}`, source: "s", sha256: "x", entities: ["a", "b", "c", "d"], links: [] }));
const runs = (n: number, o: Out) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i}`, o]));
const llm: Out = { entities: ["a", "b", "c", "d"], links: [], llmCalls: 2 };

describe("entity gate scorer", () => {
  it("passes when recall >= 70% of LLM, precision not lower, calls down >= 50%", () => {
    const r = scoreSource("s", docs(20), { llm: runs(20, llm), deterministic: runs(20, { entities: ["a", "b", "c"], links: [], llmCalls: 0 }) });
    expect(r.verdict).toBe("PASS");
  });
  it("fails on low recall, lower precision, small call cut, and a short sample", () => {
    const base = { llm: runs(20, llm) };
    expect(scoreSource("s", docs(20), { ...base, deterministic: runs(20, { entities: ["a"], links: [], llmCalls: 0 }) }).verdict).toBe("FAIL");
    expect(scoreSource("s", docs(20), { ...base, deterministic: runs(20, { entities: ["a", "b", "c", "x", "y", "z"], links: [], llmCalls: 0 }) }).reasons.join()).toMatch(/precision/);
    expect(scoreSource("s", docs(20), { ...base, deterministic: runs(20, { ...llm, llmCalls: 2 }) }).reasons.join()).toMatch(/call reduction/);
    expect(scoreSource("s", docs(5), { llm: runs(5, llm), deterministic: runs(5, llm) }).reasons.join()).toMatch(/sample has 5/);
  });
  it("rejects a run missing a doc", () => {
    expect(() => scoreSource("s", docs(2), { llm: runs(1, llm), deterministic: runs(2, llm) })).toThrow(/no output/);
  });
});
