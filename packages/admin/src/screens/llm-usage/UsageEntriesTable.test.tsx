import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { UsageLogEntryDto } from "@knowhow/accounts/http-contract";

import { compareUsageEntries, isUsageEntryFilterActive, UsageEntriesTable, type UsageEntryFilterState } from "./UsageEntriesTable";

function entry(overrides: Partial<UsageLogEntryDto> = {}): UsageLogEntryDto {
  return {
    id: "entry-1",
    provider: "openai",
    model: "gpt-4o",
    host: "api.openai.com",
    callSite: "wiki_page_synthesis",
    inputTokens: 100,
    outputTokens: 50,
    cachedInputTokens: null,
    costUsd: 0.5,
    latencyMs: 250,
    status: "success",
    errorType: null,
    createdAt: "2026-08-20T12:00:00.000Z",
    ...overrides,
  };
}

function baseProps(overrides: Partial<Parameters<typeof UsageEntriesTable>[0]> = {}) {
  return {
    loading: false,
    error: null,
    onRetry: vi.fn(),
    entries: [entry()],
    sortColumn: "createdAt" as const,
    sortDirection: "descending" as const,
    onSort: vi.fn(),
    filters: {} as UsageEntryFilterState,
    onFiltersChange: vi.fn(),
    providerOptions: ["openai", "anthropic"],
    modelOptions: ["gpt-4o"],
    callSiteOptions: ["wiki_page_synthesis"],
    hasNextPage: false,
    onNextPage: vi.fn(),
    range: { from: "2026-08-14T00:00:00.000Z", to: "2026-08-21T00:00:00.000Z" },
    ...overrides,
  };
}

describe("compareUsageEntries", () => {
  it("sorts ascending by createdAt", () => {
    const a = entry({ id: "a", createdAt: "2026-08-20T12:00:00.000Z" });
    const b = entry({ id: "b", createdAt: "2026-08-21T12:00:00.000Z" });
    expect(compareUsageEntries(a, b, "createdAt", "ascending")).toBeLessThan(0);
    expect(compareUsageEntries(a, b, "createdAt", "descending")).toBeGreaterThan(0);
  });

  it("sorts by costUsd, ranking an unpriced (null) cost after a known cost regardless of direction", () => {
    // null means "no priced cost data" (e.g. an unpriced model), not "$0" —
    // code-review finding: coercing both to 0 ranked unpriced rows
    // alongside genuinely-free rows instead of distinctly.
    const a = entry({ id: "a", costUsd: null });
    const b = entry({ id: "b", costUsd: 5 });
    expect(compareUsageEntries(a, b, "costUsd", "ascending")).toBeGreaterThan(0);
    expect(compareUsageEntries(a, b, "costUsd", "descending")).toBeGreaterThan(0);
    expect(compareUsageEntries(b, a, "costUsd", "ascending")).toBeLessThan(0);
  });

  it("sorts by costUsd, treating two unpriced (null) costs as equal", () => {
    const a = entry({ id: "a", costUsd: null });
    const b = entry({ id: "b", costUsd: null });
    expect(compareUsageEntries(a, b, "costUsd", "ascending")).toBe(0);
  });

  it("sorts by provider/model/callSite/status alphabetically", () => {
    const a = entry({ id: "a", provider: "anthropic" });
    const b = entry({ id: "b", provider: "openai" });
    expect(compareUsageEntries(a, b, "provider", "ascending")).toBeLessThan(0);
  });

  it("sorts numerically by inputTokens/outputTokens/latencyMs", () => {
    const a = entry({ id: "a", inputTokens: 10, outputTokens: 5, latencyMs: 100 });
    const b = entry({ id: "b", inputTokens: 20, outputTokens: 15, latencyMs: 300 });
    expect(compareUsageEntries(a, b, "inputTokens", "ascending")).toBeLessThan(0);
    expect(compareUsageEntries(a, b, "outputTokens", "ascending")).toBeLessThan(0);
    expect(compareUsageEntries(a, b, "latencyMs", "ascending")).toBeLessThan(0);
  });
});

describe("isUsageEntryFilterActive", () => {
  it("is false when no filter field is set", () => {
    expect(isUsageEntryFilterActive({})).toBe(false);
  });

  it("is true when any single filter field is set", () => {
    expect(isUsageEntryFilterActive({ provider: "openai" })).toBe(true);
    expect(isUsageEntryFilterActive({ model: "gpt-4o" })).toBe(true);
    expect(isUsageEntryFilterActive({ callSite: "wiki_page_synthesis" })).toBe(true);
    expect(isUsageEntryFilterActive({ status: "error" })).toBe(true);
  });
});

describe("UsageEntriesTable", () => {
  it("renders a neutral OK badge for a success row and a danger Error badge (with errorType) for an error row", () => {
    render(
      <UsageEntriesTable
        {...baseProps({
          entries: [entry({ id: "s1", status: "success" }), entry({ id: "e1", status: "error", errorType: "timeout" })],
        })}
      />,
    );

    expect(screen.getByText("OK")).toBeInTheDocument();
    expect(screen.getByText("Error · Timeout")).toBeInTheDocument();
  });

  it("falls back to the raw errorType string instead of rendering \"undefined\" for a value the client's label map doesn't recognize (code-review finding — a server/client version skew scenario)", () => {
    render(
      <UsageEntriesTable
        {...baseProps({
          entries: [entry({ id: "e1", status: "error", errorType: "quota_exceeded" as UsageLogEntryDto["errorType"] })],
        })}
      />,
    );

    expect(screen.getByText("Error · quota_exceeded")).toBeInTheDocument();
  });

  it("calls onFiltersChange with the updated field when a filter Select changes, leaving other fields untouched", async () => {
    const onFiltersChange = vi.fn();
    const user = userEvent.setup();
    render(<UsageEntriesTable {...baseProps({ filters: { model: "gpt-4o" }, onFiltersChange })} />);

    await user.selectOptions(screen.getByLabelText("Provider"), "openai");

    expect(onFiltersChange).toHaveBeenCalledWith({ model: "gpt-4o", provider: "openai" });
  });

  it("calls onFiltersChange with status omitted when the status Select is reset to 'All statuses'", async () => {
    const onFiltersChange = vi.fn();
    const user = userEvent.setup();
    render(<UsageEntriesTable {...baseProps({ filters: { status: "error" }, onFiltersChange })} />);

    await user.selectOptions(screen.getByLabelText("Status"), "All statuses");

    expect(onFiltersChange).toHaveBeenCalledWith({});
  });

  it("shows 'Clear filters' only when a filter is active, and clears every field when clicked", async () => {
    const onFiltersChange = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<UsageEntriesTable {...baseProps({ filters: {} })} />);

    expect(screen.queryByRole("button", { name: "Clear filters" })).not.toBeInTheDocument();

    rerender(<UsageEntriesTable {...baseProps({ filters: { provider: "openai" }, onFiltersChange })} />);
    await user.click(screen.getByRole("button", { name: "Clear filters" }));

    expect(onFiltersChange).toHaveBeenCalledWith({});
  });

  it("renders the filtered-to-zero EmptyState with distinct copy and a working Clear filters control", async () => {
    const onFiltersChange = vi.fn();
    const user = userEvent.setup();
    render(<UsageEntriesTable {...baseProps({ entries: [], filters: { status: "error" }, onFiltersChange })} />);

    expect(screen.getByText("No calls match the current filters")).toBeInTheDocument();
    const clearButtons = screen.getAllByRole("button", { name: "Clear filters" });
    await user.click(clearButtons[clearButtons.length - 1]!);

    expect(onFiltersChange).toHaveBeenCalledWith({});
  });

  it("renders the zero-usage EmptyState (no filters active) with its own distinct copy and no Clear filters control", () => {
    render(<UsageEntriesTable {...baseProps({ entries: [], filters: {} })} />);

    expect(screen.getByText("No calls in this range")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear filters" })).not.toBeInTheDocument();
  });

  it("renders a loading skeleton and suppresses the table while loading", () => {
    render(<UsageEntriesTable {...baseProps({ loading: true })} />);

    expect(screen.getByLabelText("Loading usage entries")).toBeInTheDocument();
    expect(screen.queryByText("OK")).not.toBeInTheDocument();
  });

  it("renders an Alert+Retry on error, calling onRetry when clicked", async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup();
    render(<UsageEntriesTable {...baseProps({ error: "The server is temporarily unavailable. Try again shortly.", onRetry })} />);

    expect(screen.getByRole("alert")).toHaveTextContent(/unable to load/i);
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("disables the Next control when there is no next page, and invokes onNextPage when there is", async () => {
    const onNextPage = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<UsageEntriesTable {...baseProps({ hasNextPage: false })} />);

    expect(screen.getByRole("button", { name: "Next page" })).toHaveAttribute("aria-disabled", "true");

    rerender(<UsageEntriesTable {...baseProps({ hasNextPage: true, onNextPage })} />);
    await user.click(screen.getByRole("button", { name: "Next page" }));

    expect(onNextPage).toHaveBeenCalledTimes(1);
  });

  it("calls onSort with the clicked column when a sortable header is clicked", async () => {
    const onSort = vi.fn();
    const user = userEvent.setup();
    render(<UsageEntriesTable {...baseProps({ onSort })} />);

    await user.click(screen.getByRole("button", { name: /cost/i }));

    expect(onSort).toHaveBeenCalledWith("costUsd");
  });

  it("marks the active sort column's header with aria-sort", () => {
    render(<UsageEntriesTable {...baseProps({ sortColumn: "latencyMs", sortDirection: "ascending" })} />);

    expect(screen.getByRole("columnheader", { name: /latency/i })).toHaveAttribute("aria-sort", "ascending");
    expect(screen.getByRole("columnheader", { name: /^provider/i })).toHaveAttribute("aria-sort", "none");
  });
});

describe("UsageEntriesTable — Export CSV (WP5)", () => {
  it("builds the export request from exactly the table's current filter/date-range state — no drift", async () => {
    const triggerDownload = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <UsageEntriesTable
        {...baseProps({
          filters: { provider: "openai", model: "gpt-4o", callSite: "wiki_page_synthesis", status: "error" },
          range: { from: "2026-08-01T00:00:00.000Z", to: "2026-08-09T00:00:00.000Z" },
          exportDeps: { triggerDownload },
        })}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Export CSV" }));

    await waitFor(() => expect(triggerDownload).toHaveBeenCalledTimes(1));
    const url = new URL(triggerDownload.mock.calls[0]![0] as string, "http://localhost");
    expect(url.pathname).toBe("/api/accounts/llm-usage/entries/export.csv");
    expect(Object.fromEntries(url.searchParams.entries())).toEqual({
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-09T00:00:00.000Z",
      provider: "openai",
      model: "gpt-4o",
      callSite: "wiki_page_synthesis",
      status: "error",
    });
  });

  it("omits filter params that aren't currently active, using only the active date range when no filters are set", async () => {
    const triggerDownload = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <UsageEntriesTable
        {...baseProps({
          filters: {},
          range: { from: "2026-08-14T00:00:00.000Z", to: "2026-08-21T00:00:00.000Z" },
          exportDeps: { triggerDownload },
        })}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Export CSV" }));

    await waitFor(() => expect(triggerDownload).toHaveBeenCalledTimes(1));
    const url = new URL(triggerDownload.mock.calls[0]![0] as string, "http://localhost");
    expect(Object.fromEntries(url.searchParams.entries())).toEqual({
      from: "2026-08-14T00:00:00.000Z",
      to: "2026-08-21T00:00:00.000Z",
    });
  });

  it("shows a loading state on the Export CSV button until the download is reported started, then returns to normal", async () => {
    let resolveDownload!: () => void;
    const triggerDownload = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        resolveDownload = resolve;
      }),
    );
    const user = userEvent.setup();
    render(<UsageEntriesTable {...baseProps({ exportDeps: { triggerDownload } })} />);

    const exportButton = screen.getByRole("button", { name: "Export CSV" });
    await user.click(exportButton);

    expect(screen.getByRole("button", { name: "Exporting…" })).toBeDisabled();

    resolveDownload();

    await waitFor(() => expect(screen.getByRole("button", { name: "Export CSV" })).not.toBeDisabled());
  });

  it("renders an Alert with the failure reason when triggering the download rejects", async () => {
    const triggerDownload = vi.fn().mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    render(<UsageEntriesTable {...baseProps({ exportDeps: { triggerDownload } })} />);

    await user.click(screen.getByRole("button", { name: "Export CSV" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/Export CSV: unable to start/);
  });
});
