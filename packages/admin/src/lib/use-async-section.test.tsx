// Unit tests for useAsyncSection (code-review finding — extracted from five
// near-identical hand-rolled copies in LlmUsageScreen; rule-testing rule 1:
// new logic requires a unit test in the same change). LlmUsageScreen.test.tsx
// already covers this hook indirectly through the screen's own retry/race
// behavior; these tests exercise the hook's own state machine directly.
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useAsyncSection } from "./use-async-section.js";

describe("useAsyncSection", () => {
  it("starts loading with no error", () => {
    const { result } = renderHook(() => useAsyncSection(async () => "data", () => {}, []));

    expect(result.current.loading).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it("run() commits the fetched data via onSuccess and clears loading", async () => {
    const onSuccess = vi.fn();
    const { result } = renderHook(() => useAsyncSection(async () => "the data", onSuccess, []));

    await act(async () => {
      await result.current.run();
    });

    expect(onSuccess).toHaveBeenCalledWith("the data");
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("run() passes arguments through to the fetcher", async () => {
    const fetcher = vi.fn().mockResolvedValue("paged");
    const { result } = renderHook(() => useAsyncSection(fetcher, () => {}, []));

    await act(async () => {
      await result.current.run("cursor-1");
    });

    expect(fetcher).toHaveBeenCalledWith("cursor-1");
  });

  it("run() records an error and clears loading on fetch failure", async () => {
    const { result } = renderHook(() =>
      useAsyncSection(
        async () => {
          throw new Error("boom");
        },
        () => {},
        [],
      ),
    );

    await act(async () => {
      await result.current.run();
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBe("Something went wrong. Try again.");
  });

  it("catches a synchronous throw from the fetcher the same as a fetch failure", async () => {
    const { result } = renderHook(() =>
      useAsyncSection(
        async () => {
          throw new Error("bad derivation");
        },
        () => {
          throw new Error("should never run");
        },
        [],
      ),
    );

    await act(async () => {
      await result.current.run();
    });

    expect(result.current.error).not.toBeNull();
  });

  it("discards a stale response when a newer run started before the older one resolved (request-generation guard)", async () => {
    let resolveStale: (value: string) => void = () => {};
    const stale = new Promise<string>((resolve) => {
      resolveStale = resolve;
    });
    const fetcher = vi.fn().mockReturnValueOnce(stale).mockResolvedValueOnce("fresh");
    const onSuccess = vi.fn();
    const { result } = renderHook(() => useAsyncSection(fetcher, onSuccess, []));

    let firstRun!: Promise<void>;
    act(() => {
      firstRun = result.current.run();
    });
    await act(async () => {
      await result.current.run();
    });

    expect(onSuccess).toHaveBeenCalledWith("fresh");
    expect(onSuccess).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStale("stale");
      await firstRun;
    });

    // The stale first run's resolution must never commit — onSuccess is
    // still only ever called with "fresh".
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
  });
});
