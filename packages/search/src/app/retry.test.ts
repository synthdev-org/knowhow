import { describe, expect, it, vi } from "vitest";
import { callWithOneRetry } from "./retry.js";

describe("callWithOneRetry", () => {
  it("returns the result of a successful first call without retrying", async () => {
    const fn = vi.fn(async () => "ok");
    await expect(callWithOneRetry(fn)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries exactly once after a failure and returns the retry's result on success", async () => {
    let call = 0;
    const fn = vi.fn(async () => {
      call++;
      if (call === 1) throw new Error("transient");
      return "recovered";
    });

    await expect(callWithOneRetry(fn)).resolves.toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("propagates the second failure and never retries a third time (never a hammering loop)", async () => {
    const fn = vi.fn(async () => {
      throw new Error("still down");
    });

    await expect(callWithOneRetry(fn)).rejects.toThrow("still down");
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
