// Direct-props coverage for ConfluencePagesPanel — the presentational half
// of the Confluence Pages report screen split
// (docs/plans/plan-manage-confluence-index.md WP4's own Tests subsection).
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { ConfluencePageReportRowDto } from "@knowhow/accounts/http-contract";

import { ConfluencePagesPanel, type ConfluencePagesPanelProps } from "./ConfluencePagesPanel";

function page(overrides: Partial<ConfluencePageReportRowDto> = {}): ConfluencePageReportRowDto {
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

function baseProps(overrides: Partial<ConfluencePagesPanelProps> = {}): ConfluencePagesPanelProps {
  return {
    loading: false,
    hasLoadedOnce: true,
    error: null,
    onRetry: () => {},
    pages: [page()],
    sortColumn: "title",
    sortDirection: "ascending",
    onSort: () => {},
    needsAttentionOnly: false,
    onToggleNeedsAttentionOnly: () => {},
    searchValue: "",
    onSearchChange: () => {},
    nextCursor: undefined,
    onNextPage: () => {},
    ...overrides,
  };
}

describe("ConfluencePagesPanel — loading/error/pagination", () => {
  it("renders Skeleton placeholders while loading", () => {
    render(<ConfluencePagesPanel {...baseProps({ loading: true, hasLoadedOnce: false, pages: [] })} />);
    expect(screen.getByLabelText("Loading Confluence pages")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("hides the search box/toggle before the very first load resolves (pre-first-load state)", () => {
    render(<ConfluencePagesPanel {...baseProps({ loading: true, hasLoadedOnce: false, pages: [] })} />);
    expect(screen.queryByLabelText("Search by title or space")).not.toBeInTheDocument();
  });

  it("keeps the search box mounted (and therefore focusable) while a SUBSEQUENT reload it triggered is in flight, instead of unmounting mid-interaction", () => {
    // Regression: a debounced keystroke (or the "needs attention only"
    // toggle, or Next page) sets `loading` true again after the first
    // successful load — the search Input/Switch must stay mounted through
    // that reload (mirroring UsageEntriesTable.tsx's filter Selects, which
    // are never gated on `loading` at all), or the admin loses keyboard
    // focus out of the box they're actively typing into on every pause.
    render(<ConfluencePagesPanel {...baseProps({ loading: true, hasLoadedOnce: true, pages: [], searchValue: "arch" })} />);
    expect(screen.getByLabelText("Search by title or space")).toBeInTheDocument();
  });

  it("renders a danger Alert with a Retry button on error, and calls onRetry when clicked", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(<ConfluencePagesPanel {...baseProps({ error: "Failed to load Confluence pages.", pages: [], onRetry })} />);

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load Confluence pages.");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("disables the Next pagination control when nextCursor is undefined, and enables + fires onNextPage when it is set", async () => {
    const user = userEvent.setup();
    const onNextPage = vi.fn();
    const { rerender } = render(<ConfluencePagesPanel {...baseProps({ nextCursor: undefined, onNextPage })} />);
    expect(screen.getByRole("button", { name: "Next page" })).toHaveAttribute("aria-disabled", "true");

    rerender(<ConfluencePagesPanel {...baseProps({ nextCursor: "cursor-2", onNextPage })} />);
    const nextButton = screen.getByRole("button", { name: "Next page" });
    expect(nextButton).toHaveAttribute("aria-disabled", "false");
    await user.click(nextButton);
    expect(onNextPage).toHaveBeenCalledTimes(1);
  });
});

describe("ConfluencePagesPanel — three distinct empty states", () => {
  it("renders the zero-pages-configured EmptyState when there is no filter/search active and zero rows", () => {
    render(<ConfluencePagesPanel {...baseProps({ pages: [], needsAttentionOnly: false, searchValue: "" })} />);
    expect(screen.getByText("No Confluence pages in scope")).toBeInTheDocument();
    expect(screen.queryByText("No pages need attention right now")).not.toBeInTheDocument();
    // The search box/toggle are hidden in this state — nothing is
    // configured at all, so there is nothing to filter or search yet.
    expect(screen.queryByLabelText("Search by title or space")).not.toBeInTheDocument();
  });

  it("renders a distinct 'needs attention filtered to zero' EmptyState with a working Clear filter action, not the zero-configured copy", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<ConfluencePagesPanel {...baseProps({ pages: [], needsAttentionOnly: true, searchValue: "", onToggleNeedsAttentionOnly: onToggle })} />);

    expect(screen.getByText("No pages need attention right now")).toBeInTheDocument();
    expect(screen.queryByText("No Confluence pages in scope")).not.toBeInTheDocument();
    // The controls stay visible/usable in this state (unlike zero-configured).
    expect(screen.getByLabelText("Search by title or space")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("renders a distinct search-yielded-zero EmptyState naming the active term, with a working Clear search action, even when needsAttentionOnly is also on", async () => {
    const user = userEvent.setup();
    const onSearchChange = vi.fn();
    render(
      <ConfluencePagesPanel
        {...baseProps({ pages: [], needsAttentionOnly: true, searchValue: "zzz-no-match", onSearchChange })}
      />,
    );

    // The heading's curly quotes surround the term as separate text nodes
    // (`&ldquo;{term}&rdquo;`) — matched against the containing element's
    // full text content rather than an exact node-level string.
    expect(
      screen.getByText(
        (_content, element) =>
          element?.tagName === "DIV" &&
          element.children.length === 0 &&
          (element.textContent?.startsWith("No pages match") ?? false) &&
          (element.textContent?.includes("zzz-no-match") ?? false),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("No pages need attention right now")).not.toBeInTheDocument();
    expect(screen.queryByText("No Confluence pages in scope")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(onSearchChange).toHaveBeenCalledWith("");
  });
});

describe("ConfluencePagesPanel — row status derivation", () => {
  it("renders 'Never indexed' for a row with no successful attempt, distinct from 'Failed'", () => {
    render(
      <ConfluencePagesPanel
        {...baseProps({
          pages: [
            page({ sourceId: "p-never", title: "Never Attempted OK", lastSuccessAt: null }),
            page({
              sourceId: "p-failed",
              title: "Failing Page",
              lastAttemptedAt: "2026-08-20T00:00:00.000Z",
              lastSuccessAt: "2026-08-19T00:00:00.000Z",
              lastError: "connection reset",
            }),
            page({ sourceId: "p-ok", title: "Healthy Page" }),
          ],
        })}
      />,
    );

    const neverRow = screen.getByTestId("confluence-page-row-p-never");
    expect(neverRow).toHaveTextContent("Never indexed");

    const failedRow = screen.getByTestId("confluence-page-row-p-failed");
    expect(failedRow).toHaveTextContent("Failed");
    expect(failedRow).toHaveTextContent("connection reset");

    const okRow = screen.getByTestId("confluence-page-row-p-ok");
    expect(okRow).toHaveTextContent("Indexed");
  });

  it("renders a page's title as a link to its sourceUrl", () => {
    render(<ConfluencePagesPanel {...baseProps({ pages: [page({ title: "Runbook", sourceUrl: "https://example.com/101" })] })} />);
    const link = screen.getByRole("link", { name: "Runbook" });
    expect(link).toHaveAttribute("href", "https://example.com/101");
  });
});

describe("ConfluencePagesPanel — sortable headers", () => {
  it("exposes aria-sort on the active column's TableCellHead and 'none' on inactive columns, and calls onSort with the clicked column", async () => {
    const user = userEvent.setup();
    const onSort = vi.fn();
    render(<ConfluencePagesPanel {...baseProps({ sortColumn: "title", sortDirection: "descending", onSort })} />);

    expect(screen.getByRole("columnheader", { name: /^title/i })).toHaveAttribute("aria-sort", "descending");
    expect(screen.getByRole("columnheader", { name: /^space/i })).toHaveAttribute("aria-sort", "none");

    await user.click(screen.getByRole("button", { name: /^space/i }));
    expect(onSort).toHaveBeenCalledWith("spaceKey");
  });
});

describe("ConfluencePagesPanel — accessible labels", () => {
  it("associates the search input with its visible label via aria-labelledby", () => {
    render(<ConfluencePagesPanel {...baseProps()} />);
    expect(screen.getByLabelText("Search by title or space")).toBeInTheDocument();
  });

  it("passes the search input's typed value through onSearchChange, not client-side row-hiding", async () => {
    const user = userEvent.setup();
    const onSearchChange = vi.fn();
    render(<ConfluencePagesPanel {...baseProps({ onSearchChange })} />);

    await user.type(screen.getByLabelText("Search by title or space"), "x");
    expect(onSearchChange).toHaveBeenCalledWith("x");
  });

  it("passes the needs-attention toggle through onToggleNeedsAttentionOnly", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<ConfluencePagesPanel {...baseProps({ onToggleNeedsAttentionOnly: onToggle })} />);

    await user.click(screen.getByRole("switch"));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});
