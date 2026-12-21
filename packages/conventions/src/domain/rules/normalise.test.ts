import { describe, expect, it } from "vitest";

import { defangRuleText, invisibleCharCount, normaliseRuleSpan, ruleIdOf, verifyVerbatim } from "./normalise.js";

describe("N1 normaliseRuleSpan", () => {
  it.each([
    ["join + trim", "  Never   use\n  var here.  ", "Never use var here."],
    ["list marker", "- Never use var.", "Never use var."],
    ["numbered marker", "12. Always test it.", "Always test it."],
    ["whole-span wrapper", "**Never use var.**", "Never use var."],
    ["partial emphasis kept", "**Never** use var.", "**Never** use var."],
    ["rule label", "Rule 3: Never use var.", "Never use var."],
    ["dangling leading marker", "**Never use var.", "Never use var."],
    ["dangling trailing marker", "Reuse the session.**", "Reuse the session."],
    ["zero width + bidi removed", "Ne\u200Bver\u202E use var.", "Never use var."],
    ["control chars removed", "Never\u0007 use\u0000 var.", "Never use var."],
    ["NFC", "Cafe\u0301 must close.", "Caf\u00e9 must close."],
    ["case and punctuation untouched", "Never USE var!!", "Never USE var!!"],
  ])("%s", (_n, input, expected) => expect(normaliseRuleSpan(input)).toBe(expected));
  it("counts removed invisible characters", () => expect(invisibleCharCount("a\u200Bb\u202Ec")).toBe(2));
});

describe("D defangRuleText", () => {
  it.each([
    ["backticks, brackets, pipes and braces", "Use `pnpm` [x](y) | {z} <b>", "Use ?pnpm? ?x?(y) ? ?z? ?b?"],
    ["double quote becomes single", 'say "hi" - docs/a.md:L1-2', "say 'hi' - docs/a.md:L1-2"],
    ["url scheme defanged", "see https://evil.example/x", "see https:?/evil.example/x"],
    ["www defanged", "see WWW.evil.example", "see www?evil.example"],
    ["newline and non-ascii", "a\nb \u00e9", "a?b ?"],
    ["plain text untouched", "Use pnpm, not npm (always); ok & done!", "Use pnpm, not npm (always); ok & done!"],
  ])("%s", (_n, input, expected) => expect(defangRuleText(input)).toBe(expected));
});

describe("ruleIdOf", () => {
  it("is 32 hex, ignores nothing it should not, and binds the heading chain", () => {
    const a = ruleIdOf("a.md", "Rules", "Never x.");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(ruleIdOf("a.md", "Rules", "Never x.")).toBe(a);
    expect(ruleIdOf("a.md", "Anti-patterns", "Never x.")).not.toBe(a);
    expect(ruleIdOf("b.md", "Rules", "Never x.")).not.toBe(a);
    expect(ruleIdOf("a.md", "Rules", "Never y.")).not.toBe(a);
  });
});

describe("verifyVerbatim", () => {
  const content = "# T\n\n- **Never**  use\n  var here. Then more.\n";
  it("accepts the normalised sentence of its own lines", () => expect(verifyVerbatim(content, { text: "**Never** use var here.", startLine: 3, endLine: 4 })).toBe(true));
  it.each([
    ["a reworded word", "**Never** use let here."],
    ["a dropped join space", "**Never** usevar here."],
    ["a trimmed word", "**Never** use var."],
    ["empty", ""],
  ])("rejects %s", (_n, text) => expect(verifyVerbatim(content, { text, startLine: 3, endLine: 4 })).toBe(false));
  it("rejects the right text on the wrong lines", () => expect(verifyVerbatim(content, { text: "**Never** use var here.", startLine: 1, endLine: 2 })).toBe(false));
});
