import { describe, expect, it } from "vitest";

import { reverifyRule, reverifyRules } from "./freshness.js";

const rule = (text: string, startLine: number, endLine = startLine) => ({ path: "CONTRIBUTING.md", text, startLine, endLine });
const doc = (...lines: string[]): string => lines.join("\n");

describe("reverifyRule (R25)", () => {
  const q = "Never import adapters from the domain layer.";
  it.each([
    ["still at the cited line", doc("# T", "", `- ${q}`), 3, 3],
    ["list marker and emphasis are normalised away", doc("# T", "", `* **${q}**`), 3, 3],
    ["moved down by an edit above it", doc("# T", "new line", "another", "", `- ${q}`), 3, 5],
    ["moved up", doc(`- ${q}`, "tail"), 5, 1],
    ["a two-line span relocated", doc("x", "y", "z", "Never import adapters from", "the domain layer."), 1, 4],
  ])("fresh: %s", (_n, content, cited, now) => {
    const lines = _n.includes("two-line") ? 2 : 1;
    expect(reverifyRule(rule(_n.includes("two-line") ? "Never import adapters from the domain layer." : q, cited, cited + lines - 1), content)).toEqual({ state: "fresh", startLine: now, endLine: now + lines - 1 });
  });
  it.each([
    ["the sentence was edited", doc("# T", "", "- Never import adapters from the app layer."), 3],
    ["the sentence was deleted", doc("# T", ""), 3],
    ["the file is gone", undefined, 3],
    ["an empty quote", doc("# T"), 1],
  ])("stale: %s", (_n, content, cited) => {
    expect(reverifyRule(rule(_n === "an empty quote" ? "" : q, cited), content as string | undefined)).toEqual({ state: "stale" });
  });
  it("the nearest copy wins when the sentence appears twice", () => {
    const content = doc(`- ${q}`, "a", "b", "c", "d", "e", `- ${q}`);
    expect(reverifyRule(rule(q, 6), content)).toEqual({ state: "fresh", startLine: 7, endLine: 7 });
  });
  it("a span longer than the span cap is stale rather than scanned", () => {
    expect(reverifyRule(rule(q, 1, 9), doc("x"))).toEqual({ state: "stale" });
  });
});

describe("reverifyRules", () => {
  it("splits fresh from stale, relocates, and keeps every other field", () => {
    const rules = [
      { ...rule("Always run lint.", 2), ruleId: "a" },
      { ...rule("Always run tests.", 3), ruleId: "b" },
    ];
    const r = reverifyRules(rules, () => doc("intro", "", "x", "- Always run lint."));
    expect(r.fresh).toEqual([{ ...rules[0]!, startLine: 4, endLine: 4 }]);
    expect(r.stale).toEqual([rules[1]]);
  });
});
