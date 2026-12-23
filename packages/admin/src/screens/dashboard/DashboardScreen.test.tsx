// The `/admin` dashboard summary (docs/specs/spec-connector-health.md
// Decision 5, plan-deliver-connector-health.md WP4).
//
// `DashboardScreen` issues the SAME two reads `ConnectorsScreen` already
// issues (`GET /connectors/health`, `GET /connectors/webhook-health`) as two
// independent fetches — every `fetchImpl` below is URL-routed
// (`routedFetchImpl`, copied from `ConnectorsScreen.test.tsx`) rather than a
// bare sequential `mockResolvedValueOnce` chain, since a chain would
// silently hand one family's queued response to the other's call depending
// on call order.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { DashboardScreen } from "./DashboardScreen";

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
 * exhausted). Copied from `ConnectorsScreen.test.tsx` for the same reason:
 * this screen also issues two independent, differently-routed fetches on
 * mount. */
function routedFetchImpl(routes: Record<string, RouteResponder[]>) {
  const cursors = new Map<string, number>();
  return vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    // The Activity section is covered by ActivityPanel.test.tsx; here it is "off".
    if (url.includes("/activity")) return Promise.resolve(jsonResponse(404, { error: "not found" }));
    const path = Object.keys(routes).find((candidate) => url.includes(candidate));
    if (!path) {
      throw new Error(`DashboardScreen.test.tsx: unhandled fetch for ${url}`);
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

describe("DashboardScreen", () => {
  it("shows a loading skeleton while both initial fetches are in flight", () => {
    const fetchImpl = routedFetchImpl({
      "/connectors/health": [() => new Promise<Response>(() => {})],
      "/connectors/webhook-health": [() => new Promise<Response>(() => {})],
    });

    render(<DashboardScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading dashboard summary")).toBeInTheDocument();
  });

  it("shows the zero/zero breakdown when neither family has any container needing attention", async () => {
    const fetchImpl = routedFetchImpl({
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: [connector({ status: "healthy" })] })],
      "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: [webhookContainer()] })],
    });

    render(<DashboardScreen apiDeps={{ fetchImpl }} />);

    const pullStat = await screen.findByText("Pull connectors");
    expect(pullStat.parentElement).toHaveTextContent("0");
    const webhookStat = await screen.findByText("Webhook connectors");
    expect(webhookStat.parentElement).toHaveTextContent("0");
    expect(await screen.findByText(/0 connectors need attention/)).toBeInTheDocument();

    const urls = fetchImpl.mock.calls.map((call) => call[0] as string);
    expect(urls).toContain("/api/accounts/connectors/health");
    expect(urls).toContain("/api/accounts/connectors/webhook-health");
  });

  it("computes the pull-count/webhook-count breakdown from a mix of healthy, errored, and quarantined containers across both families", async () => {
    const connectors = [
      connector({ containerKey: "HEALTHY", status: "healthy" }),
      connector({ containerKey: "ERRORED", status: "recent_error", lastError: "transient failure" }),
      connector({ containerKey: "QUARANTINED", status: "quarantined", quarantined: true, lastError: "auth failed" }),
      connector({ containerKey: "NEVER", status: "never_synced", cursor: null, lastIncrementalAt: null, lastSweepAt: null }),
    ];
    const webhookContainers = [
      webhookContainer({ containerId: "healthy", name: "Healthy feed" }),
      webhookContainer({ containerId: "parked", name: "Parked feed", parkedCount: 3 }),
    ];
    const fetchImpl = routedFetchImpl({
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: connectors })],
      "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: webhookContainers })],
    });

    render(<DashboardScreen apiDeps={{ fetchImpl }} />);

    // 2 of 4 pull-connector rows need attention (errored + quarantined;
    // never-synced is explicitly excluded — never-synced != quarantined !=
    // errored, per UX & Design -> Flows).
    const pullStat = await screen.findByText("Pull connectors");
    expect(pullStat.parentElement).toHaveTextContent("2");
    // 1 of 2 webhook containers needs attention (parked events).
    const webhookStat = await screen.findByText("Webhook connectors");
    expect(webhookStat.parentElement).toHaveTextContent("1");
    expect(await screen.findByText(/3 connectors need attention/)).toBeInTheDocument();
  });

  it("renders the succeeding pull-connector count plus an inline alert for the webhook family when only the webhook fetch fails", async () => {
    const fetchImpl = routedFetchImpl({
      "/connectors/health": [
        () =>
          jsonResponse(200, {
            connectorHealth: [connector({ containerKey: "QUARANTINED", status: "quarantined", quarantined: true, lastError: "auth failed" })],
          }),
      ],
      "/connectors/webhook-health": [() => jsonResponse(503, { error: "unavailable" }), EMPTY_WEBHOOK_RESPONSE],
    });

    render(<DashboardScreen apiDeps={{ fetchImpl }} />);

    // The succeeding family's real count still renders.
    const pullStat = await screen.findByText("Pull connectors");
    expect(pullStat.parentElement).toHaveTextContent("1");

    // The failed family renders as an inline alert with its own retry, not
    // a substituted zero count and not a blocked dashboard.
    expect(screen.queryByText("Webhook connectors")).not.toBeInTheDocument();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/webhook connectors.*unable to load/i);

    // No conflated total is shown while one side has failed.
    expect(screen.queryByText(/connectors? need attention/)).not.toBeInTheDocument();
  });

  it("renders the succeeding webhook-container count plus an inline alert for the pull family when only the pull fetch fails", async () => {
    const fetchImpl = routedFetchImpl({
      "/connectors/health": [() => jsonResponse(503, { error: "unavailable" }), EMPTY_CONNECTOR_RESPONSE],
      "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: [webhookContainer({ parkedCount: 4 })] })],
    });

    render(<DashboardScreen apiDeps={{ fetchImpl }} />);

    const webhookStat = await screen.findByText("Webhook connectors");
    expect(webhookStat.parentElement).toHaveTextContent("1");

    expect(screen.queryByText("Pull connectors")).not.toBeInTheDocument();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/pull connectors.*unable to load/i);
  });

  it("independently retries only the failed family when that family's own retry is clicked", async () => {
    const fetchImpl = routedFetchImpl({
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: [] })],
      "/connectors/webhook-health": [() => jsonResponse(503, { error: "unavailable" }), () => jsonResponse(200, { webhookHealth: [webhookContainer()] })],
    });
    const user = userEvent.setup();

    render(<DashboardScreen apiDeps={{ fetchImpl }} />);

    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("Webhook connectors")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Only the webhook route was re-issued — the pull-connector route was
    // called exactly once (its own family never failed).
    const pullCalls = fetchImpl.mock.calls.filter((call) => (call[0] as string).includes("/connectors/health") && !(call[0] as string).includes("webhook"));
    expect(pullCalls).toHaveLength(1);
  });

  it("keeps showing the succeeding family's Stat while the other family's own retry is still in flight", async () => {
    let resolveWebhookRetry: (() => void) | undefined;
    const webhookRetryPromise = new Promise<Response>((resolve) => {
      resolveWebhookRetry = () => resolve(jsonResponse(200, { webhookHealth: [webhookContainer()] }));
    });
    const fetchImpl = routedFetchImpl({
      "/connectors/health": [() => jsonResponse(200, { connectorHealth: [] })],
      "/connectors/webhook-health": [() => jsonResponse(503, { error: "unavailable" }), () => webhookRetryPromise],
    });
    const user = userEvent.setup();

    render(<DashboardScreen apiDeps={{ fetchImpl }} />);

    // Initial load settles: pull connectors succeeded, webhook failed.
    expect(await screen.findByText("Pull connectors")).toBeInTheDocument();
    await screen.findByRole("alert");

    await user.click(screen.getByRole("button", { name: /retry/i }));

    // While the webhook retry is still in flight, the pull family's already-
    // loaded Stat must remain visible — the whole dashboard must NOT revert
    // to the full-page loading skeleton (that would hide it).
    expect(screen.queryByLabelText("Loading dashboard summary")).not.toBeInTheDocument();
    expect(screen.getByText("Pull connectors")).toBeInTheDocument();

    resolveWebhookRetry?.();
    expect(await screen.findByText("Webhook connectors")).toBeInTheDocument();
    expect(screen.getByText("Pull connectors")).toBeInTheDocument();
  });

  it("shows a single danger alert with a manual retry (no auto-retry) when both families fail on initial load", async () => {
    const fetchImpl = routedFetchImpl({
      "/connectors/health": [() => jsonResponse(503, { error: "unavailable" }), () => jsonResponse(200, { connectorHealth: [] })],
      "/connectors/webhook-health": [() => jsonResponse(503, { error: "unavailable" }), EMPTY_WEBHOOK_RESPONSE],
    });
    const user = userEvent.setup();

    render(<DashboardScreen apiDeps={{ fetchImpl }} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Unable to load the connector health summary.");
    const retryButton = screen.getByRole("button", { name: /retry/i });
    expect(retryButton).toBeInTheDocument();

    // No auto-retry: the alert stays up and the count of calls made so far
    // (one per route) doesn't grow on its own.
    const callsBeforeRetry = fetchImpl.mock.calls.filter((call) => !(call[0] as string).includes("/activity")).length;
    expect(callsBeforeRetry).toBe(2);

    await user.click(retryButton);

    expect(await screen.findByText("Pull connectors")).toBeInTheDocument();
    expect(await screen.findByText("Webhook connectors")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  describe("attention list", () => {
    const attention = async (rows: unknown[], webhooks: unknown[] = []) => {
      const fetchImpl = routedFetchImpl({
        "/connectors/health": [() => jsonResponse(200, { connectorHealth: rows })],
        "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: webhooks })],
      });
      render(<DashboardScreen apiDeps={{ fetchImpl }} />);
      await screen.findByText("Pull connectors");
    };

    it("names each connector needing attention with its state, failure count, reason and a link to the Connectors screen", async () => {
      await attention([
        connector({ connectorInstance: "a", containerKey: "x", status: "recent_error", lastRunOutcome: "failed", consecutiveFailures: 1 }),
        connector({ connectorInstance: "b", containerKey: "y", status: "recent_error", lastRunOutcome: "completed_with_errors", consecutiveFailures: 3 }),
        connector({ connectorInstance: "c", containerKey: "z", status: "quarantined", quarantined: true, consecutiveFailures: 10 }),
        connector({ connectorInstance: "ok", containerKey: "fine", status: "healthy" }),
      ]);
      const region = screen.getByRole("region", { name: "Connectors needing attention" });
      const items = within(region).getAllByRole("listitem");
      expect(items).toHaveLength(3);
      expect(items[0]).toHaveTextContent("a / x");
      expect(items[0]).toHaveTextContent("Failed run");
      expect(items[0]).toHaveTextContent("1 failed attempt · Retrying automatically");
      expect(items[1]).toHaveTextContent("Completed with errors");
      expect(items[2]).toHaveTextContent("Quarantined");
      expect(items[2]).toHaveTextContent("10 failed attempts · Needs you");
      expect(within(items[0]!).getByRole("link", { name: "View details for a / x" })).toHaveAttribute("href", "/admin/connectors");
      expect(region).not.toHaveTextContent("ok / fine");
    });

    it("includes webhook containers needing attention, and still keeps the total count", async () => {
      await attention([], [webhookContainer({ parkedCount: 2, lastError: "x" })]);
      expect(screen.getByRole("region", { name: "Connectors needing attention" })).toHaveTextContent("Zapier feed");
      expect(screen.getByText("1 connector needs attention")).toBeInTheDocument();
    });

    it("keeps one family's attention items and flags only the family whose fetch failed", async () => {
      const fetchImpl = routedFetchImpl({
        "/connectors/health": [() => jsonResponse(503, { error: "unavailable" })],
        "/connectors/webhook-health": [() => jsonResponse(200, { webhookHealth: [webhookContainer({ parkedCount: 2, lastError: "x" })] })],
      });
      render(<DashboardScreen apiDeps={{ fetchImpl }} />);
      expect(await screen.findByRole("region", { name: "Connectors needing attention" })).toHaveTextContent("Zapier feed");
      expect(screen.getByRole("alert")).toHaveTextContent(/pull connectors/i);
    });

    it("renders no list when nothing needs attention", async () => {
      await attention([connector({ status: "healthy" })]);
      expect(screen.queryByRole("region", { name: "Connectors needing attention" })).not.toBeInTheDocument();
    });
  });
});
