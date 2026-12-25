// buildQueryContext boundaries (INV-S8, S11): the `forSearch` default, exact cap edges and tag shapes, effective-scope selection.
import { describe, expect, it } from "vitest";

import { McpToolError } from "./errors.js";
import { buildQueryContext } from "./query-context.js";

const identity = { tenantId: "t", accessLevel: "internal" as const };
const tags = (n: number) => Array.from({ length: n }, (_, i) => `project:p${i}`);
const rejects = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(McpToolError);
    expect((e as McpToolError).code).toBe("INVALID_ARGUMENT");
    return;
  }
  throw new Error("expected INVALID_ARGUMENT");
};

describe("buildQueryContext forSearch", () => {
  it("defaults to the search behaviour: strict is validated and carried", () => {
    expect(buildQueryContext(identity, { scope_mode: "strict", scopes: ["project:a"] }).scopeMode).toBe("strict");
    rejects(() => buildQueryContext(identity, { scope_mode: "nope" }));
  });
  it("forSearch=false never validates, carries or caps anything about scope_mode", () => {
    for (const mode of ["strict", "nope", null, 7]) {
      const ctx = buildQueryContext(identity, { scope_mode: mode, scopes: tags(30) }, false);
      expect("scopeMode" in ctx).toBe(false);
      expect(ctx.scopes).toHaveLength(30);
    }
  });
});

describe("strict caps at the wire", () => {
  it.each([[1], [20]])("accepts %i entries", (n) => expect(buildQueryContext(identity, { scope_mode: "strict", scopes: tags(n) }).scopes).toHaveLength(n));
  it.each([[21], [100]])("rejects %i entries", (n) => rejects(() => buildQueryContext(identity, { scope_mode: "strict", scopes: tags(n) })));
  it("counts raw entries: 21 with a duplicate is rejected here (Search de-duplicates later)", () => {
    rejects(() => buildQueryContext(identity, { scope_mode: "strict", scopes: [...tags(20), "project:p0"] }));
  });
  it.each([["x".repeat(100)], ["a"], ["project:a b"], ["café:ü"]])("accepts the tag %j", (tag) => expect(buildQueryContext(identity, { scope_mode: "strict", scopes: [tag] }).scopes).toEqual([tag]));
  it.each([["x".repeat(101)], [""], [" "], ["\t"], [" project:a"], ["project:a "], ["project:\u0000a"], ["project:\na"], ["project:\u007fa"], ["project:\u001fa"]])("rejects the tag %j", (tag) => {
    rejects(() => buildQueryContext(identity, { scope_mode: "strict", scopes: [tag] }));
  });
  it("applies the same checks to a credential default used as the effective set, and not to an explicit replacement", () => {
    const principal = { ...identity, scopes: [" padded"] };
    rejects(() => buildQueryContext(principal, { scope_mode: "strict" }));
    expect(buildQueryContext(principal, { scope_mode: "strict", scopes: ["project:a"] }).scopes).toEqual(["project:a"]);
  });
  it("leaves empty effective scopes to Search (fail closed there), never inventing scopes", () => {
    expect(buildQueryContext(identity, { scope_mode: "strict", scopes: [] }).scopes).toEqual([]);
    expect(buildQueryContext(identity, { scope_mode: "strict" }).scopes).toBeUndefined();
  });
  it("non-strict accepts any tag shape unchanged", () => {
    const odd = [" a ", "", "x".repeat(300), ...tags(40)];
    expect(buildQueryContext(identity, { scopes: odd }).scopes).toEqual(odd);
  });
});
