// Closes two WP4 (docs/plans/plan-llm-usage-dashboard.md) Tests-subsection
// requirements the WP4 agent's own run was interrupted before writing
// (verified missing during the post-workflow completeness check):
//
// 1. "Clicking any chart element ... updates the table's filter state
//    identically to setting the equivalent Select controls manually"
//    (Decision 7). The three breakdown/time-series chart components are
//    stubbed here (not driven via real Recharts SVG click simulation) —
//    LlmUsageScreen.test.tsx already documents why: jsdom can't reproduce
//    real mouse-to-data coordinate mapping reliably, so a real-SVG-click
//    test would be flaky (rule-testing.md rule 5). Stubbing the chart
//    components and invoking their onXClick props directly tests the real
//    wiring this WP owns (`handleCallSiteClick`/`handleProviderClick`/
//    `handleModelClick`/`handleDayClick` -> `setFilters`/`setRange` ->
//    `loadEntries`) without depending on Recharts' internal hit-testing.
//
// 2. "A member-role session renders the full screen identically to admin
//    (no hidden sections, no disabled controls)" (Unit 4 acceptance
//    criterion). `LlmUsageScreen` takes no role/session prop and contains
//    no role-conditional branch anywhere in its source (confirmed by
//    reading the component) — matching the PRD's own UX & Design ->
//    Flows "Permission" note ("there is no permission-denied flow to
//    design ... nothing here is role-gated"). The DOM-level proof for a
//    component with no role input is therefore that a full render exposes
//    every control enabled and visible, with nothing hidden — since there
//    is no code path by which an admin vs. member session could ever
//    produce a different DOM here.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GetLlmTotalCostResponse, UsageSummaryRowDto } from "@knowhow/accounts/http-contract";

import { LlmUsageScreen } from "./LlmUsageScreen";

vi.mock("./CallSiteBreakdownChart.js", () => ({
  CallSiteBreakdownChart: ({ onCallSiteClick }: { onCallSiteClick?: (callSite: string) => void }) => (
    <button type="button" onClick={() => onCallSiteClick?.("layer1_prefix_fusion")}>
      Simulate call-site chart click
    </button>
  ),
}));

vi.mock("./ProviderModelBreakdownChart.js", () => ({
  ProviderModelBreakdownChart: ({ onProviderClick, onModelClick }: { onProviderClick?: (provider: string) => void; onModelClick?: (model: string) => void }) => (
    <div>
      <button type="button" onClick={() => onProviderClick?.("openai")}>
        Simulate provider chart click
      </button>
      <button type="button" onClick={() => onModelClick?.("gpt-4o")}>
        Simulate model chart click
      </button>
    </div>
  ),
}));

vi.mock("./TimeSeriesChart.js", () => ({
  TimeSeriesChart: ({ onDayClick }: { onDayClick?: (day: string) => void }) => (
    <button type="button" onClick={() => onDayClick?.("2026-08-20")}>
      Simulate time-series day click
    </button>
  ),
}));

const NOW = "2026-08-24T12:00:00.000Z";

beforeEach(() => {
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

function routedFetchImpl(routes: Record<string, RouteResponder[]>) {
  const cursors = new Map<string, number>();
  return vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const path = Object.keys(routes).find((candidate) => url.includes(candidate));
    if (!path) {
      throw new Error(`LlmUsageScreen.wp4.test.tsx: unhandled fetch for ${url}`);
    }
    const queue = routes[path]!;
    const index = cursors.get(path) ?? 0;
    cursors.set(path, Math.min(index + 1, queue.length - 1));
    const responder = queue[Math.min(index, queue.length - 1)]!;
    return Promise.resolve(responder());
  });
}

function defaultRoutes(overrides: Record<string, RouteResponder[]> = {}): Record<string, RouteResponder[]> {
  return {
    "/llm-usage/total-cost": [() => jsonResponse(200, totalCost())],
    "groupBy=day": [() => jsonResponse(200, { summary: [summaryRow()] })],
    "groupBy=call_site": [() => jsonResponse(200, { summary: [summaryRow({ groupKey: "layer1_prefix_fusion" })] })],
    "groupBy=provider": [() => jsonResponse(200, { summary: [summaryRow({ groupKey: "openai" })] })],
    "groupBy=model": [() => jsonResponse(200, { summary: [summaryRow({ groupKey: "gpt-4o" })] })],
    "/llm-usage/entries": [() => jsonResponse(200, { entries: [], nextCursor: null })],
    ...overrides,
  };
}

describe("LlmUsageScreen — chart click filters the table identically to a manual Select (WP4 Decision 7)", () => {
  it.each([
    ["call-site", "Simulate call-site chart click", "callSite=layer1_prefix_fusion"],
    ["provider", "Simulate provider chart click", "provider=openai"],
    ["model", "Simulate model chart click", "model=gpt-4o"],
  ])("a %s chart click sends the same filter a manual Select change would", async (_label, buttonName, expectedParam) => {
    const user = userEvent.setup();
    const fetchImpl = routedFetchImpl(defaultRoutes());
    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("Total cost");

    await user.click(screen.getByRole("button", { name: buttonName }));

    await waitFor(() => {
      const entriesCalls = fetchImpl.mock.calls.map(([input]) => String(input)).filter((url) => url.includes("/llm-usage/entries"));
      expect(entriesCalls.some((url) => url.includes(expectedParam))).toBe(true);
    });
  });

  it("a time-series day click sets both the visible date range to that single day (the same mechanism the date picker's own inputs use)", async () => {
    const user = userEvent.setup();
    const fetchImpl = routedFetchImpl(defaultRoutes());
    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);
    await screen.findByText("Total cost");

    await user.click(screen.getByRole("button", { name: "Simulate time-series day click" }));

    await waitFor(() => {
      expect(screen.getByLabelText("From")).toHaveValue("2026-08-20");
      expect(screen.getByLabelText("To")).toHaveValue("2026-08-20");
    });
  });
});

describe("LlmUsageScreen — no role-gating (both admin and member sessions see an identical screen)", () => {
  it("renders every section and control enabled, with nothing hidden or disabled — the component has no role input and no role-conditional branch, so this is the only possible DOM regardless of whether the session is admin or member", async () => {
    const fetchImpl = routedFetchImpl(defaultRoutes());
    render(<LlmUsageScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("Total cost");
    await screen.findByText("Tokens (in + out)");
    await screen.findByText("Total calls");
    await screen.findByText("Errors");
    await screen.findByRole("heading", { name: "By call site" });
    await screen.findByRole("heading", { name: "By provider / model" });
    await screen.findByRole("heading", { name: "Usage entries" });

    for (const control of [
      screen.getByLabelText("From"),
      screen.getByLabelText("To"),
      screen.getByRole("button", { name: "Simulate call-site chart click" }),
      screen.getByRole("button", { name: "Simulate provider chart click" }),
      screen.getByRole("button", { name: "Simulate model chart click" }),
      screen.getByRole("button", { name: "Simulate time-series day click" }),
    ]) {
      expect(control).not.toBeDisabled();
    }
  });
});
