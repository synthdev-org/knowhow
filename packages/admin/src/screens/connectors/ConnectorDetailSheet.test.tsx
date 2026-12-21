// Every state of the diagnostics sheet (spec-connector-health.md amendment,
// "Diagnostic detail"): documents loading / empty / one / many / failing to
// load while the counts stay, long error text, transient vs persistent,
// never-synced and first-run, a run in flight, quarantine, member vs admin,
// copy confirmation, Escape + focus return. Fetch is the only fake (a port).
import { useState } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { ConnectorHealthSummaryDto } from "@knowhow/accounts/http-contract";

import { ConnectorDetailSheet } from "./ConnectorDetailSheet";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function row(overrides: Partial<ConnectorHealthSummaryDto> = {}): ConnectorHealthSummaryDto {
  return {
    connectorInstance: "acme",
    containerKey: "ARCH",
    status: "recent_error",
    cursor: "c",
    lastIncrementalAt: "2026-12-17T12:00:00.000Z",
    lastSweepAt: null,
    lastError: "acme:page-7: Entity failed to be updated: 3",
    consecutiveFailures: 2,
    quarantined: false,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 400,
    lastRunDocumentsFailed: 12,
    lastRunOutcome: "completed_with_errors",
    errorClass: "transient",
    updatedAt: "2026-12-17T12:00:00.000Z",
    ...overrides,
  };
}

const doc = (n: number) => ({ sourceId: `acme:page-${n}`, title: `Page ${n}`, lastAttemptedAt: "2026-12-17T12:00:00.000Z", lastError: "boom", errorClass: "transient" });

interface Net {
  docs?: () => Response | Promise<Response>;
  activity?: unknown;
}

function fetchFor({ docs = () => json(200, { documents: [], total: 0 }), activity }: Net = {}) {
  return vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/activity")) return Promise.resolve(activity ? json(200, activity) : json(404, { error: "not found" }));
    if (url.includes("/failing-documents")) return Promise.resolve(docs());
    throw new Error(`unhandled ${url}`);
  });
}

const running = (delivered: number) => ({
  generatedAt: "2026-12-17T12:10:00.000Z",
  syncsInFlight: [{ connectorInstance: "acme", containerKey: "ARCH", source: "confluence", mode: "full", cadence: "sweep", startedAt: "2026-12-17T12:00:00.000Z", pagesDeliveredThisRun: 0, documentsDelivered: delivered, documentsFailed: 0, lastProgressAt: "2026-12-17T12:09:00.000Z" }],
  queries: null,
  indexing: null,
  llm: null,
});

function mount(opts: { row?: ConnectorHealthSummaryDto; isAdmin?: boolean; net?: Net; onRetry?: () => void; onClearQuarantine?: () => void; onClose?: () => void; retryState?: { submitting: boolean; error: string | null; requestedAt: string | null } } = {}) {
  const fetchImpl = fetchFor(opts.net);
  render(
    <ConnectorDetailSheet
      row={opts.row ?? row()}
      isAdmin={opts.isAdmin ?? true}
      retryState={opts.retryState}
      onClose={opts.onClose ?? (() => {})}
      onRetry={opts.onRetry ?? (() => {})}
      onClearQuarantine={opts.onClearQuarantine ?? (() => {})}
      apiDeps={{ fetchImpl }}
    />,
  );
  return fetchImpl;
}

describe("ConnectorDetailSheet", () => {
  it("shows a loading state for the document list while the counts are already visible", async () => {
    mount({ net: { docs: () => new Promise<Response>(() => {}) } });
    expect(screen.getByLabelText("Loading failing documents")).toBeInTheDocument();
    expect(screen.getByText("Documents delivered").nextElementSibling).toHaveTextContent("400");
    expect(screen.getByText("Documents failed").nextElementSibling).toHaveTextContent("12");
  });

  it("shows a calm empty state with zero failing documents", async () => {
    mount();
    expect(await screen.findByText("No documents are failing right now.")).toBeInTheDocument();
  });

  it("lists one failing document with its source id and title", async () => {
    mount({ net: { docs: () => json(200, { documents: [doc(1)], total: 1 }) } });
    expect(await screen.findByText("acme:page-1")).toBeInTheDocument();
    expect(screen.getByText("(Page 1)")).toBeInTheDocument();
    expect(screen.queryByText(/and \d+ more/)).not.toBeInTheDocument();
  });

  it("lists the first ten and says 'and N more' for the rest, asking the server for ten", async () => {
    const fetchImpl = mount({ net: { docs: () => json(200, { documents: Array.from({ length: 10 }, (_, i) => doc(i + 1)), total: 15 }) } });
    expect(await screen.findByText("and 5 more")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    const url = String(fetchImpl.mock.calls.find(([u]) => String(u).includes("failing-documents"))![0]);
    expect(url).toContain("limit=10");
    expect(url).toContain("connectorInstance=acme");
    expect(url).toContain("containerKey=ARCH");
  });

  it("flags only the documents section when that list fails, keeps the counts, and can retry", async () => {
    const user = userEvent.setup();
    let fail = true;
    mount({ net: { docs: () => (fail ? json(503, { error: "unavailable" }) : json(200, { documents: [doc(1)], total: 1 })) } });
    expect(await screen.findByText(/Could not load the document list/)).toBeInTheDocument();
    expect(screen.getByText("Documents delivered").nextElementSibling).toHaveTextContent("400");
    expect(screen.getByText("Documents failed").nextElementSibling).toHaveTextContent("12");
    fail = false;
    await user.click(screen.getByRole("button", { name: "Retry loading documents" }));
    expect(await screen.findByText("acme:page-1")).toBeInTheDocument();
  });

  it("tags a known database-contention error as transient and explains it", async () => {
    mount();
    const group = screen.getByRole("group", { name: "Last error" });
    expect(within(group).getByText("Transient")).toBeInTheDocument();
    expect(within(group).getByText(/usually clears on the next attempt/)).toBeInTheDocument();
  });

  it("tags any other error as persistent", async () => {
    mount({ row: row({ errorClass: "persistent", lastError: "auth failed" }) });
    expect(within(screen.getByRole("group", { name: "Last error" })).getByText("Persistent")).toBeInTheDocument();
  });

  it("renders a very long unbroken error wrapped, not truncated", async () => {
    const long = "x".repeat(5000);
    mount({ row: row({ lastError: long }) });
    const block = screen.getByText(long);
    expect(block).toHaveClass("whitespace-pre-wrap", "break-words");
    expect(block).not.toHaveClass("truncate");
  });

  it("explains a never-synced connector that is on its first run, and disables Retry while it runs", async () => {
    mount({ row: row({ status: "never_synced", lastError: null, errorClass: null, lastRunOutcome: null, lastIncrementalAt: null, lastRunDocumentsDelivered: 0, lastRunDocumentsFailed: 0 }), net: { activity: running(412) } });
    expect(await screen.findByText("First sync in progress.")).toHaveAttribute("role", "status");
    // The changing count must stay outside the live region.
    expect(screen.getByText("412 documents delivered so far.")).not.toHaveAttribute("role");
    expect(screen.getByRole("button", { name: "Retry sync now" })).toBeDisabled();
    expect(screen.getByText("Retry is unavailable while a sync is running.")).toBeInTheDocument();
  });

  it("says never synced with no run as waiting for the first sync, with Retry enabled", async () => {
    mount({ row: row({ status: "never_synced", lastError: null, errorClass: null, lastRunOutcome: null, consecutiveFailures: 0 }) });
    expect(screen.getByText("Waiting for its first sync.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry sync now" })).toBeEnabled();
  });

  it("shows Clear quarantine only for a quarantined row, and calls through", async () => {
    const user = userEvent.setup();
    const onClearQuarantine = vi.fn();
    mount({ row: row({ status: "quarantined", quarantined: true, lastRunOutcome: "failed" }), onClearQuarantine });
    await user.click(screen.getByRole("button", { name: "Clear quarantine" }));
    expect(onClearQuarantine).toHaveBeenCalledOnce();
  });

  it("hides Clear quarantine when the row is not quarantined", () => {
    mount();
    expect(screen.queryByRole("button", { name: "Clear quarantine" })).not.toBeInTheDocument();
  });

  it("gives a member the counts and Copy diagnostics, but no admin actions and no document request", async () => {
    const fetchImpl = mount({ isAdmin: false, row: row({ status: "quarantined", quarantined: true }) });
    expect(screen.queryByRole("button", { name: "Retry sync now" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear quarantine" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy diagnostics" })).toBeInTheDocument();
    expect(screen.getByText(/available to admins/)).toBeInTheDocument();
    // Let the async work the sheet starts (the activity poll) settle, then assert the absence once.
    await waitFor(() => expect(fetchImpl.mock.calls.some(([u]) => String(u).includes("activity"))).toBe(true));
    await act(async () => {});
    expect(fetchImpl.mock.calls.some(([u]) => String(u).includes("failing-documents"))).toBe(false);
  });

  it("calls onRetry, and shows the in-flight and error text from retry state", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    mount({ onRetry, retryState: { submitting: false, error: "Too many attempts. Wait a moment and try again.", requestedAt: null } });
    await user.click(screen.getByRole("button", { name: "Retry sync now" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveTextContent("Too many attempts");
  });

  it("copies a plain-text report and confirms in a polite live region", async () => {
    const user = userEvent.setup();
    mount({ net: { docs: () => json(200, { documents: [doc(1)], total: 1 }) } });
    await screen.findByText("acme:page-1");
    await user.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect(await navigator.clipboard.readText()).toContain("Connector: acme / ARCH");
    const live = screen.getByText("Diagnostics copied to the clipboard.");
    expect(live).toHaveAttribute("aria-live", "polite");
  });

  it("reports a clipboard failure instead of failing silently", async () => {
    const user = userEvent.setup();
    mount();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("denied"));
    await user.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect(await screen.findByText(/Could not copy/)).toBeInTheDocument();
  });

  it("closes on Escape and returns focus to the element that opened it", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          {open ? <ConnectorDetailSheet row={row()} isAdmin onClose={() => setOpen(false)} onRetry={() => {}} onClearQuarantine={() => {}} retryState={undefined} apiDeps={{ fetchImpl: fetchFor() }} /> : null}
        </>
      );
    }
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open" });
    await user.click(opener);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});
