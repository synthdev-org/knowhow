// docs/plans/plan-llm-usage-dashboard.md WP3's own Tests subsection.
// System time is pinned (see beforeEach below) so the picker's default
// last-7-days range — and every fetch URL/assertion built from it — is
// deterministic rather than depending on the real wall clock.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GetLlmTotalCostResponse, UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import * as needsAttention from "./needs-attention";
import { clampDateRange, LlmUsageScreen, type DateRange } from "./LlmUsageScreen";

const NOW = "2026-08-24T12:00:00.000Z";

beforeEach(() => {
  // Only `Date` is faked — `setTimeout`/`setInterval` stay real so
  // Testing Library's own `findBy*`/`waitFor` polling (which relies on
  // real timers) keeps working normally.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function totalCost(overrides: Partial<GetLlmTotalCostResponse> = {}): GetLlmTotalCostResponse {
  return { totalCostUsd: 12.5, totalInputTokens: 1000, totalOutputTokens: 500, callCount: 42, ...overrides };
}

function summaryRow(overrides: Partial<UsageSummaryRowDto> = {}): UsageSummaryRowDto {
  return { groupKey: "2026-08-20", inputTokens: 100, outputTokens: 50, costUsd: 1, callCount: 5, errorCount: 0, ...overrides };
}

type RouteResponder = () => Response | Promise<Response>;

/** URL-routed fetch double, copied from DashboardScreen.test.tsx — this
 * screen also issues two independent, differently-routed fetches on mount,
 * so a bare sequential mock queue would silently hand one family's response
 * to the other depending on call order. */
function routedFetchImpl(routes: Record<string, RouteResponder[]>) {
  const cursors = new Map<string, number>();
  return vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const path = Object.keys(routes).find((candidate) => url.includes(candidate));
    if (!path) {
      throw new Error(`LlmUsageScreen.test.tsx: unhandled fetch for ${url}`);
    }
    const queue = routes[path]!;
    const index = cursors.get(path) ?? 0;
    cursors.set(path, Math.min(index + 1, queue.length - 1));
    const responder = queue[Math.min(index, queue.length - 1)]!;
    return Promise.resolve(responder());
  });
}

const EMPTY_TOTAL_COST: RouteResponder = () => jsonResponse(200, totalCost({ totalCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, callCount: 0 }));
const EMPTY_SUMMARY: RouteResponder = () => jsonResponse(200, { summary: [] });
const EMPTY_ENTRIES: RouteResponder = () => jsonResponse(200, { entries: [], nextCursor: null });

/** WP4 adds three more independent fetches (call-site/provider/model
 * breakdown, drill-down entries) on top of WP3's two — every test below
 * needs a route for all five now, not just the two WP3 originally cared
 * about, or `routedFetchImpl` throws "unhandled fetch". Keyed by
 * `groupBy=<value>` rather than the shared `/llm-usage/summary` path
 * (all four `GET /llm-usage/summary` calls share that path — only the
 * `groupBy` query param distinguishes them) so each summary fetch resolves
 * against its own independent queue instead of colliding with the others. */
function defaultRoutes(overrides: Record<string, RouteResponder[]> = {}): Record<string, RouteResponder[]> {
  return {
    "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
    "groupBy=day": [EMPTY_SUMMARY],
    "groupBy=call_site": [EMPTY_SUMMARY],
    "groupBy=provider": [EMPTY_SUMMARY],
    "groupBy=model": [EMPTY_SUMMARY],
    "/llm-usage/entries": [EMPTY_ENTRIES],
    ...overrides,
  };
}

describe("clampDateRange", () => {
  it("leaves an in-bounds range unchanged when from changes", () => {
    expect(clampDateRange({ from: "2026-08-01", to: "2026-08-07" }, "from")).toEqual({ from: "2026-08-01", to: "2026-08-07" });
  });

  it("pulls to forward when a new from would put to before it", () => {
    expect(clampDateRange({ from: "2026-08-10", to: "2026-08-07" }, "from")).toEqual({ from: "2026-08-10", to: "2026-08-10" });
  });

  it("clamps to to a 90-day span when from moves further than 89 days before it", () => {
    const result = clampDateRange({ from: "2026-01-01", to: "2026-08-01" }, "from");
    expect(result.from).toBe("2026-01-01");
    expect(result.to).toBe("2026-03-31"); // 89 days after 2026-01-01
  });

  it("never lets to exceed today when from changes", () => {
    const result = clampDateRange({ from: "2026-08-24", to: "2026-12-01" }, "from");
    expect(result.to).toBe("2026-08-24");
  });

  it("pulls from backward when a new to would put it before from", () => {
    expect(clampDateRange({ from: "2026-08-10", to: "2026-08-05" }, "to")).toEqual({ from: "2026-08-05", to: "2026-08-05" });
  });

  it("clamps from to a 90-day span when to moves further than 89 days after it", () => {
    const result = clampDateRange({ from: "2026-01-01", to: "2026-08-01" }, "to");
    expect(result.to).toBe("2026-08-01");
    expect(result.from).toBe("2026-05-04"); // 89 days before 2026-08-01
  });

  it("clamps a future to down to today", () => {
    const result = clampDateRange({ from: "2026-08-01", to: "2026-12-01" }, "to");
    expect(result.to).toBe("2026-08-24");
  });

  it("clamps a future from down to today, never leaving from after to (code-review finding — previously left from unclamped, producing an inverted range)", () => {
    const result = clampDateRange({ from: "2026-12-25", to: "2026-08-20" }, "from");
    expect(result.from).toBe("2026-08-24");
    expect(result.to).toBe("2026-08-24");
    expect(dayKeyToMsForTest(result.from)).toBeLessThanOrEqual(dayKeyToMsForTest(result.to));
  });
});

function dayKeyToMsForTest(dayKey: string): number {
  return Date.parse(`${dayKey}T00:00:00.000Z`);
}

describe("LlmUsageScreen", () => {
  it("shows a loading skeleton while both initial fetches are in flight", () => {
    const fetchImpl = routedFetchImpl(
      defaultRoutes({
        "/llm-usage/total-cost": [() => new Promise<Response>(() => {})],
        "groupBy=day": [() => new Promise<Response>(() => {})],
      }),
    );

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading cost and volume")).toBeInTheDocument();
  });

  it("defaults the date range to the last 7 days and requests the 7-day trailing baseline as a SEPARATE summary fetch (code-review finding — not a single extended-range request)", async () => {
    const fetchImpl = routedFetchImpl(
      defaultRoutes({
        "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
        "groupBy=day": [() => jsonResponse(200, { summary: [summaryRow()] })],
      }),
    );

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("Total cost");

    expect(screen.getByLabelText("From")).toHaveValue("2026-08-18");
    expect(screen.getByLabelText("To")).toHaveValue("2026-08-24");

    const totalCostUrl = fetchImpl.mock.calls.map((c) => c[0] as string).find((u) => u.includes("/llm-usage/total-cost"))!;
    expect(totalCostUrl).toContain("from=2026-08-18T00%3A00%3A00.000Z");
    expect(totalCostUrl).toContain("to=2026-08-25T00%3A00%3A00.000Z");

    const summaryUrls = fetchImpl.mock.calls.map((c) => c[0] as string).filter((u) => u.includes("/llm-usage/summary") && u.includes("groupBy=day"));
    expect(summaryUrls).toHaveLength(2);

    const visibleUrl = summaryUrls.find((u) => u.includes("from=2026-08-18T00%3A00%3A00.000Z"))!;
    expect(visibleUrl).toBeDefined();
    expect(visibleUrl).toContain("to=2026-08-25T00%3A00%3A00.000Z");

    // 7 extra trailing days before the visible from (2026-08-18 - 7 = 2026-08-11),
    // requested as its own bounded (7-day-wide) request, exclusive up to the
    // visible range's own start.
    const baselineUrl = summaryUrls.find((u) => u.includes("from=2026-08-11T00%3A00%3A00.000Z"))!;
    expect(baselineUrl).toBeDefined();
    expect(baselineUrl).toContain("to=2026-08-18T00%3A00%3A00.000Z");
  });

  it("keeps every summary fetch within the server's 90-day cap even when the visible range spans the picker's own 90-day maximum (code-review finding regression test)", async () => {
    const fetchImpl = routedFetchImpl(
      defaultRoutes({
        "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
        "groupBy=day": [() => jsonResponse(200, { summary: [summaryRow()] })],
      }),
    );

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("Total cost");
    const callsBeforeWiden = fetchImpl.mock.calls.length;

    // Widen `from` to the picker's own maximum bound (89 days before `to`,
    // which stays at today) — the visible range is now exactly at Decision
    // 4's documented 90-day-span maximum. Before the fix, extending this by
    // the 7-day trailing baseline in a single request would sum to 97 days
    // and get rejected by the server's 90-day cap with a 400.
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-05-27" } });

    await waitFor(() => {
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(callsBeforeWiden);
    });

    const summaryUrls = fetchImpl.mock.calls
      .map((c) => c[0] as string)
      .filter((u) => u.includes("/llm-usage/summary") && u.includes("groupBy=day") && u.includes("2026-05"));
    expect(summaryUrls).toHaveLength(2);

    const MAX_RANGE_MS = 90 * 24 * 60 * 60 * 1000;
    for (const url of summaryUrls) {
      const parsed = new URL(url, "https://internal");
      const fromMs = Date.parse(parsed.searchParams.get("from")!);
      const toMs = Date.parse(parsed.searchParams.get("to")!);
      expect(toMs - fromMs).toBeLessThanOrEqual(MAX_RANGE_MS);
    }
  });

  it("renders KPI stats and the error count from the two independent fetches", async () => {
    // The visible-range summary request (from=2026-08-18, the default
    // last-7-days start) carries the fixture rows; the SEPARATE 7-day
    // trailing-baseline request (code-review finding — issued independently
    // rather than folded into one extended-range request) is keyed first so
    // it matches before the generic fallback, returning no rows, so the two
    // combined never double-count the same days.
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [() => jsonResponse(200, totalCost({ totalCostUsd: 12.5, totalInputTokens: 1000, totalOutputTokens: 500, callCount: 42 }))],
      "from=2026-08-18T00%3A00%3A00.000Z&to=2026-08-25T00%3A00%3A00.000Z&groupBy=day": [
        () =>
          jsonResponse(200, {
            summary: [
              summaryRow({ groupKey: "2026-08-20", errorCount: 2 }),
              summaryRow({ groupKey: "2026-08-21", errorCount: 1 }),
            ],
          }),
      ],
      "/llm-usage/summary": [EMPTY_SUMMARY],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("$12.50")).toBeInTheDocument();
    expect(await screen.findByText("1,500")).toBeInTheDocument(); // tokens in + out
    expect(await screen.findByText("42")).toBeInTheDocument();
    expect(await screen.findByText("3")).toBeInTheDocument(); // error count
  });

  it("renders the zero-usage EmptyState when both fetches succeed with zero calls", async () => {
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [EMPTY_TOTAL_COST],
      "/llm-usage/summary": [EMPTY_SUMMARY],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("No LLM usage recorded")).toBeInTheDocument();
    expect(screen.getByText("No LLM usage recorded in this range.")).toBeInTheDocument();
    expect(screen.queryByText("Total cost")).not.toBeInTheDocument();
  });

  it("still surfaces a failed independent section's Alert+Retry even when the KPI/summary sections report zero usage (code-review finding — isZeroUsage previously hid the whole results block)", async () => {
    const fetchImpl = routedFetchImpl(
      defaultRoutes({
        "/llm-usage/total-cost": [EMPTY_TOTAL_COST],
        "groupBy=day": [EMPTY_SUMMARY],
        "groupBy=call_site": [() => jsonResponse(503, { error: "unavailable" })],
      }),
    );

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("No LLM usage recorded")).toBeInTheDocument();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/by call site.*unable to load/i);
  });

  it("renders an inline Alert+Retry for the cost/volume section without blocking the usage-over-time section", async () => {
    const fetchImpl = routedFetchImpl(
      defaultRoutes({
        "/llm-usage/total-cost": [() => jsonResponse(503, { error: "unavailable" }), () => jsonResponse(200, totalCost())],
        "groupBy=day": [() => jsonResponse(200, { summary: [summaryRow()] })],
      }),
    );

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/cost & volume.*unable to load/i);
    // The succeeding section still renders its own real data.
    expect(screen.getByText("Errors")).toBeInTheDocument();
    expect(screen.queryByText("Total cost")).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("Total cost")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps other already-loaded sections mounted while retrying just the cost/volume section (code-review finding — `bothLoaded` previously gated the entire lower Stack, unmounting the call-site/provider-model/entries sections during an unrelated retry)", async () => {
    let resolveRetry: (value: Response) => void = () => {};
    const retryPromise = new Promise<Response>((resolve) => {
      resolveRetry = resolve;
    });
    const fetchImpl = routedFetchImpl(
      defaultRoutes({
        "/llm-usage/total-cost": [() => jsonResponse(503, { error: "unavailable" }), () => retryPromise],
      }),
    );

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/cost & volume.*unable to load/i);
    expect(screen.getByText("By call site")).toBeInTheDocument();
    expect(screen.getByText("Usage entries")).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /retry/i }));

    // The retry's own section is back in its loading state, but the two
    // independent sections that already finished loading must stay mounted
    // rather than being torn down by the unrelated retry.
    expect(screen.getByText("By call site")).toBeInTheDocument();
    expect(screen.getByText("Usage entries")).toBeInTheDocument();

    resolveRetry(jsonResponse(200, totalCost()));
    expect(await screen.findByText("Total cost")).toBeInTheDocument();
  });

  it("renders an inline Alert+Retry for the usage-over-time section without blocking the cost/volume section", async () => {
    const fetchImpl = routedFetchImpl(
      defaultRoutes({
        "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
        "groupBy=day": [() => jsonResponse(503, { error: "unavailable" }), () => jsonResponse(200, { summary: [summaryRow()] })],
      }),
    );

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/usage over time.*unable to load/i);
    expect(screen.getByText("Total cost")).toBeInTheDocument();
    expect(screen.queryByText("Errors")).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("Errors")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // Deliberately mocks `computeSpikeFlags` (owned by this same package) to
  // force a synchronous throw — normally against rule-testing rule 4, but
  // verified there is no realistic malformed `UsageSummaryRowDto[]` that
  // reaches a genuine throw here: every date computed from fetched data
  // flows through NaN-safe comparisons (an unparseable `groupKey` yields
  // `NaN` timestamps that just compare `false`, never a thrown
  // `RangeError`) rather than an actual exception. This test exists to
  // prove the section's Alert+Retry fallback still activates if that
  // invariant is ever broken by a future edit to the formula — the same
  // "honest judgment call over a fabricated test" precedent this feature's
  // own CASL-rejection tests already document (see llm-usage-handlers.test.ts).
  it("renders the same Alert+Retry treatment as a fetch failure when needs-attention.ts throws synchronously over successfully-fetched data", async () => {
    const spy = vi.spyOn(needsAttention, "computeSpikeFlags").mockImplementation(() => {
      throw new Error("spike formula bug");
    });

    const fetchImpl = routedFetchImpl(
      defaultRoutes({
        "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
        "groupBy=day": [() => jsonResponse(200, { summary: [summaryRow()] })],
      }),
    );

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/usage over time.*unable to load/i);
    // The cost/volume section, whose own fetch succeeded and never touches
    // needs-attention.ts, still renders its real data.
    expect(screen.getByText("Total cost")).toBeInTheDocument();

    spy.mockRestore();
  });

  it("updates both fetches' date-range query params when the from date changes", async () => {
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
      "/llm-usage/summary": [() => jsonResponse(200, { summary: [summaryRow()] })],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("Total cost");

    // `userEvent.type` doesn't reliably drive native `<input type="date">`
    // segmented editing across environments — a direct `change` event
    // (what the browser itself dispatches once a full date is committed)
    // is the standard RTL substitute for date/color/range inputs.
    const fromInput = screen.getByLabelText("From");
    fireEvent.change(fromInput, { target: { value: "2026-08-20" } });

    await waitFor(() => {
      const urls = fetchImpl.mock.calls.map((c) => c[0] as string);
      expect(urls.some((u) => u.includes("/llm-usage/total-cost") && u.includes("from=2026-08-20T00%3A00%3A00.000Z"))).toBe(true);
    });
  });

  it("does not let a stale total-cost response overwrite a newer request's result (code-review finding — race-condition guard)", async () => {
    let resolveStale: (response: Response) => void = () => {};
    const stalePromise = new Promise<Response>((resolve) => {
      resolveStale = resolve;
    });
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [() => stalePromise, () => jsonResponse(200, totalCost({ totalCostUsd: 99.99 }))],
      "/llm-usage/summary": [() => jsonResponse(200, { summary: [summaryRow()] })],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    // Change the range before the initial (slow, still-pending) total-cost
    // fetch resolves — this fires a second, newer total-cost request.
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-08-20" } });

    expect(await screen.findByText("$99.99")).toBeInTheDocument();

    // The stale first request finally resolves with a DIFFERENT value — it
    // must be discarded, not clobber the newer, already-rendered result.
    resolveStale(jsonResponse(200, totalCost({ totalCostUsd: 1.23 })));
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByText("$99.99")).toBeInTheDocument();
    expect(screen.queryByText("$1.23")).not.toBeInTheDocument();
  });

  it("clears the drill-down table's stale Next-page cursor synchronously when the range changes, before the reset fetch resolves (code-review finding — stale-cursor pagination race)", async () => {
    const entry = {
      id: "entry-1",
      provider: "openai",
      model: "gpt-4o",
      host: "api.openai.com",
      callSite: "layer1_prefix_fusion",
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: null,
      costUsd: 1,
      latencyMs: 200,
      status: "success",
      errorType: null,
      createdAt: "2026-08-20T00:00:00.000Z",
    };
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
      "/llm-usage/summary": [() => jsonResponse(200, { summary: [summaryRow()] })],
      "/llm-usage/entries": [() => jsonResponse(200, { entries: [entry], nextCursor: "cursor-1" })],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("Total cost");

    const nextButton = await screen.findByRole("button", { name: "Next page" });
    await waitFor(() => {
      expect(nextButton).toHaveAttribute("aria-disabled", "false");
    });

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-08-20" } });

    // Asserted synchronously, right after the range-changing event and
    // before any `await`/`waitFor` — the stale cursor from the OLD range
    // must already be cleared in THIS SAME render, not only once the reset
    // fetch's response eventually arrives. A "Next" click landing in the
    // window before that fetch resolves would otherwise send the new
    // range/filters together with a cursor computed under the old ones.
    expect(nextButton).toHaveAttribute("aria-disabled", "true");
  });

  it("renders an em dash for a null total cost (no priced calls in range) instead of $0.00 or NaN", async () => {
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [() => jsonResponse(200, totalCost({ totalCostUsd: null }))],
      "/llm-usage/summary": [() => jsonResponse(200, { summary: [summaryRow()] })],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("Total cost")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("updates both fetches' date-range query params when the to date changes", async () => {
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
      "/llm-usage/summary": [() => jsonResponse(200, { summary: [summaryRow()] })],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("Total cost");

    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-08-22" } });

    await waitFor(() => {
      const urls = fetchImpl.mock.calls.map((c) => c[0] as string);
      // The exclusive upper bound is the day after the picked (inclusive) to.
      expect(urls.some((u) => u.includes("/llm-usage/total-cost") && u.includes("to=2026-08-23T00%3A00%3A00.000Z"))).toBe(true);
    });
    expect(screen.getByLabelText("To")).toHaveValue("2026-08-22");
  });

  it("ignores a cleared from input (an empty string, not a valid date) rather than issuing a malformed fetch", async () => {
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
      "/llm-usage/summary": [() => jsonResponse(200, { summary: [summaryRow()] })],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("Total cost");
    const callsBeforeClear = fetchImpl.mock.calls.length;

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "" } });

    // Still the default range, and no new fetch was triggered.
    expect(screen.getByLabelText("From")).toHaveValue("2026-08-18");
    expect(fetchImpl.mock.calls.length).toBe(callsBeforeClear);
  });

  it("ignores a cleared to input (an empty string, not a valid date) rather than issuing a malformed fetch", async () => {
    const fetchImpl = routedFetchImpl({
      "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
      "/llm-usage/summary": [() => jsonResponse(200, { summary: [summaryRow()] })],
    });

    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("Total cost");
    const callsBeforeClear = fetchImpl.mock.calls.length;

    fireEvent.change(screen.getByLabelText("To"), { target: { value: "" } });

    expect(screen.getByLabelText("To")).toHaveValue("2026-08-24");
    expect(fetchImpl.mock.calls.length).toBe(callsBeforeClear);
  });
});
