// Guard (review pass 5 D): accounts/app keeps its own container-key normalisation (rule 14 forbids a runtime
// import of indexing/), so pin it to indexing's normalizeContainerKey here, where both barrels are visible.
import { normalizeIndexingPolicyContainerKey } from "@knowhow/accounts";
import { normalizeContainerKey } from "@knowhow/indexing";
import { describe, expect, it } from "vitest";

const cases: Array<[string, string]> = [
  ["plain", "foo"],
  ["spaces", "  foo  "],
  ["tabs/newlines", "\t foo\n"],
  ["unicode whitespace (nbsp, em space)", " foo "],
  ["inner spaces kept", " a b "],
  ["512 chars", "x".repeat(512)],
  ["512 chars padded", ` ${"x".repeat(512)} `],
];

describe("container-key normalisation parity (accounts vs indexing)", () => {
  it.each(cases)("%s: same trimmed key", (_name, key) => {
    expect(normalizeIndexingPolicyContainerKey(key), "Update accounts/app/indexing-policy.ts and indexing/domain/container-indexing-policy.ts together").toBe(normalizeContainerKey(key));
  });

  it.each([["empty", ""], ["spaces only", "   "], ["unicode space only", "  "], ["513 chars", "x".repeat(513)]])("%s: accounts rejects, indexing yields no key or accounts-only cap", (name, key) => {
    expect(() => normalizeIndexingPolicyContainerKey(key)).toThrow();
    // Blank keys are 'no container' for indexing; the 513 cap is an accounts-only wire rule.
    if (name !== "513 chars") expect(normalizeContainerKey(key)).toBeUndefined();
  });
});
