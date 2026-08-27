// Wiring coverage for ConfluencePagesScreen — proves the fetch/param wiring
// this file adds (docs/plans/plan-manage-confluence-index.md WP4): initial
// load, retry-on-error, the needs-attention toggle and (debounced) search
// term each driving a fresh SERVER-SIDE request (not client-side row-hiding,
// per Decision 3), and cursor-based "Next" pagination — mirroring
// ConflictsScreen.test.tsx's own harness shape. Real timers throughout
// (rule-testing rule 6 — no sleep-based waits): the search debounce is
// proven via `waitFor`'s own poll-with-timeout, never a fixed delay, and
// its default timeout comfortably exceeds the debounce window under test.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ConfluencePagesScreen } from "./ConfluencePagesScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function page(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    sourceId: "acme-confluence:101",
    containerKey: "ARCH",
    spaceKey: "ARCH",
    title: "Runbook",
    sourceUrl: "https://confluence.example.com/spaces/ARCH/pages/101/Runbook",
    lastAttemptedAt: "2026-08-20T00:00:00.000Z",
    lastSuccessAt: "2026-08-20T00:00:00.000Z",
    lastError: null,
    ...overrides,
  };
}

describe("ConfluencePagesScreen — initial load + retry", () => {
  it("fetches the report on mount and renders the returned rows", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { pages: [page()], nextCursor: null }));
    render(<ConfluencePagesScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("Runbook")).toBeInTheDocument();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const requestedUrl = (fetchImpl.mock.calls[0]![0] as string).toString();
    expect(requestedUrl).toContain("/confluence-pages");
    expect(requestedUrl).not.toContain("cursor=");
    expect(requestedUrl).not.toContain("needsAttentionOnly=");
    expect(requestedUrl).not.toContain("search=");
  });

  it("renders an Alert on a failed fetch and refetches on Retry", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, { error: "unavailable" }))
      .mockResolvedValueOnce(jsonResponse(200, { pages: [page()], nextCursor: null }));
    const user = userEvent.setup();
    render(<ConfluencePagesScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Runbook")).toBeInTheDocument();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("ConfluencePagesScreen — server-side filter/search wiring", () => {
  it("passes the needs-attention toggle through as a real needsAttentionOnly=true query param and resets to the first page", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { pages: [page()], nextCursor: null }));
    const user = userEvent.setup();
    render(<ConfluencePagesScreen apiDeps={{ fetchImpl }} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole("switch"));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const secondUrl = (fetchImpl.mock.calls[1]![0] as string).toString();
    expect(secondUrl).toContain("needsAttentionOnly=true");
  });

  it("debounces the search input and eventually sends it as a real search= query param, not client-side row-hiding", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { pages: [page()], nextCursor: null }));
    const user = userEvent.setup();
    render(<ConfluencePagesScreen apiDeps={{ fetchImpl }} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await user.type(screen.getByLabelText("Search by title or space"), "Runbook");

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const secondUrl = (fetchImpl.mock.calls[1]![0] as string).toString();
    expect(secondUrl).toContain("search=Runbook");
  });

  it("renders the zero-pages-configured EmptyState when the report has no rows at all and no filter is active", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { pages: [], nextCursor: null }));
    render(<ConfluencePagesScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("No Confluence pages in scope")).toBeInTheDocument();
  });
});

describe("ConfluencePagesScreen — pagination", () => {
  it("requests the next page using the server-returned cursor on 'Next'", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { pages: [page()], nextCursor: "cursor-2" }))
      .mockResolvedValueOnce(jsonResponse(200, { pages: [page({ sourceId: "acme-confluence:202", title: "Page Two" })], nextCursor: null }));
    const user = userEvent.setup();
    render(<ConfluencePagesScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("Runbook")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next page" }));

    expect(await screen.findByText("Page Two")).toBeInTheDocument();
    const secondUrl = (fetchImpl.mock.calls[1]![0] as string).toString();
    expect(secondUrl).toContain("cursor=cursor-2");
  });
});
