// compose-conventions: the protective reconcile runs whatever the flags say (plan Phase 2, "flag-off still runs the protective
// reconcile but not generation"), and the startup line prints the effective switches. The Pg adapters are faked at the module
// boundary; ReconcileProfiles itself is covered in packages/conventions.
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ConventionsConfig } from "../config/conventions.config.js";

const fakes = vi.hoisted(() => ({ reconcileExecute: vi.fn(), list: vi.fn() }));

vi.mock("@knowhow/indexing", () => ({ PgCodeContainerReader: class {} }));
vi.mock("@knowhow/conventions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@knowhow/conventions")>()),
  PgConventionRunStore: class {
    list = fakes.list;
  },
  ReconcileProfiles: class {
    execute = fakes.reconcileExecute;
  },
}));

import { composeConventions } from "./compose-conventions.js";

const base: ConventionsConfig = { enabled: false, llmEnabled: false, tenantIds: [], tokenBudget: 400_000, dailyTokenCap: 2_000_000, disabledItems: [], patternsEnabled: false, rulesEnabled: false, rulesMax: 30, rulesDisabledClasses: [] };

function build(config: Partial<ConventionsConfig>, extra: { tenants?: { listCreatedBefore: () => Promise<{ id: string }[]> }; evidenceDeps?: boolean } = {}) {
  const events: { name: string; fields: Record<string, unknown> }[] = [];
  const telemetry = {
    metrics: { count: vi.fn() },
    setEnabled: vi.fn(),
    setProfileHealth: vi.fn(),
    setLastSuccessfulTick: vi.fn(),
  };
  let fire: () => void = () => {};
  const runtime = composeConventions({
    config: { ...base, ...config },
    pools: {} as never,
    tenantResolver: {} as never,
    ingest: {} as never,
    tenants: (extra.tenants ?? { listCreatedBefore: async () => [] }) as never,
    ...(extra.evidenceDeps ? { evidenceDeps: { parser: {} as never, resolvers: [] } } : {}),
    telemetry,
    log: { event: (name, fields) => void events.push({ name, fields }) },
    now: () => new Date("2026-12-18T12:00:00Z"),
    scheduleTick: (cb) => {
      fire = cb;
      return { cancel: () => {} };
    },
  });
  return { runtime, telemetry, events, fire: () => fire() };
}

beforeEach(() => {
  fakes.reconcileExecute.mockReset().mockResolvedValue([]);
  fakes.list.mockReset().mockResolvedValue([]);
});

describe("composeConventions", () => {
  it("flag off and no allowlist: the protective reconcile still runs, generation is not active", async () => {
    const { runtime, telemetry } = build({});
    runtime.start(); // fires one immediate tick
    await new Promise((r) => setTimeout(r, 0));
    expect(runtime.generationActive).toBe(false);
    expect(fakes.reconcileExecute).toHaveBeenCalled();
    expect(telemetry.setEnabled).toHaveBeenCalledWith(false);
    expect(telemetry.setLastSuccessfulTick).toHaveBeenCalled();
    runtime.stop();
  });

  it("generation needs the flag AND at least one allowlisted tenant", () => {
    expect(build({ enabled: true }).runtime.generationActive).toBe(false);
    expect(build({ tenantIds: ["t"] }).runtime.generationActive).toBe(false);
    expect(build({ enabled: true, tenantIds: ["t"] }).runtime.generationActive).toBe(true);
  });

  it("logs the startup line with the effective switches, budget and cap, and no tenant id", () => {
    const { runtime, events } = build({ enabled: true, llmEnabled: true, tenantIds: ["tenant-secret"] });
    runtime.start();
    const line = events.find((e) => e.name === "conventions.startup")!;
    expect(line.fields).toEqual({ enabled: true, llm: "not-implemented", allowlistedTenants: 1, patternsEnabled: false, disabledItems: [], rulesEnabled: false, rulesMax: 30, rulesDisabledClasses: [], generationActive: true, protectiveReconcile: true });
    expect(JSON.stringify(events)).not.toContain("tenant-secret");
    runtime.stop();
  });

  it("a tick records health gauges for allowlisted tenants only, and one tenant's read failure never fails the tick", async () => {
    fakes.list.mockImplementation(async (t: string) => {
      if (t === "bad") throw new Error("db down");
      return [{ status: "published", lastCheckedAt: "2026-12-18T11:00:00Z", updatedAt: "2026-12-18T11:00:00Z" }];
    });
    const { runtime, telemetry, events } = build({ tenantIds: ["bad", "good"] });
    await runtime.scheduler.tick();
    expect(telemetry.setProfileHealth).toHaveBeenCalledTimes(1);
    expect(telemetry.setProfileHealth).toHaveBeenCalledWith("good", { profiles: 1, oldestAgeSeconds: 3600 });
    expect(events.some((e) => e.name === "conventions.health_failed")).toBe(true);
    expect(telemetry.setLastSuccessfulTick).toHaveBeenCalled();
  });

  it("a reconcile that throws counts a tick failure and logs it without escaping", async () => {
    fakes.reconcileExecute.mockRejectedValue(new Error("lister down"));
    const { runtime, telemetry, events } = build({});
    await expect(runtime.scheduler.tick()).resolves.toBeUndefined();
    expect(telemetry.metrics.count).toHaveBeenCalledWith("conventions_scheduler_tick_failures_total");
    expect(events.some((e) => e.name === "conventions.tick_failed")).toBe(true);
    expect(telemetry.setLastSuccessfulTick).not.toHaveBeenCalled();
  });

  it("builds the generation scheduler only with evidence dependencies AND an allowlisted tenant", () => {
    expect(build({ enabled: true, tenantIds: ["t"] }).runtime.generation).toBeNull();
    expect(build({ enabled: true }, { evidenceDeps: true }).runtime.generation).toBeNull();
    expect(build({ enabled: true, tenantIds: ["t"] }, { evidenceDeps: true }).runtime.generation).not.toBeNull();
  });

  it("flag off: the generation tick only reclaims (reads the run table) and never lists containers or generates", async () => {
    const { runtime, events } = build({ enabled: false, tenantIds: ["t"] }, { evidenceDeps: true, tenants: { listCreatedBefore: async () => [{ id: "t" }, { id: "other" }] } });
    await runtime.generation!.scheduler.tick();
    expect(fakes.list).toHaveBeenCalledTimes(1);
    expect(fakes.list).toHaveBeenCalledWith("t");
    expect(events.filter((e) => e.name.startsWith("conventions.generation")).length).toBe(0);
  });

  it("a tenant failure is logged and isolated; a failed tenant enumeration counts a generation tick failure", async () => {
    const a = build({ enabled: true, tenantIds: ["t"] }, { evidenceDeps: true, tenants: { listCreatedBefore: async () => [{ id: "t" }] } });
    await a.runtime.generation!.scheduler.tick(); // PgCodeContainerReader is faked without listContainers: the tenant fails
    expect(a.events.some((e) => e.name === "conventions.generation_tenant_failed")).toBe(true);
    const b = build({ enabled: true, tenantIds: ["t"] }, { evidenceDeps: true, tenants: { listCreatedBefore: async () => Promise.reject(new Error("db")) } });
    await b.runtime.generation!.scheduler.tick();
    expect(b.telemetry.metrics.count).toHaveBeenCalledWith("conventions_scheduler_tick_failures_total", { kind: "generation" });
  });

  it("the rule-approval port exists only with CONVENTIONS_RULES_ENABLED (flag off = no routes to wire), and the purge always owns the rule store", () => {
    expect(build({ enabled: true, tenantIds: ["t"] }).runtime.ruleAdmin).toBeNull();
    const on = build({ enabled: true, tenantIds: ["t"], rulesEnabled: true }).runtime.ruleAdmin;
    expect(on).not.toBeNull();
    expect(typeof on!.decide).toBe("function");
    expect(typeof on!.list).toBe("function");
    expect(typeof on!.bulkApprove).toBe("function");
  });
});
