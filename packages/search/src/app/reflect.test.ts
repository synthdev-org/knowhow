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
