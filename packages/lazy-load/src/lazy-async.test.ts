import { describe, expect, it, vi } from "vitest";

import { lazyAsync } from "./lazy-async.js";

describe("lazyAsync", () => {
  it("invokes the factory only once across repeated calls, all resolving to the same value", async () => {
    const factory = vi.fn(async () => "loaded");
    const load = lazyAsync(factory);

    const first = await load();
    const second = await load();

    expect(first).toBe("loaded");
    expect(second).toBe("loaded");
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("shares the SAME in-flight promise across concurrent calls before the factory settles", async () => {
    let resolveFactory: (value: string) => void;
    const factory = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveFactory = resolve;
        }),
    );
    const load = lazyAsync(factory);

    const [p1, p2] = [load(), load()];
    resolveFactory!("loaded");
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe("loaded");
    expect(r2).toBe("loaded");
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("does not permanently wedge on a rejection — the next call retries the factory from scratch", async () => {
    const factory = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("transient failure"))
      .mockResolvedValueOnce("loaded");
    const load = lazyAsync(factory);

    await expect(load()).rejects.toThrow("transient failure");
    const result = await load();

    expect(result).toBe("loaded");
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("keeps returning a resolved value forever once the factory has succeeded once", async () => {
    const factory = vi.fn(async () => "loaded");
    const load = lazyAsync(factory);

    await load();
    await load();
    await load();

    expect(factory).toHaveBeenCalledTimes(1);
  });
});
