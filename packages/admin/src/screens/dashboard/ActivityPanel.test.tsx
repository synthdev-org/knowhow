import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ActivityPanel } from "./ActivityPanel";

const full = {
  generatedAt: "2026-12-17T12:10:00.000Z",
  syncsInFlight: [
    { connectorInstance: "acme", containerKey: "ARCH", source: "confluence", mode: "full", cadence: "sweep", startedAt: "2026-12-17T12:07:05.000Z", pagesDeliveredThisRun: 1234, documentsDelivered: 412, documentsFailed: 0, lastProgressAt: "2026-12-17T12:09:30.000Z" },
  ],
  queries: { lastMinute: 7, lastHour: 100, errorsLastHour: 2, p50Ms: 40, p95Ms: 900 },
  indexing: { chunksLastHour: 321, chunksLast24h: 1000 },
  llm: { callsLastHour: 12, totalTokensLastHour: 5000, costLastHour: 1.5 },
};

let body: unknown;
let status: number;
const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  body = full;
  status = 200;
  fetchImpl.mockClear();
});
afterEach(() => vi.useRealTimers());

async function mount() {
  render(<ActivityPanel apiDeps={{ fetchImpl }} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
}

describe("ActivityPanel", () => {
  it("renders the tiles and the running sync row", async () => {
    await mount();
    expect(screen.getByText("Queries / min").parentElement).toHaveTextContent("7");
    expect(screen.getByText("Query p95").parentElement).toHaveTextContent("900 ms");
    expect(screen.getByText("Query errors (1h)").parentElement).toHaveTextContent("2");
    expect(screen.getByText("Chunks indexed (1h)").parentElement).toHaveTextContent("321");
    expect(screen.getByText("LLM calls (1h)").parentElement).toHaveTextContent("12 · $1.50");
    expect(screen.getByText("acme / ARCH")).toBeInTheDocument();
    expect(screen.getByText("2m 55s")).toBeInTheDocument();
    expect(screen.getByText("1,234 pages")).toBeInTheDocument();
  });

  it("shows the calm empty state when nothing is syncing", async () => {
    body = { ...full, syncsInFlight: [] };
    await mount();
    expect(screen.getByText("Nothing is syncing right now")).toBeInTheDocument();
  });

  it("shows Unavailable only for a null block", async () => {
    body = { ...full, queries: null, syncsInFlight: null };
    await mount();
    expect(screen.getByText("Queries / min").parentElement).toHaveTextContent("Unavailable");
    expect(screen.getByText("Chunks indexed (1h)").parentElement).toHaveTextContent("321");
    expect(screen.getByText("Running now").parentElement).toHaveTextContent("Unavailable");
  });

  it("polls again after 10 seconds and updates the numbers", async () => {
    await mount();
    body = { ...full, queries: { ...full.queries, lastMinute: 9 } };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Queries / min").parentElement).toHaveTextContent("9");
  });

  it("keeps the live-region text stable across ticks that change only numbers", async () => {
    await mount();
    const region = screen.getByRole("status");
    const before = region.textContent;
    body = { ...full, queries: { ...full.queries, lastMinute: 50 } };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(region.textContent).toBe(before);
    expect(before).toBe("1 sync running. Search errors in the last hour.");
    body = { ...full, syncsInFlight: [] };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(region.textContent).toBe("0 syncs running. Search errors in the last hour.");
  });

  it("renders nothing when the feature is off (404)", async () => {
    status = 404;
    body = { error: "not found" };
    await mount();
    expect(screen.queryByText("Activity")).not.toBeInTheDocument();
  });

  it("warns when a refresh fails but keeps the last data", async () => {
    await mount();
    status = 500;
    body = { error: "x" };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByRole("alert")).toHaveTextContent("out of date");
    expect(screen.getByText("acme / ARCH")).toBeInTheDocument();
  });

  it("shows documents delivered, failed documents, and time since last activity", async () => {
    body = { ...full, syncsInFlight: [{ ...full.syncsInFlight[0]!, documentsFailed: 3 }] };
    await mount();
    expect(screen.getByText(/412 \(3 failed\)/)).toBeInTheDocument();
    expect(screen.getByText("Last activity 30s ago")).toBeInTheDocument();
    expect(screen.queryByText(/Stalled/)).not.toBeInTheDocument();
  });

  it("flags a run with no progress for over five minutes as stalled, with text, not colour alone, and announces it", async () => {
    body = { ...full, syncsInFlight: [{ ...full.syncsInFlight[0]!, lastProgressAt: "2026-12-17T12:04:00.000Z" }] };
    await mount();
    expect(screen.getByText("Stalled: no progress for 6m 0s")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("1 sync has stopped making progress");
  });

  it("does not call a run stalled at exactly five minutes of quiet", async () => {
    body = { ...full, syncsInFlight: [{ ...full.syncsInFlight[0]!, lastProgressAt: "2026-12-17T12:05:00.000Z" }] };
    await mount();
    expect(screen.queryByText(/Stalled/)).not.toBeInTheDocument();
    expect(screen.getByText("Last activity 5m 0s ago")).toBeInTheDocument();
  });

  it("keeps the live region quiet while a healthy run's counts and last-activity time change", async () => {
    await mount();
    const region = screen.getByRole("status");
    const before = region.textContent;
    body = { ...full, generatedAt: "2026-12-17T12:10:10.000Z", syncsInFlight: [{ ...full.syncsInFlight[0]!, documentsDelivered: 500 }] };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(region.textContent).toBe(before);
  });
});
