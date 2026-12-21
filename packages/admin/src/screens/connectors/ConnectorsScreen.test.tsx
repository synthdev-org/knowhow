// Combined wiring + rendering coverage for ConnectorsScreen/ConnectorsPanel
// (docs/specs/spec-connector-health.md Decision 1/2/3/5/6 — no separate
// ConnectorsPanel.test.tsx exists for WP2/WP3 per plan-deliver-connector-
// health.md's own Tests subsection; this one file covers the loading/empty/
// error/never-synced/filter/aria-sort states plus the fetch wiring for BOTH
// sections, mirroring ConflictsScreen.test.tsx's harness).
//
// The screen now issues TWO independent fetches on mount (`GET
// /connectors/health` and, per WP3, `GET /connectors/webhook-health`) — every
// `fetchImpl` below is URL-routed (`routedFetchImpl`) rather than a bare
// sequential `mockResolvedValueOnce` chain, since a chain would silently hand
// the pull-connector section's queued response to the webhook section's
// call (or vice versa) depending on call order.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ConnectorsScreen } from "./ConnectorsScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function connector(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    connectorInstance: "acme-confluence",
    containerKey: "ARCH",
    status: "healthy",
    cursor: "cursor-1",
    lastIncrementalAt: "2026-08-01T00:00:00.000Z",
    lastSweepAt: null,
    lastError: null,
    consecutiveFailures: 0,
    quarantined: false,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 0,
    lastRunDocumentsFailed: 0,
    lastRunOutcome: null,
    errorClass: null,
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

function webhookContainer(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    containerId: "container-1",
    name: "Zapier feed",
    lastReceivedAt: "2026-08-05T00:00:00.000Z",
    lastDeliveredAt: "2026-08-05T00:00:05.000Z",
    lastError: null,
    lastErrorAt: null,
    parkedCount: 0,
    ...overrides,
  };
}

type RouteResponder = () => Response | Promise<Response>;

/** URL-routed fetch double — matches each call against the first route path
 * that appears as a substring of the request URL, and serves that route's
 * own queue in order (repeating the last queued responder once the queue is
 * exhausted, so a route callers don't care about — e.g. an empty webhook
 * response, in a pull-connector-focused test — needs only one entry). */
function routedFetchImpl(routes: Record<string, RouteResponder[]>) {
  const cursors = new Map<string, number>();
  return vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const path = Object.keys(routes).find((candidate) => url.includes(candidate));
    if (!path) {
      throw new Error(`ConnectorsScreen.test.tsx: unhandled fetch for ${url}`);
    }
    const queue = routes[path]!;
    const index = cursors.get(path) ?? 0;
    cursors.set(path, Math.min(index + 1, queue.length - 1));
    const responder = queue[Math.min(index, queue.length - 1)]!;
    return Promise.resolve(responder());
  });
}

const EMPTY_WEBHOOK_RESPONSE: RouteResponder = () => jsonResponse(200, { webhookHealth: [] });
const EMPTY_CONNECTOR_RESPONSE: RouteResponder = () => jsonResponse(200, { connectorHealth: [] });
// WP5 (docs/specs/spec-connector-health.md Decision 3): ConnectorsScreen now
// also fetches `GET /session` on `load()` (same `isAdmin`-resolution
// mechanism `MembersScreen`/`ConflictsScreen` already use), so every route
// map below needs a "/session" entry too, or `routedFetchImpl` throws
// "unhandled fetch". None of THIS file's own tests care about role-gating
// (that lives in ConnectorsPanel.test.tsx, driven directly by props) — every
// route map defaults to "admin" so the existing assertions' behavior is
// unchanged.
const ADMIN_SESSION_RESPONSE: RouteResponder = () => jsonResponse(200, { userId: "user-1", tenantId: "tenant-1", role: "admin" });

describe("ConnectorsScreen — Data sources (pull connectors)", () => {
  it("shows a loading skeleton while the initial fetch is in flight", () => {
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => new Promise<Response>(() => {})],
      "/connectors/webhook-health": [() => new Promise<Response>(() => {})],
    });

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading connector health")).toBeInTheDocument();
  });

  it("fetches GET /api/accounts/connectors/health on mount and renders the resulting rows", async () => {
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: [connector()] })],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
    });

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("acme-confluence")).toBeInTheDocument();
    expect(screen.getByText("ARCH")).toBeInTheDocument();
    expect(screen.getByText("Healthy")).toBeInTheDocument();

    const urls = fetchImpl.mock.calls.map((call) => call[0] as string);
    expect(urls).toContain("/api/accounts/connectors/health");
    expect(urls).toContain("/api/accounts/connectors/webhook-health");
  });

  it("maps a failed fetch to a danger alert with a retry action, and recovers on retry", async () => {
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => jsonResponse(503, { error: "unavailable" }), () => jsonResponse(200, { connectorHealth: [connector()] })],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("The server is temporarily unavailable. Try again shortly.");

    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("acme-confluence")).toBeInTheDocument();
  });

  it("renders a zero-configured EmptyState pointing at connector setup when the tenant has no rows at all", async () => {
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [EMPTY_CONNECTOR_RESPONSE],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
    });

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("No data-source connectors configured")).toBeInTheDocument();
  });

  it("renders a 'Never synced' row for a container with cursor IS NULL and no timestamps, not a false-positive needs-attention badge", async () => {
    const neverSynced = connector({
      containerKey: "FRESH",
      status: "never_synced",
      cursor: null,
      lastIncrementalAt: null,
      lastSweepAt: null,
    });
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: [neverSynced] })],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
    });

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    const row = await screen.findByTestId("connector-row-acme-confluence-FRESH");
    expect(within(row).getByText("Never synced")).toBeInTheDocument();
    // "Never synced" renders with the same neutral tone as "Recent error" —
    // the important assertion is it does NOT render as "Quarantined"
    // (danger) — a false-positive needs-attention signal.
    expect(within(row).queryByText("Quarantined")).not.toBeInTheDocument();
    // The "Last synced" cell shows the blank-value placeholder, not a
    // second redundant "Never synced" string — the badge alone carries that
    // label (Decision 6: label text, not color alone, is the signal).
    expect(within(row).getAllByText("Never synced")).toHaveLength(1);
  });

  it("the 'needs attention only' filter hides healthy/never-synced rows and keeps quarantined/errored ones", async () => {
    const rows = [
      connector({ containerKey: "HEALTHY", status: "healthy" }),
      connector({ containerKey: "QUARANTINED", status: "quarantined", quarantined: true, lastError: "auth failed" }),
    ];
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: rows })],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("HEALTHY");
    expect(screen.getByText("QUARANTINED")).toBeInTheDocument();

    await user.click(screen.getAllByRole("switch", { name: /needs attention only/i })[0]!);

    expect(screen.queryByText("HEALTHY")).not.toBeInTheDocument();
    expect(screen.getByText("QUARANTINED")).toBeInTheDocument();
  });

  it("the 'needs attention only' filter, toggled on with zero matching rows, renders a distinct EmptyState with a visible way to clear the filter", async () => {
    const rows = [connector({ containerKey: "HEALTHY", status: "healthy" })];
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: rows })],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("HEALTHY");
    await user.click(screen.getAllByRole("switch", { name: /needs attention only/i })[0]!);

    expect(await screen.findByText("No connectors need attention right now")).toBeInTheDocument();
    const clearButton = screen.getByRole("button", { name: /clear filter/i });
    expect(clearButton).toBeInTheDocument();

    await user.click(clearButton);

    expect(await screen.findByText("HEALTHY")).toBeInTheDocument();
  });

  it("a sortable column header renders as a focusable element exposing aria-sort, and toggling sort updates that attribute", async () => {
    const rows = [connector({ containerKey: "B" }), connector({ containerKey: "A" })];
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: rows })],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("B");

    // aria-sort lives on the columnheader cell (not the button inside it) —
    // aria-sort is only a supported property of the columnheader/rowheader
    // roles, not the button role (SonarQube typescript:S6811).
    const containerHeader = screen.getByRole("columnheader", { name: /^container/i });
    expect(containerHeader).toHaveAttribute("aria-sort", "none");
    const containerButton = within(containerHeader).getByRole("button");
    expect(containerButton.tagName).toBe("BUTTON");

    await user.click(containerButton);
    expect(containerHeader).toHaveAttribute("aria-sort", "ascending");

    // Ascending by containerKey — "A" before "B".
    const cells = screen.getAllByText(/^[AB]$/);
    expect(cells[0]).toHaveTextContent("A");

    await user.click(containerButton);
    expect(containerHeader).toHaveAttribute("aria-sort", "descending");
  });
});

// Regression coverage for the fix (code review finding — connectors/health
// WP7): a prior revision showed the same unconditional success Toast after
// "Clear quarantine" regardless of whether the post-clear quiet re-fetch
// (refreshConnectorsQuietly) itself succeeded — since that re-fetch swallows
// its own errors, a network blip there left the row showing its stale
// "Quarantined" badge while the Toast told the admin the clear had fully
// taken effect. The fix threads the refresh's own success/failure into the
// Toast text.
describe("ConnectorsScreen — Clear quarantine toast reflects the post-clear refresh outcome", () => {
  const quarantined = connector({ status: "quarantined", quarantined: true, lastError: "auth failed" });

  it("shows the plain success toast when the post-clear quiet refresh succeeds", async () => {
    const user = userEvent.setup();
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
      "/clear-quarantine": [() => new Response(null, { status: 204 })],
      "/connectors/health": [
        () => jsonResponse(200, { connectorHealth: [quarantined] }),
        () => jsonResponse(200, { connectorHealth: [{ ...quarantined, status: "healthy", quarantined: false, lastError: null }] }),
      ],
    });
    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: "Clear quarantine for acme-confluence ARCH" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Confirm clear quarantine" }));

    const toast = await screen.findByRole("status");
    expect(toast).toHaveTextContent("Quarantine cleared for acme-confluence/ARCH");
    expect(toast).not.toHaveTextContent("refresh the page");
  });

  it("shows a toast noting the row may be stale when the post-clear quiet refresh itself fails", async () => {
    const user = userEvent.setup();
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
      "/clear-quarantine": [() => new Response(null, { status: 204 })],
      "/connectors/health": [
        () => jsonResponse(200, { connectorHealth: [quarantined] }),
        () => jsonResponse(503, { error: "unavailable" }),
      ],
    });
    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: "Clear quarantine for acme-confluence ARCH" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Confirm clear quarantine" }));

    const toast = await screen.findByRole("status");
    expect(toast).toHaveTextContent("Quarantine cleared for acme-confluence/ARCH");
    expect(toast).toHaveTextContent("refresh the page to see the updated status");
  });
});

// Regression coverage (bug fix — mirrors iteration 65's use-confirm-action.ts/
// iteration 69's ConflictsScreen fix for the identical class of race, applied
// here to a third, independently-implemented confirm modal that never got the
// same treatment): clicking Cancel on the "Clear quarantine" modal while the
// POST is still in flight must not silently let the mutation land anyway.
describe("ConnectorsScreen — Cancel during an in-flight Clear quarantine does not disarm it", () => {
  const quarantined = connector({ status: "quarantined", quarantined: true, lastError: "auth failed" });

  it("disables Cancel while clearing quarantine is in flight, and a click during submission does not close the modal or skip the mutation's effect", async () => {
    let resolveClear!: (response: Response) => void;
    const clearPromise = new Promise<Response>((resolve) => {
      resolveClear = resolve;
    });
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
      "/clear-quarantine": [() => clearPromise],
      "/connectors/health": [
        () => jsonResponse(200, { connectorHealth: [quarantined] }),
        () => jsonResponse(200, { connectorHealth: [{ ...quarantined, status: "healthy", quarantined: false, lastError: null }] }),
      ],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: "Clear quarantine for acme-confluence ARCH" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Confirm clear quarantine" }));

    const cancelButton = within(dialog).getByRole("button", { name: /^cancel$/i });
    await vi.waitFor(() => expect(cancelButton).toBeDisabled());

    // Clicking Cancel (or, equivalently, Escape — both wire to the same
    // handler) while the request is still in flight must not close the
    // modal — clearConnectorQuarantine has no abort mechanism, so disarming
    // here would only hide the confirm UI while the mutation still lands.
    await user.click(cancelButton);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    resolveClear(new Response(null, { status: 204 }));

    const toast = await screen.findByRole("status");
    expect(toast).toHaveTextContent("Quarantine cleared for acme-confluence/ARCH");
  });
});

describe("ConnectorsScreen — Webhook connectors (WP3)", () => {
  it("shows a loading skeleton while the initial webhook fetch is in flight", () => {
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => new Promise<Response>(() => {})],
      "/connectors/webhook-health": [() => new Promise<Response>(() => {})],
    });

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading webhook connector health")).toBeInTheDocument();
  });

  it("fetches GET /api/accounts/connectors/webhook-health on mount and renders the resulting rows as a separate section", async () => {
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [EMPTY_CONNECTOR_RESPONSE],
      "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: [webhookContainer()] })],
    });

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("Webhook connectors")).toBeInTheDocument();
    const row = await screen.findByTestId("webhook-row-container-1");
    expect(within(row).getByText("Zapier feed")).toBeInTheDocument();
    expect(within(row).getByText("Healthy")).toBeInTheDocument();

    const urls = fetchImpl.mock.calls.map((call) => call[0] as string);
    expect(urls).toContain("/api/accounts/connectors/webhook-health");
  });

  it("a container with parked events renders the 'Events parked' danger badge; a container with a recent (non-parking) error renders 'Recent error'", async () => {
    const rows = [
      webhookContainer({ containerId: "parked", name: "Parked feed", parkedCount: 3 }),
      webhookContainer({ containerId: "errored", name: "Errored feed", lastError: "delivery failed" }),
    ];
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [EMPTY_CONNECTOR_RESPONSE],
      "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: rows })],
    });

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    const parkedRow = await screen.findByTestId("webhook-row-parked");
    expect(within(parkedRow).getByText("Events parked")).toBeInTheDocument();
    const erroredRow = await screen.findByTestId("webhook-row-errored");
    expect(within(erroredRow).getByText("Recent error")).toBeInTheDocument();
  });

  it("maps a failed webhook fetch to a danger alert with a retry action, independent of the pull-connector section's own success", async () => {
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: [connector()] })],
      "/connectors/webhook-health": [() => jsonResponse(503, { error: "unavailable" }), () => jsonResponse(200, { webhookHealth: [webhookContainer()] })],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    // The pull-connector section's own real data still renders — a webhook
    // failure never blocks the other section (UX & Design → Flows).
    expect(await screen.findByText("acme-confluence")).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("The server is temporarily unavailable. Try again shortly.");

    const retryButtons = screen.getAllByRole("button", { name: /retry/i });
    await user.click(retryButtons[retryButtons.length - 1]!);

    expect(await screen.findByText("Zapier feed")).toBeInTheDocument();
  });

  it("renders a zero-configured EmptyState pointing at webhook connector setup when the tenant has no containers at all", async () => {
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [EMPTY_CONNECTOR_RESPONSE],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
    });

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText(/No webhook connectors configured\./)).toBeInTheDocument();
  });

  it("the webhook section's 'needs attention only' filter hides healthy rows and keeps parked/errored ones", async () => {
    const rows = [
      webhookContainer({ containerId: "healthy", name: "Healthy feed" }),
      webhookContainer({ containerId: "parked", name: "Parked feed", parkedCount: 2 }),
    ];
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [EMPTY_CONNECTOR_RESPONSE],
      "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: rows })],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("Healthy feed");
    expect(screen.getByText("Parked feed")).toBeInTheDocument();

    const switches = await screen.findAllByRole("switch", { name: /needs attention only/i });
    await user.click(switches[switches.length - 1]!);

    expect(screen.queryByText("Healthy feed")).not.toBeInTheDocument();
    expect(screen.getByText("Parked feed")).toBeInTheDocument();
  });

  it("the webhook section's 'needs attention only' filter, toggled on with zero matching rows, renders a distinct EmptyState with a visible way to clear the filter", async () => {
    const rows = [webhookContainer({ containerId: "healthy", name: "Healthy feed" })];
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [EMPTY_CONNECTOR_RESPONSE],
      "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: rows })],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("Healthy feed");
    const switches = await screen.findAllByRole("switch", { name: /needs attention only/i });
    await user.click(switches[switches.length - 1]!);

    expect(await screen.findByText("No connectors need attention right now")).toBeInTheDocument();
    const clearButtons = screen.getAllByRole("button", { name: /clear filter/i });
    expect(clearButtons.length).toBeGreaterThan(0);

    await user.click(clearButtons[clearButtons.length - 1]!);

    expect(await screen.findByText("Healthy feed")).toBeInTheDocument();
  });

  it("a sortable column header in the webhook section renders as a focusable element exposing aria-sort, and toggling sort updates that attribute", async () => {
    // "Last received" (not "Name", the section's DEFAULT sort column) is
    // deliberately the one under test here — mirroring the pull-connector
    // section's own test, which sorts by "Container" rather than its own
    // default "Instance" column, so `aria-sort` genuinely starts at "none".
    const rows = [
      webhookContainer({ containerId: "b", name: "B feed", lastReceivedAt: "2026-08-06T00:00:00.000Z" }),
      webhookContainer({ containerId: "a", name: "A feed", lastReceivedAt: "2026-08-01T00:00:00.000Z" }),
    ];
    const fetchImpl = routedFetchImpl({
      "/session": [ADMIN_SESSION_RESPONSE],
      "/connectors/health": [EMPTY_CONNECTOR_RESPONSE],
      "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: rows })],
    });
    const user = userEvent.setup();

    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("B feed");

    // aria-sort lives on the columnheader cell (not the button inside it) —
    // aria-sort is only a supported property of the columnheader/rowheader
    // roles, not the button role (SonarQube typescript:S6811).
    const lastReceivedHeader = screen.getByRole("columnheader", { name: /^last received/i });
    expect(lastReceivedHeader).toHaveAttribute("aria-sort", "none");
    const lastReceivedButton = within(lastReceivedHeader).getByRole("button");
    expect(lastReceivedButton.tagName).toBe("BUTTON");

    await user.click(lastReceivedButton);
    expect(lastReceivedHeader).toHaveAttribute("aria-sort", "ascending");

    // Ascending by lastReceivedAt — "A feed" (earlier) before "B feed".
    const cells = screen.getAllByText(/^[AB] feed$/);
    expect(cells[0]).toHaveTextContent("A feed");

    await user.click(lastReceivedButton);
    expect(lastReceivedHeader).toHaveAttribute("aria-sort", "descending");
  });
});

describe("ConnectorsScreen — diagnostics (Failed run / Completed with errors / Quarantined, detail sheet)", () => {
  const sick = [
    connector({ containerKey: "F", status: "recent_error", lastError: "boom", lastRunOutcome: "failed", errorClass: "persistent", nextAttemptAt: "2026-08-01T12:30:00.000Z" }),
    connector({ containerKey: "C", status: "recent_error", lastError: "acme:p1: x", lastRunOutcome: "completed_with_errors", errorClass: "persistent", lastRunDocumentsFailed: 2 }),
    connector({ containerKey: "Q", status: "quarantined", quarantined: true, lastError: "auth", lastRunOutcome: "failed", errorClass: "persistent", consecutiveFailures: 10 }),
  ];
  const routes = (role: "admin" | "member" = "admin") =>
    routedFetchImpl({
      "/session": [() => jsonResponse(200, { userId: "u", tenantId: "t", role })],
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: sick })],
      "/connectors/webhook-health": [EMPTY_WEBHOOK_RESPONSE],
      "/failing-documents": [() => jsonResponse(200, { documents: [], total: 0 })],
      "/activity": [() => jsonResponse(404, { error: "not found" })],
    });

  it("gives each state its own label and a one-sentence next step", async () => {
    render(<ConnectorsScreen apiDeps={{ fetchImpl: routes() }} />);
    const failed = await screen.findByTestId("connector-row-acme-confluence-F");
    expect(failed).toHaveTextContent("Failed run");
    expect(failed).toHaveTextContent("Retrying automatically around Aug 1, 2026, 12:30 PM UTC.");
    const partial = screen.getByTestId("connector-row-acme-confluence-C");
    expect(partial).toHaveTextContent("Completed with errors");
    expect(partial).toHaveTextContent("The run finished, but 2 documents failed.");
    const quarantined = screen.getByTestId("connector-row-acme-confluence-Q");
    expect(quarantined).toHaveTextContent("Quarantined");
    expect(quarantined).toHaveTextContent("until an admin clears the quarantine");
  });

  it("opens the detail sheet from the row, closes on Escape, and returns focus to the row's Details button", async () => {
    const user = userEvent.setup();
    render(<ConnectorsScreen apiDeps={{ fetchImpl: routes() }} />);
    const details = await screen.findByRole("button", { name: "Details for acme-confluence Q" });
    await user.click(details);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "acme-confluence / Q" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Clear quarantine" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "acme-confluence / Q" })).not.toBeInTheDocument();
    expect(details).toHaveFocus();
  });

  it("hands Clear quarantine from the sheet to the existing confirm modal", async () => {
    const user = userEvent.setup();
    render(<ConnectorsScreen apiDeps={{ fetchImpl: routes() }} />);
    await user.click(await screen.findByRole("button", { name: "Details for acme-confluence Q" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Clear quarantine" }));
    expect(await screen.findByRole("heading", { name: "Clear quarantine" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "acme-confluence / Q" })).not.toBeInTheDocument();
  });

  it("lets a member open the sheet, with no admin actions and no failing-documents request", async () => {
    const user = userEvent.setup();
    const fetchImpl = routes("member");
    render(<ConnectorsScreen apiDeps={{ fetchImpl }} />);
    await user.click(await screen.findByRole("button", { name: "Details for acme-confluence Q" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Retry sync now" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Copy diagnostics" })).toBeInTheDocument();
    expect(fetchImpl.mock.calls.some(([u]) => String(u).includes("failing-documents"))).toBe(false);
  });
});
