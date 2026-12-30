import { describe, expect, it } from "vitest";

import { buildObservedQueryContext, buildQueryContext } from "./query-context.js";

describe("buildQueryContext", () => {
  it("sources tenantId and accessLevel from the resolved identity, never from wire input", () => {
    // Mandatory unit test (docs/plans/plan-phase-4.md item 4 / "The
    // access-control boundary"): a forged/attacker-supplied tenant_id and
    // access_level in the wire query_context must be IGNORED, not honored.
    const identity = { tenantId: "real-tenant", accessLevel: "internal" as const };
    const forgedWire = {
      tenant_id: "attacker-tenant",
      access_level: "confidential",
    };

    const result = buildQueryContext(identity, forgedWire);

    expect(result.tenantId).toBe("real-tenant");
    expect(result.accessLevel).toBe("internal");
  });

  it("defaults asOf to now when the caller omits as_of", () => {
    const before = Date.now();
    const result = buildQueryContext({ tenantId: "t", accessLevel: "public" }, undefined);
    const after = Date.now();

    expect(Date.parse(result.asOf)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(result.asOf)).toBeLessThanOrEqual(after);
  });

  it("defaults include_superseded to false", () => {
    const result = buildQueryContext({ tenantId: "t", accessLevel: "public" }, undefined);
    expect(result.includeSuperseded).toBe(false);
  });

  it("propagates caller-supplied non-security fields verbatim", () => {
    const result = buildQueryContext(
      { tenantId: "t", accessLevel: "public" },
      {
        scopes: ["project:x"],
        as_of: "2026-01-01T00:00:00.000Z",
        environment: "prod",
        region: "eu",
        include_superseded: true,
        include_expired: true,
      },
    );

    expect(result.scopes).toEqual(["project:x"]);
    expect(result.asOf).toBe("2026-01-01T00:00:00.000Z");
    expect(result.environment).toBe("prod");
    expect(result.region).toBe("eu");
    expect(result.includeSuperseded).toBe(true);
    expect(result.includeExpired).toBe(true);
  });

  it("falls back to the identity's own scopes when the caller supplies none", () => {
    const result = buildQueryContext({ tenantId: "t", accessLevel: "public", scopes: ["group:eng"] }, undefined);
    expect(result.scopes).toEqual(["group:eng"]);
  });
});

// Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
// Assumption A8.2) — include_expired's tri-state threading. Every OTHER
// optional QueryContext field is defaulted here at the wire boundary; this
// one deliberately is NOT, so search/app's query-context-inference merge can
// distinguish "the caller expressed no preference" from "the caller
// explicitly said no" (an inferred `historical` widening is only ever
// allowed in the former case).
describe("buildQueryContext — include_expired tri-state (Decision D3, Assumption A8.2)", () => {
  const identity = { tenantId: "t", accessLevel: "public" as const };

  it("leaves include_expired undefined (omitted, not defaulted to false) when the caller omits query_context entirely", () => {
    const result = buildQueryContext(identity, undefined);
    expect(result.includeExpired).toBeUndefined();
  });

  it("leaves include_expired undefined when query_context is present but include_expired itself is omitted", () => {
    const result = buildQueryContext(identity, { environment: "prod" });
    expect(result.includeExpired).toBeUndefined();
  });

  it("threads an explicit include_expired: false through as false, distinguishable from omitted", () => {
    const result = buildQueryContext(identity, { include_expired: false });
    expect(result.includeExpired).toBe(false);
  });

  it("threads an explicit include_expired: true through as true", () => {
    const result = buildQueryContext(identity, { include_expired: true });
    expect(result.includeExpired).toBe(true);
  });
});

// Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4;
// Assumption A3) — the wire boundary's REJECT-on-invalid rule for
// query_context.components, the deliberate opposite of enrichment/'s
// extraction-side silent-drop rule for the exact same shape (tested
// separately in enrichment/'s layer2/layer4 provider-contract suites).
describe("buildQueryContext — components (Decision D2, wire REJECT-on-invalid)", () => {
  const identity = { tenantId: "t", accessLevel: "public" as const };

  it("maps a well-formed components array through verbatim (happy path)", () => {
    const result = buildQueryContext(identity, { components: ["billing", "auth"] });
    expect(result.components).toEqual(["billing", "auth"]);
  });

  it("leaves components undefined when the caller omits it", () => {
    const result = buildQueryContext(identity, undefined);
    expect(result.components).toBeUndefined();
  });

  it("leaves components undefined when the caller explicitly passes null", () => {
    const result = buildQueryContext(identity, { components: null as unknown as undefined });
    expect(result.components).toBeUndefined();
  });

  it("rejects a non-array components value", () => {
    expect(() => buildQueryContext(identity, { components: "billing" as unknown as string[] })).toThrow(
      /must be an array of strings/,
    );
  });

  it("rejects a components array containing a non-string element", () => {
    expect(() =>
      buildQueryContext(identity, { components: ["billing", 42] as unknown as string[] }),
    ).toThrow(/entries must all be strings/);
  });

  it("rejects more than 8 components entries", () => {
    const nine = Array.from({ length: 9 }, (_, i) => `c${i}`);
    expect(() => buildQueryContext(identity, { components: nine })).toThrow(/at most 8 entries/);
  });

  it("rejects a components entry longer than 64 characters", () => {
    const tooLong = "a".repeat(65);
    expect(() => buildQueryContext(identity, { components: [tooLong] })).toThrow(/1-64 characters/);
  });

  it("rejects a components entry with control characters (log/prompt-injection channel)", () => {
    expect(() => buildQueryContext(identity, { components: ["billing\ninjected"] })).toThrow(
      /must match \[a-z0-9\._ \/-\]/,
    );
  });

  it("rejects a components entry that is not already lowercase — never silently reshapes it (unlike extraction's normalization)", () => {
    expect(() => buildQueryContext(identity, { components: ["Billing"] })).toThrow(/must match \[a-z0-9\._ \/-\]/);
  });

  it("does NOT reject a valid components array even when the caller also forges tenant_id/access_level", () => {
    // Regression guard: components validation must not be conflated with
    // (or bypass) the security-critical tenant_id/access_level ignore rule
    // this module's other tests pin.
    const result = buildQueryContext(
      { tenantId: "real", accessLevel: "public" },
      { tenant_id: "attacker", access_level: "confidential", components: ["billing"] },
    );
    expect(result.tenantId).toBe("real");
    expect(result.accessLevel).toBe("public");
    expect(result.components).toEqual(["billing"]);
  });
});

describe("buildQueryContext — viewer (spec-shared-memory.md finding 10)", () => {
  const base = { tenantId: "t", accessLevel: "public" as const };

  it.each(["viewer", "owner", "visibility", "groups", "group_id", "groupIds", "group"] as const)("rejects wire %s with INVALID_ARGUMENT", (key) => {
    for (const value of ["user:x", null, 1, {}]) {
      expect(() => buildQueryContext(base, { [key]: value } as never)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    }
  });

  it("sets viewer from the principal's memberId only", () => {
    expect(buildQueryContext({ ...base, memberId: "m1" }, undefined).viewer).toBe("user:m1");
  });

  it("takes the group set from the principal only, as a copy, and gives [] without one", () => {
    const groups = ["11111111-1111-1111-1111-111111111111"];
    const ctx = buildQueryContext({ ...base, memberId: "m1", groupIds: groups }, undefined);
    expect(ctx.viewerGroups).toEqual(groups);
    expect(ctx.viewerGroups).not.toBe(groups);
    expect(buildQueryContext({ ...base, memberId: "m1" }, undefined).viewerGroups).toEqual([]);
  });

  it("drops a group set that has no member behind it (viewer null, groups empty) and counts groups_without_member", () => {
    const calls: unknown[][] = [];
    const ctx = buildObservedQueryContext("search", { ...base, groupIds: ["11111111-1111-1111-1111-111111111111"] }, undefined, true, {
      onViewerMissing: (...a: unknown[]) => calls.push(["missing", ...a]),
      onVisibilityRead: (...a: unknown[]) => calls.push(["read", ...a]),
    });
    expect(ctx.viewer).toBeNull();
    expect(ctx.viewerGroups).toEqual([]);
    expect(calls).toEqual([["read", "search", "none"], ["missing", "search", "groups_without_member"]]);
  });

  it.each(["groups", "group_id", "groupIds", "group"] as const)("counts a rejected wire %s as wire_viewer_rejected", (key) => {
    const calls: unknown[][] = [];
    expect(() => buildObservedQueryContext("fetch", { ...base, memberId: "m1", groupIds: ["11111111-1111-1111-1111-111111111111"] }, { [key]: ["x"] } as never, false, { onViewerMissing: (...a: unknown[]) => calls.push(a) })).toThrow();
    expect(calls).toEqual([["fetch", "wire_viewer_rejected"]]);
  });

  it("a member with groups reports viewer kind member_with_groups", () => {
    const calls: unknown[][] = [];
    buildObservedQueryContext("related", { ...base, memberId: "m1", groupIds: ["11111111-1111-1111-1111-111111111111"] }, undefined, false, { onVisibilityRead: (...a: unknown[]) => calls.push(a) });
    expect(calls).toEqual([["related", "member_with_groups"]]);
  });

  it("gives a null viewer when there is no memberId", () => {
    expect(buildQueryContext(base, undefined).viewer).toBeNull();
  });

  it("counts a rejected wire viewer and a read's viewer kind, without leaking identity", () => {
    const calls: unknown[][] = [];
    const hooks = {
      onViewerMissing: (...a: unknown[]) => calls.push(["missing", ...a]),
      onVisibilityRead: (...a: unknown[]) => calls.push(["read", ...a]),
    };
    expect(() => buildObservedQueryContext("fetch", { ...base, memberId: "m1" }, { viewer: "user:other" }, false, hooks)).toThrow();
    buildObservedQueryContext("search", { ...base, memberId: "m1" }, undefined, true, hooks);
    buildObservedQueryContext("related", base, undefined, false, hooks);
    expect(calls).toEqual([
      ["missing", "fetch", "wire_viewer_rejected"],
      ["read", "search", "member_no_groups"],
      ["read", "related", "none"],
    ]);
  });
});
