import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiHttpError } from "../api/client";
import { useActivityPoll } from "./use-activity-poll";

const response = { generatedAt: "2026-12-17T12:00:00.000Z", syncsInFlight: [], queries: null, indexing: null, llm: null };

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility("visible");
});
afterEach(() => vi.useRealTimers());

const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("useActivityPoll", () => {
  it("fetches immediately then every 10 seconds", async () => {
    const fetcher = vi.fn().mockResolvedValue(response);
    const { result } = renderHook(() => useActivityPoll(fetcher));
    await flush(0);
    expect(result.current.data).toEqual(response);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await flush(9_999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await flush(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("pauses while hidden and refetches at once when visible again", async () => {
    const fetcher = vi.fn().mockResolvedValue(response);
    renderHook(() => useActivityPoll(fetcher));
    await flush(0);
    await act(async () => setVisibility("hidden"));
    await flush(60_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => setVisibility("visible"));
    await flush(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("backs off 10/20/40/60/60 seconds on failure and resets after a success", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("down"));
    const { result } = renderHook(() => useActivityPoll(fetcher));
    await flush(0);
    expect(result.current.failed).toBe(true);
    for (const [delay, calls] of [[10_000, 2], [20_000, 3], [40_000, 4], [60_000, 5], [60_000, 6]] as const) {
      await flush(delay - 1);
      expect(fetcher).toHaveBeenCalledTimes(calls - 1);
      await flush(1);
      expect(fetcher).toHaveBeenCalledTimes(calls);
    }
    fetcher.mockResolvedValue(response);
    await flush(60_000);
    expect(result.current.failed).toBe(false);
    await flush(10_000);
    expect(fetcher).toHaveBeenCalledTimes(8);
  });

  it("stops and reports disabled on 404", async () => {
    const fetcher = vi.fn().mockRejectedValue(new ApiHttpError(404, undefined));
    const { result } = renderHook(() => useActivityPoll(fetcher));
    await flush(0);
    await flush(120_000);
    expect(result.current.disabled).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("stops on 401", async () => {
    const fetcher = vi.fn().mockRejectedValue(new ApiHttpError(401, undefined));
    renderHook(() => useActivityPoll(fetcher));
    await flush(120_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("stops polling on unmount", async () => {
    const fetcher = vi.fn().mockResolvedValue(response);
    const { unmount } = renderHook(() => useActivityPoll(fetcher));
    await flush(0);
    unmount();
    await flush(60_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
