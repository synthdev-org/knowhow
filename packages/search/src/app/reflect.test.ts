// plan-memory-reflect.md Phase 2: `Reflect` (the policy gate over SynthesizeAnswer's reflect mode). Fakes only at the ports
// (the policy port and the SynthesizeAnswer door); no model, no DB.
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import type { AnswerOutcome } from "./dtos.js";
import { Reflect, type ReflectDecision } from "./reflect.js";

const CTX: QueryContext = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-01-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false, viewer: "user:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" };

function setup(decision: ReflectDecision | Error, outcome: AnswerOutcome | Error = { status: "answered", answer: "a", citations: [], containsRestricted: false }) {
  const check = vi.fn(async () => { if (decision instanceof Error) throw decision; return decision; });
  const execute = vi.fn(async () => { if (outcome instanceof Error) throw outcome; return outcome; });
  const calls: Array<[string, number]> = [];
  const sources: number[] = [];
  const reflect = new Reflect({ policy: { check }, synthesizeAnswer: { execute }, onCall: (o, d) => calls.push([o, d]), onSources: (n) => sources.push(n), now: () => 1000 });
  return { reflect, check, execute, calls, sources };
}

describe("Reflect", () => {
  it.each([["reflect_disabled", "disabled"], ["rate_limited", "rate_limited"], ["budget_exhausted", "budget_exhausted"]] as const)("denies %s with no retrieval and no model call", async (reason, metric) => {
    const t = setup({ allow: false, reason });
    expect(await t.reflect.execute("q", "memory", "m1", CTX)).toEqual({ status: "denied", reason });
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.calls).toEqual([[metric, 0]]);
  });

  it("passes the memory-eligible reflect options and the scope, with the member id going only to the policy", async () => {
    const t = setup({ allow: true });
    await t.reflect.execute("q", "all", "m1", CTX);
    expect(t.check).toHaveBeenCalledWith(CTX.tenantId, "m1");
    expect(t.execute).toHaveBeenCalledWith("q", CTX, {}, { purpose: "reflect", memoryEligible: true, scope: "all" });
  });

  it("returns the outcome and counts it, recording cited sources for an answer", async () => {
    const t = setup({ allow: true }, { status: "answered", answer: "a", containsRestricted: true, citations: [{ citationKey: "chunk:1" } as never, { citationKey: "chunk:2" } as never] });
    expect(await t.reflect.execute("q", "memory", "m1", CTX)).toMatchObject({ status: "answered", containsRestricted: true });
    expect(t.calls).toEqual([["answered", 0]]);
    expect(t.sources).toEqual([2]);
  });

  it.each([["abstained", { status: "abstained", reason: "insufficient_sources" }], ["no_results", { status: "no_results" }]] as const)("counts %s", async (metric, outcome) => {
    const t = setup({ allow: true }, outcome);
    await t.reflect.execute("q", "memory", "m1", CTX);
    expect(t.calls.map((c) => c[0])).toEqual([metric]);
    expect(t.sources).toEqual([]);
  });

  it("fails closed when the policy read throws: abstains, never calls the model", async () => {
    const t = setup(new Error("db down"));
    expect(await t.reflect.execute("q", "memory", "m1", CTX)).toEqual({ status: "abstained", reason: "synthesis_unavailable" });
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.calls.map((c) => c[0])).toEqual(["error"]);
  });

  it("counts a retrieval failure as error and rethrows it", async () => {
    const t = setup({ allow: true }, new Error("search down"));
    await expect(t.reflect.execute("q", "memory", "m1", CTX)).rejects.toThrow("search down");
    expect(t.calls.map((c) => c[0])).toEqual(["error"]);
  });
});

describe("Reflect observability (review 2026-12-29)", () => {
  const hooks = () => {
    const warns: Array<[string, Record<string, unknown>]> = [];
    const abstains: string[] = [];
    return { warns, abstains, onWarn: (e: string, f: Record<string, unknown>) => { warns.push([e, f]); }, onAbstain: (r: string) => { abstains.push(r); } };
  };
  const build = (policyError: Error | undefined, outcome: AnswerOutcome, h: ReturnType<typeof hooks>) => {
    const calls: string[] = [];
    const reflect = new Reflect({
      policy: { check: async () => { if (policyError) throw policyError; return { allow: true }; } },
      synthesizeAnswer: { execute: async () => outcome },
      onCall: (o) => calls.push(o), onWarn: h.onWarn as never, onAbstain: h.onAbstain as never, now: () => 0,
    });
    return { reflect, calls };
  };

  it("a policy failure logs WARN memory.reflect_policy_failed with tenant and error class only, counts error, and is not an abstain reason", async () => {
    const h = hooks();
    const t = build(new TypeError("password=hunter2 select * from secrets"), { status: "no_results" }, h);
    await t.reflect.execute("my secret query", "memory", "m1", CTX);
    expect(h.warns).toEqual([["memory.reflect_policy_failed", { tenantId: CTX.tenantId, error_class: "TypeError" }]]);
    expect(JSON.stringify(h.warns)).not.toMatch(/hunter2|secret query|m1/);
    expect(t.calls).toEqual(["error"]);
    expect(h.abstains).toEqual([]);
  });

  it("a throwing warn hook never changes the result", async () => {
    const t = build(new Error("x"), { status: "no_results" }, { ...hooks(), onWarn: () => { throw new Error("sink"); } });
    expect(await t.reflect.execute("q", "memory", "m1", CTX)).toEqual({ status: "abstained", reason: "synthesis_unavailable" });
  });

  it.each([
    ["restricted_sources", "restricted_sources"],
    ["insufficient_sources", "insufficient_sources"],
    ["synthesis_unavailable", "synthesis_unavailable"],
    ["the sources do not say (model free text)", "insufficient_sources"],
  ])("abstain %s is counted as %s, never with the free text", async (reason, label) => {
    const h = hooks();
    await build(undefined, { status: "abstained", reason }, h).reflect.execute("q", "memory", "m1", CTX);
    expect(h.abstains).toEqual([label]);
  });

  it("answers, no_results and denials add no abstain count", async () => {
    const h = hooks();
    await build(undefined, { status: "no_results" }, h).reflect.execute("q", "memory", "m1", CTX);
    await build(undefined, { status: "answered", answer: "a", citations: [] }, h).reflect.execute("q", "memory", "m1", CTX);
    expect(h.abstains).toEqual([]);
  });
});

