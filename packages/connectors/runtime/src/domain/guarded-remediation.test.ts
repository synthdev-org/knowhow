// Unit tests for runGuardedRemediation (rule-testing rule 1).

import { describe, expect, it, vi } from "vitest";

import { runGuardedRemediation } from "./guarded-remediation.js";
import { SingleFlightGuard } from "./single-flight-guard.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("runGuardedRemediation", () => {
  it("acknowledges immediately without waiting for work() to complete", async () => {
    const guard = new SingleFlightGuard();
    const { promise: workPromise, resolve: resolveWork } = deferred<void>();
    const work = vi.fn(() => workPromise);

    const result = await runGuardedRemediation({
      guard,
      key: "k1",
      now: new Date("2026-08-08T00:00:00.000Z"),
      action: "retry",
      logFields: { tenantId: "t1" },
      checkExists: () => "existing",
      work,
      onBackgroundError: () => {},
    });

    expect(result).toEqual({ status: "requested" });
    expect(work).toHaveBeenCalledWith("existing");

    resolveWork();
    await flushMicrotasks();
  });

  it("a request for a key already claimed is a safe no-op — same ack, work() never called, distinct log line", async () => {
    const guard = new SingleFlightGuard();
    const now = new Date("2026-08-08T00:00:00.000Z");
    guard.tryClaim("k1", now);
    const work = vi.fn(async () => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const result = await runGuardedRemediation({
      guard,
      key: "k1",
      now,
      action: "redeliver",
      logFields: { tenantId: "t1", containerKey: "c1" },
      checkExists: () => "existing",
      work,
      onBackgroundError: () => {},
    });

    expect(result).toEqual({ status: "requested" });
    expect(work).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith("accounts: connector action already in progress", {
      tenantId: "t1",
      containerKey: "c1",
      action: "redeliver",
    });
  });

  it("releases the guard and rethrows when checkExists rejects — work() is never called", async () => {
    const guard = new SingleFlightGuard();
    const now = new Date("2026-08-08T00:00:00.000Z");
    const boom = new Error("not found");
    const work = vi.fn(async () => undefined);

    await expect(
      runGuardedRemediation({
        guard,
        key: "k1",
        now,
        action: "retry",
        logFields: {},
        checkExists: () => {
          throw boom;
        },
        work,
        onBackgroundError: () => {},
      }),
    ).rejects.toBe(boom);

    expect(work).not.toHaveBeenCalled();
    // The guard was released on the checkExists failure path — a second
    // call for the same key is a fresh attempt, not a suppressed duplicate.
    expect(guard.tryClaim("k1", now)).toBe(true);
  });

  it("supports an async checkExists (not just a synchronous one)", async () => {
    const guard = new SingleFlightGuard();
    const now = new Date("2026-08-08T00:00:00.000Z");
    const work = vi.fn(async () => undefined);

    const result = await runGuardedRemediation({
      guard,
      key: "k1",
      now,
      action: "redeliver",
      logFields: {},
      checkExists: async () => "resolved-async",
      work,
      onBackgroundError: () => {},
    });

    expect(result).toEqual({ status: "requested" });
    expect(work).toHaveBeenCalledWith("resolved-async");
  });

  it("releases the guard when work() rejects, after logging the background failure — a second call for the same key runs fresh", async () => {
    const guard = new SingleFlightGuard();
    const now = new Date("2026-08-08T00:00:00.000Z");
    const boom = new Error("boom");
    const onBackgroundError = vi.fn();

    await runGuardedRemediation({
      guard,
      key: "k1",
      now,
      action: "retry",
      logFields: {},
      checkExists: () => "existing",
      work: async () => {
        throw boom;
      },
      onBackgroundError,
    });

    await flushMicrotasks();

    expect(onBackgroundError).toHaveBeenCalledWith(boom);
    expect(guard.tryClaim("k1", now)).toBe(true);
  });
});
