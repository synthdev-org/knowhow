// Unit tests for tools/cutover-tier1-sso.ts's runDeltaSyncWindow — the actual bounded
// delta-sync/reconciliation poll loop that Step 3 of plan-knowhow-phase-3.md Phase 4 describes.
// cutover-tier1-sso.test.ts's own runCutover suite always injects a faked `runDeltaSyncWindow` at
// RunCutoverOptions' own injection seam (proving runCutover's orchestration around the window's
// result), which means this function's own poll/timeout/copy-failure logic — the thing Step 3
// actually specifies (30s poll interval, 15m timeout, "attempt" == one whole invocation,
// cutover_reconciliation_attempt/cutover_reconciliation_clean logging, a copy-step failure never
// throwing out of the loop) — was previously exercised nowhere. This file closes that gap
// directly (rule-testing.md rule 1 — new, branchy, safety-critical logic).
//
// migrateTenant/reconcileTenant are real, un-injected imports from ./migrate-oidc-to-tier1-sso.js
// (not a port — see that file's own comment on why the migration script's collaborators are
// direct imports, not DI, for a one-shot ops tool). Mocked at the MODULE boundary via vi.mock,
// the same "fake at the boundary" shape rule-testing.md rule 4 requires when a real port isn't
// available to inject through — runDeltaSyncWindow's own `sleep`/`now` params are still injected
// directly (its actual DI seam) so this suite never waits on a real clock.

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./migrate-oidc-to-tier1-sso.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./migrate-oidc-to-tier1-sso.js")>();
  return {
    ...actual,
    migrateTenant: vi.fn(),
    reconcileTenant: vi.fn(),
  };
});

import { migrateTenant, reconcileTenant } from "./migrate-oidc-to-tier1-sso.js";
import { runDeltaSyncWindow } from "./cutover-tier1-sso.js";

const fakeMigrateTenant = vi.mocked(migrateTenant);
const fakeReconcileTenant = vi.mocked(reconcileTenant);

const SOURCE_POOL = {} as never;
const DEST_POOL = {} as never;
const KEYS = {} as never;

function okResult(tenantId: string) {
  return { tenantId, ok: true, tables: {} } as never;
}

function failResult(tenantId: string) {
  return { tenantId, ok: false, tables: {} } as never;
}

/** Deterministic fake clock: `now()` advances only when the loop itself calls `sleep`. */
function fakeClock(startMs = 0) {
  let current = startMs;
  const sleepCalls: number[] = [];
  return {
    now: () => current,
    sleep: async (ms: number) => {
      sleepCalls.push(ms);
      current += ms;
    },
    sleepCalls,
  };
}

describe("runDeltaSyncWindow", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("clean on the first poll: returns clean:true, pollsRun:1, never sleeps", async () => {
    fakeMigrateTenant.mockResolvedValue({} as never);
    fakeReconcileTenant.mockImplementation(async (_s, _d, tenantId: string) => okResult(tenantId));
    const clock = fakeClock();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runDeltaSyncWindow({
      sourcePool: SOURCE_POOL,
      destPool: DEST_POOL,
      tenantIds: ["t-1", "t-2"],
      keys: KEYS,
      timeoutMs: 15 * 60_000,
      pollIntervalMs: 30_000,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result).toEqual({ clean: true, stillFailing: [], pollsRun: 1 });
    expect(clock.sleepCalls).toEqual([]);
    expect(fakeMigrateTenant).toHaveBeenCalledTimes(2);
    expect(fakeReconcileTenant).toHaveBeenCalledTimes(2);

    const clean = logSpy.mock.calls.map((c) => JSON.parse(c[0] as string)).find((e) => e.event === "cutover_reconciliation_clean");
    expect(clean).toBeDefined();
    logSpy.mockRestore();
  });

  it("a tenant failing poll 1 then clean on poll 2 (before timeout): sleeps once between polls, returns clean:true, pollsRun:2", async () => {
    fakeMigrateTenant.mockResolvedValue({} as never);
    let call = 0;
    fakeReconcileTenant.mockImplementation(async (_s, _d, tenantId: string) => {
      call += 1;
      // t-1 fails poll 1 (call 1), clean poll 2 (call 2).
      return call === 1 ? failResult(tenantId) : okResult(tenantId);
    });
    const clock = fakeClock();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runDeltaSyncWindow({
      sourcePool: SOURCE_POOL,
      destPool: DEST_POOL,
      tenantIds: ["t-1"],
      keys: KEYS,
      timeoutMs: 15 * 60_000,
      pollIntervalMs: 30_000,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result).toEqual({ clean: true, stillFailing: [], pollsRun: 2 });
    expect(clock.sleepCalls).toEqual([30_000]);

    const attempts = logSpy.mock.calls.map((c) => JSON.parse(c[0] as string)).filter((e) => e.event === "cutover_reconciliation_attempt");
    expect(attempts).toEqual([
      { ts: expect.any(String), level: "info", event: "cutover_reconciliation_attempt", poll: 1, tenantsRemaining: ["t-1"] },
      { ts: expect.any(String), level: "info", event: "cutover_reconciliation_attempt", poll: 2, tenantsRemaining: [] },
    ]);
    logSpy.mockRestore();
  });

  it("timeout elapses with a tenant still failing: returns clean:false with the still-failing tenant, no cutover_reconciliation_clean logged", async () => {
    fakeMigrateTenant.mockResolvedValue({} as never);
    fakeReconcileTenant.mockImplementation(async (_s, _d, tenantId: string) => failResult(tenantId));
    const clock = fakeClock();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    // timeoutMs equal to one poll interval: deadline is hit exactly after the first sleep, so the
    // SECOND poll's own now() >= deadline check ends the loop there.
    const result = await runDeltaSyncWindow({
      sourcePool: SOURCE_POOL,
      destPool: DEST_POOL,
      tenantIds: ["t-1"],
      keys: KEYS,
      timeoutMs: 30_000,
      pollIntervalMs: 30_000,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result.clean).toBe(false);
    expect(result.stillFailing).toEqual(["t-1"]);
    expect(result.pollsRun).toBeGreaterThanOrEqual(1);

    const clean = logSpy.mock.calls.map((c) => JSON.parse(c[0] as string)).find((e) => e.event === "cutover_reconciliation_clean");
    expect(clean).toBeUndefined();
    logSpy.mockRestore();
  });

  it("a migrateTenant copy-step failure never throws out of the loop — the tenant is still reconciled this same poll, and the failure is logged distinctly", async () => {
    fakeMigrateTenant.mockRejectedValueOnce(new Error("copy boom"));
    fakeReconcileTenant.mockImplementation(async (_s, _d, tenantId: string) => okResult(tenantId));
    const clock = fakeClock();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runDeltaSyncWindow({
      sourcePool: SOURCE_POOL,
      destPool: DEST_POOL,
      tenantIds: ["t-1"],
      keys: KEYS,
      timeoutMs: 15 * 60_000,
      pollIntervalMs: 30_000,
      sleep: clock.sleep,
      now: clock.now,
    });

    // reconcileTenant is STILL the authoritative pass/fail signal — a copy failure this poll does
    // not by itself keep the tenant in stillFailing if reconciliation nonetheless reports ok.
    expect(result).toEqual({ clean: true, stillFailing: [], pollsRun: 1 });
    expect(fakeReconcileTenant).toHaveBeenCalledTimes(1);

    const copyFailedLog = errorSpy.mock.calls.map((c) => JSON.parse(c[0] as string)).find((e) => e.event === "cutover_tenant_delta_sync_copy_failed");
    expect(copyFailedLog).toMatchObject({ event: "cutover_tenant_delta_sync_copy_failed", tenantId: "t-1", error: "copy boom" });

    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it("mixed tenants: only the still-failing subset is retried on the next poll, not the whole original set", async () => {
    fakeMigrateTenant.mockResolvedValue({} as never);
    const resultsByTenantAndCall: Record<string, boolean[]> = {
      "t-clean": [true],
      "t-slow": [false, true],
    };
    const callIndex: Record<string, number> = { "t-clean": 0, "t-slow": 0 };
    fakeReconcileTenant.mockImplementation(async (_s, _d, tenantId: string) => {
      const idx = callIndex[tenantId]!;
      callIndex[tenantId] = idx + 1;
      const ok = resultsByTenantAndCall[tenantId]![idx]!;
      return ok ? okResult(tenantId) : failResult(tenantId);
    });
    const clock = fakeClock();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runDeltaSyncWindow({
      sourcePool: SOURCE_POOL,
      destPool: DEST_POOL,
      tenantIds: ["t-clean", "t-slow"],
      keys: KEYS,
      timeoutMs: 15 * 60_000,
      pollIntervalMs: 30_000,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result).toEqual({ clean: true, stillFailing: [], pollsRun: 2 });
    // t-clean is reconciled once (poll 1), t-slow twice (poll 1 fail, poll 2 clean) — NOT
    // re-reconciled once it's already clean.
    expect(fakeReconcileTenant).toHaveBeenCalledTimes(3);
    expect(fakeMigrateTenant).toHaveBeenCalledTimes(3);

    const attempts = logSpy.mock.calls.map((c) => JSON.parse(c[0] as string)).filter((e) => e.event === "cutover_reconciliation_attempt");
    expect(attempts[0]).toMatchObject({ poll: 1, tenantsRemaining: ["t-slow"] });
    expect(attempts[1]).toMatchObject({ poll: 2, tenantsRemaining: [] });
    logSpy.mockRestore();
  });
});
