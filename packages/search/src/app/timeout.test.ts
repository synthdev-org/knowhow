import { afterEach, describe, expect, it, vi } from "vitest";
import { TimeoutError, withTimeout } from "./timeout.js";

describe("withTimeout", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves with the promise's value when it settles before the timeout", async () => {
    await expect(withTimeout(Promise.resolve("done"), 50, "label")).resolves.toBe("done");
  });

  it("rejects with the promise's own rejection when it rejects before the timeout", async () => {
    await expect(withTimeout(Promise.reject(new Error("boom")), 50, "label")).rejects.toThrow("boom");
  });

  it("rejects with TimeoutError when the promise never settles within the budget", async () => {
    const never = new Promise<string>(() => {});
    await expect(withTimeout(never, 10, "slow-thing")).rejects.toThrow(TimeoutError);
    await expect(withTimeout(never, 10, "slow-thing")).rejects.toThrow(/slow-thing timed out after 10ms/);
  });

  it("sets error.name to 'TimeoutError' on the thrown error", async () => {
    const never = new Promise<string>(() => {});
    await expect(withTimeout(never, 10, "slow-thing")).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("clears the underlying timer once the raced promise resolves, so no timer is left dangling", async () => {
    const clearTimeoutSpy = vi.spyOn(global, "clearTimeout");
    await withTimeout(Promise.resolve("done"), 1000, "label");
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
  });

  it("clears the underlying timer once the raced promise rejects, so no timer is left dangling", async () => {
    const clearTimeoutSpy = vi.spyOn(global, "clearTimeout");
    await expect(withTimeout(Promise.reject(new Error("boom")), 1000, "label")).rejects.toThrow("boom");
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
  });
});
