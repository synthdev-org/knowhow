// Direct-props coverage for ConnectorsPanel — the presentational half of the
// connectors screen split (docs/specs/spec-connector-health.md Decision 3;
// plan-deliver-connector-health.md WP5's own Tests subsection names this
// file explicitly, unlike WP2/WP3 which folded coverage into
// ConnectorsScreen.test.tsx — driving these three behaviors through props
// directly, with no fetch mocking, is simpler here than through the full
// screen): the "Clear quarantine" confirm Modal's LOCAL focus-trap/return
// (packages/ui's Modal has neither built in — this file's own
// header comment), the request-accepted/success Toast's `role="status"`/
// `aria-live="polite"`, and a `member`-role viewer rendering NO remediation
// action buttons in the DOM at all (not just visually hidden).
import { useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { ConnectorHealthSummaryDto, WebhookContainerHealthSummaryDto } from "@knowhow/accounts/http-contract";

import {
  ConnectorsPanel,
  type ConnectorRetryRowState,
  type ConnectorsPanelProps,
  type WebhookRedeliverRowState,
} from "./ConnectorsPanel";

function connector(overrides: Partial<ConnectorHealthSummaryDto> = {}): ConnectorHealthSummaryDto {
  return {
    connectorInstance: "acme-confluence",
    containerKey: "ARCH",
    status: "quarantined",
    cursor: "cursor-1",
    lastIncrementalAt: "2026-08-01T00:00:00.000Z",
    lastSweepAt: null,
    lastError: "auth failed",
    consecutiveFailures: 10,
    quarantined: true,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 0,
    lastRunDocumentsFailed: 0,
    lastRunOutcome: "failed",
    errorClass: "persistent",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

function webhookContainer(overrides: Partial<WebhookContainerHealthSummaryDto> = {}): WebhookContainerHealthSummaryDto {
  return {
    containerId: "container-1",
    name: "Zapier feed",
    lastReceivedAt: "2026-08-01T00:00:00.000Z",
    lastDeliveredAt: null,
    lastError: "delivery failed",
    lastErrorAt: "2026-08-01T00:00:01.000Z",
    parkedCount: 3,
    ...overrides,
  };
}

function baseProps(overrides: Partial<ConnectorsPanelProps> = {}): ConnectorsPanelProps {
  return {
    loading: false,
    error: null,
    onRetry: () => {},
    allConnectorsCount: 1,
    visibleConnectors: [connector()],
    sortColumn: "connectorInstance",
    sortDirection: "ascending",
    onSort: () => {},
    needsAttentionOnly: false,
    onToggleNeedsAttentionOnly: () => {},
    hasNextPage: false,
    onNextPage: () => {},
    isAdmin: true,
    retryRowState: {},
    onRetryConnectorSync: () => {},
    quarantineTarget: null,
    quarantineSubmitting: false,
    quarantineError: null,
    onOpenClearQuarantine: () => {},
    onCloseClearQuarantine: () => {},
    onConfirmClearQuarantine: () => {},
    toast: null,
    webhookLoading: false,
    webhookError: null,
    onWebhookRetry: () => {},
    allWebhookContainersCount: 0,
    visibleWebhookContainers: [],
    webhookSortColumn: "name",
    webhookSortDirection: "ascending",
    onWebhookSort: () => {},
    webhookNeedsAttentionOnly: false,
    onToggleWebhookNeedsAttentionOnly: () => {},
    hasWebhookNextPage: false,
    onWebhookNextPage: () => {},
    webhookRedeliverRowState: {},
    onRedeliverParkedEvents: () => {},
    detailRow: null,
    onOpenDetails: () => {},
    onCloseDetails: () => {},
    ...overrides,
  };
}

/** A small stateful harness driving a REAL open -> close cycle through
 *  ConnectorsPanel's own callbacks — needed to prove focus-trap/return
 *  end-to-end (which element regains focus depends on which DOM element
 *  triggered the open, something a purely-controlled single-render test
 *  can't exercise). */
function ClearQuarantineHarness({ row }: { row: ConnectorHealthSummaryDto }) {
  const [quarantineTarget, setQuarantineTarget] = useState<ConnectorHealthSummaryDto | null>(null);
  return (
    <ConnectorsPanel
      {...baseProps({ visibleConnectors: [row] })}
      quarantineTarget={quarantineTarget}
      onOpenClearQuarantine={(target) => setQuarantineTarget(target)}
      onCloseClearQuarantine={() => setQuarantineTarget(null)}
      onConfirmClearQuarantine={() => setQuarantineTarget(null)}
    />
  );
}

describe("ConnectorsPanel — Clear quarantine confirm Modal focus-trap/return", () => {
  it("moves focus into the Modal (first focusable element) on open, traps Tab/Shift+Tab inside it, and returns focus to the triggering button on Cancel", async () => {
    const user = userEvent.setup();
    render(<ClearQuarantineHarness row={connector()} />);

    const triggerButton = screen.getByRole("button", { name: "Clear quarantine for acme-confluence ARCH" });
    triggerButton.focus();
    expect(triggerButton).toHaveFocus();

    await user.click(triggerButton);

    const dialog = await screen.findByRole("dialog", { name: "Clear quarantine" });
    const cancelButton = within(dialog).getByRole("button", { name: "Cancel" });
    const confirmButton = within(dialog).getByRole("button", { name: "Confirm clear quarantine" });

    // First focusable element inside the dialog gets focus on open.
    expect(cancelButton).toHaveFocus();

    // Shift+Tab from the FIRST element wraps to the LAST — never escapes
    // the dialog into the row underneath.
    await user.tab({ shift: true });
    expect(confirmButton).toHaveFocus();

    // Tab from the LAST element wraps back to the FIRST.
    await user.tab();
    expect(cancelButton).toHaveFocus();

    await user.click(cancelButton);

    // The dialog is gone, and focus returned to the exact button that
    // opened it — not merely "somewhere on the page."
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(triggerButton).toHaveFocus();
  });

  it("Escape closes the Modal and returns focus to the triggering button, same as Cancel", async () => {
    const user = userEvent.setup();
    render(<ClearQuarantineHarness row={connector()} />);

    const triggerButton = screen.getByRole("button", { name: "Clear quarantine for acme-confluence ARCH" });
    await user.click(triggerButton);
    await screen.findByRole("dialog");

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(triggerButton).toHaveFocus();
  });

  it("confirming the action closes the Modal and returns focus to the triggering button", async () => {
    const user = userEvent.setup();
    render(<ClearQuarantineHarness row={connector()} />);

    const triggerButton = screen.getByRole("button", { name: "Clear quarantine for acme-confluence ARCH" });
    await user.click(triggerButton);
    const dialog = await screen.findByRole("dialog");

    await user.click(within(dialog).getByRole("button", { name: "Confirm clear quarantine" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(triggerButton).toHaveFocus();
  });
});

/** Mirrors ConnectorsScreen.tsx's real `handleConfirmClearQuarantine` state
 *  machine (quarantineTarget/quarantineSubmitting/quarantineError) so the
 *  failure path below exercises the same submitting -> error transitions the
 *  real screen drives, not a synthetic one. On success (own resolved
 *  `clearQuarantine`) it closes the Modal, exactly like the real screen. */
function ClearQuarantineFailureHarness({
  row,
  clearQuarantine,
}: {
  row: ConnectorHealthSummaryDto;
  clearQuarantine: () => Promise<void>;
}) {
  const [quarantineTarget, setQuarantineTarget] = useState<ConnectorHealthSummaryDto | null>(null);
  const [quarantineSubmitting, setQuarantineSubmitting] = useState(false);
  const [quarantineError, setQuarantineError] = useState<string | null>(null);

  async function handleConfirm(): Promise<void> {
    setQuarantineSubmitting(true);
    setQuarantineError(null);
    try {
      await clearQuarantine();
      setQuarantineTarget(null);
    } catch (cause) {
      setQuarantineError(cause instanceof Error ? cause.message : "Failed to clear quarantine.");
    } finally {
      setQuarantineSubmitting(false);
    }
  }

  return (
    <ConnectorsPanel
      {...baseProps({ visibleConnectors: [row] })}
      quarantineTarget={quarantineTarget}
      quarantineSubmitting={quarantineSubmitting}
      quarantineError={quarantineError}
      onOpenClearQuarantine={(target) => setQuarantineTarget(target)}
      onCloseClearQuarantine={() => setQuarantineTarget(null)}
      onConfirmClearQuarantine={handleConfirm}
    />
  );
}

describe("ConnectorsPanel — Clear quarantine confirm Modal failure", () => {
  it("keeps the Modal open with an inline Alert (not a Toast) when clearing quarantine fails, and re-enables Confirm for another attempt", async () => {
    const user = userEvent.setup();
    const clearQuarantine = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("Network error. Check your connection and try again."))
      .mockResolvedValueOnce(undefined);
    render(<ClearQuarantineFailureHarness row={connector()} clearQuarantine={clearQuarantine} />);

    const triggerButton = screen.getByRole("button", { name: "Clear quarantine for acme-confluence ARCH" });
    await user.click(triggerButton);

    const dialog = await screen.findByRole("dialog", { name: "Clear quarantine" });
    await user.click(within(dialog).getByRole("button", { name: "Confirm clear quarantine" }));

    // The Modal is still open — the failure surfaces INSIDE it, never as a
    // full-page error replacing the rest of the screen.
    const stillOpenDialog = await screen.findByRole("dialog", { name: "Clear quarantine" });
    expect(stillOpenDialog).toBe(dialog);

    // An inline Alert, not a Toast (Toast renders with role="status").
    const alert = within(stillOpenDialog).getByRole("alert");
    expect(alert).toHaveTextContent("Network error. Check your connection and try again.");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Confirm re-enables so the admin can retry without reopening the Modal.
    const confirmButtonAfterFailure = within(stillOpenDialog).getByRole("button", { name: "Confirm clear quarantine" });
    expect(confirmButtonAfterFailure).not.toBeDisabled();

    await user.click(confirmButtonAfterFailure);

    expect(clearQuarantine).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

// Regression coverage (bug fix — mirrors ConflictsPanel's own "disables
// Cancel while a dismiss/revert is submitting" test for the identical class
// of race): clearConnectorQuarantine has no abort mechanism, so the Cancel
// button must be disabled while a clear-quarantine request is in flight,
// otherwise an admin could click it and be misled into thinking the
// in-flight mutation was stopped when it wasn't.
describe("ConnectorsPanel — Clear quarantine confirm Modal disables Cancel while submitting", () => {
  it("disables Cancel while clearing quarantine is submitting, so it cannot be clicked mid-flight", async () => {
    const onCloseClearQuarantine = vi.fn();
    const user = userEvent.setup();
    const row = connector({ status: "quarantined", quarantined: true, lastError: "auth failed" });

    render(
      <ConnectorsPanel
        {...baseProps({ visibleConnectors: [row] })}
        quarantineTarget={row}
        quarantineSubmitting
        onCloseClearQuarantine={onCloseClearQuarantine}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "Clear quarantine" });
    const cancelButton = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancelButton).toBeDisabled();

    await user.click(cancelButton);
    expect(onCloseClearQuarantine).not.toHaveBeenCalled();
  });
});

describe("ConnectorsPanel — Toast accessibility", () => {
  it("renders the request-accepted/success toast with role=\"status\" inside an aria-live=\"polite\" region", () => {
    render(<ConnectorsPanel {...baseProps({ toast: "Sync retry requested for acme-confluence/ARCH" })} />);

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Sync retry requested for acme-confluence/ARCH");
    expect(status.closest('[aria-live="polite"]')).not.toBeNull();
  });

  it("renders no toast at all when toast is null", () => {
    render(<ConnectorsPanel {...baseProps({ toast: null })} />);

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

// Regression coverage for the fix (code review finding — connectors/health
// WP7): a prior revision rendered `<Switch>` without the `<SwitchThumb>`
// sibling the component's own doc comment requires — the native `<input>`
// can't render a child, so the toggle had no visible knob. Both sections'
// "Needs attention only" toggles must render a thumb sibling.
describe("ConnectorsPanel — 'Needs attention only' toggle renders a visible thumb", () => {
  it("the 'Data sources' toggle's switch input has a sibling thumb element inside its wrapping span", () => {
    render(<ConnectorsPanel {...baseProps()} />);

    const [dataSourcesSwitch] = screen.getAllByRole("switch");
    const wrapper = dataSourcesSwitch.parentElement;
    expect(wrapper?.children).toHaveLength(2);
    expect(dataSourcesSwitch.nextElementSibling?.tagName).toBe("DIV");
  });

  it("the 'Webhook connectors' toggle's switch input has a sibling thumb element inside its wrapping span", () => {
    render(<ConnectorsPanel {...baseProps({ allWebhookContainersCount: 1, visibleWebhookContainers: [webhookContainer()] })} />);

    const switches = screen.getAllByRole("switch");
    const webhookSwitch = switches[switches.length - 1]!;
    const wrapper = webhookSwitch.parentElement;
    expect(wrapper?.children).toHaveLength(2);
    expect(webhookSwitch.nextElementSibling?.tagName).toBe("DIV");
  });
});

describe("ConnectorsPanel — remediation actions are admin-only", () => {
  it("a member (isAdmin: false) renders no 'Retry sync now'/'Clear quarantine'/'Redeliver parked events' buttons in the DOM, and no Actions column header in either section", () => {
    render(<ConnectorsPanel {...baseProps({ isAdmin: false, allWebhookContainersCount: 1, visibleWebhookContainers: [webhookContainer()] })} />);

    expect(screen.queryByRole("button", { name: /retry sync now/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /clear quarantine/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /redeliver parked events/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /actions/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Actions")).not.toBeInTheDocument();
  });

  it("an admin sees 'Retry sync now' for every row, and 'Clear quarantine' only for quarantined rows", () => {
    const rows = [connector({ connectorInstance: "acme-confluence", containerKey: "ARCH", quarantined: true }), connector({ connectorInstance: "acme-slack", containerKey: "eng", quarantined: false, status: "healthy" })];
    render(<ConnectorsPanel {...baseProps({ visibleConnectors: rows, isAdmin: true })} />);

    expect(screen.getAllByRole("button", { name: /retry sync now/i })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: /clear quarantine/i })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Clear quarantine for acme-confluence ARCH" })).toBeInTheDocument();
  });

  it("shows the transient 'Retry requested at HH:MM:SS' line and an inline error from retryRowState, keyed per row", () => {
    const rows = [connector({ connectorInstance: "acme-confluence", containerKey: "ARCH" })];
    const retryRowState: Record<string, ConnectorRetryRowState> = {
      "acme-confluence:ARCH": { submitting: false, error: "Network error. Check your connection and try again.", requestedAt: "2026-08-08T12:34:56.000Z" },
    };
    render(<ConnectorsPanel {...baseProps({ visibleConnectors: rows, retryRowState })} />);

    expect(screen.getByText(/Retry requested at/)).toBeInTheDocument();
    expect(screen.getByText("Network error. Check your connection and try again.")).toBeInTheDocument();
  });

  it("disables the 'Retry sync now' button while its request is submitting", () => {
    const rows = [connector({ connectorInstance: "acme-confluence", containerKey: "ARCH" })];
    const retryRowState: Record<string, ConnectorRetryRowState> = {
      "acme-confluence:ARCH": { submitting: true, error: null, requestedAt: null },
    };
    render(<ConnectorsPanel {...baseProps({ visibleConnectors: rows, retryRowState })} />);

    expect(screen.getByRole("button", { name: "Retry sync now for acme-confluence ARCH" })).toBeDisabled();
  });

  it("an admin sees 'Redeliver parked events' for every webhook row", () => {
    const rows = [webhookContainer({ containerId: "container-a", name: "Zapier feed" }), webhookContainer({ containerId: "container-b", name: "Make feed" })];
    render(<ConnectorsPanel {...baseProps({ allWebhookContainersCount: 2, visibleWebhookContainers: rows, isAdmin: true })} />);

    expect(screen.getAllByRole("button", { name: /redeliver parked events/i })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Redeliver parked events for Zapier feed" })).toBeInTheDocument();
  });

  it("shows the transient 'Redelivery requested at HH:MM:SS' line and an inline error from webhookRedeliverRowState, keyed per row", () => {
    const rows = [webhookContainer({ containerId: "container-a", name: "Zapier feed" })];
    const webhookRedeliverRowState: Record<string, WebhookRedeliverRowState> = {
      "container-a": { submitting: false, error: "Network error. Check your connection and try again.", requestedAt: "2026-08-08T12:34:56.000Z" },
    };
    render(<ConnectorsPanel {...baseProps({ allWebhookContainersCount: 1, visibleWebhookContainers: rows, webhookRedeliverRowState })} />);

    expect(screen.getByText(/Redelivery requested at/)).toBeInTheDocument();
    expect(screen.getByText("Network error. Check your connection and try again.")).toBeInTheDocument();
  });

  it("disables the 'Redeliver parked events' button while its request is submitting", () => {
    const rows = [webhookContainer({ containerId: "container-a", name: "Zapier feed" })];
    const webhookRedeliverRowState: Record<string, WebhookRedeliverRowState> = {
      "container-a": { submitting: true, error: null, requestedAt: null },
    };
    render(<ConnectorsPanel {...baseProps({ allWebhookContainersCount: 1, visibleWebhookContainers: rows, webhookRedeliverRowState })} />);

    expect(screen.getByRole("button", { name: "Redeliver parked events for Zapier feed" })).toBeDisabled();
  });

  it("renders the zero-configured webhook state as one quiet line, not a full empty state", () => {
    render(<ConnectorsPanel {...baseProps({ allWebhookContainersCount: 0, visibleWebhookContainers: [] })} />);
    expect(screen.getByText(/No webhook connectors configured\./)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "No webhook connectors configured" })).toBeNull();
  });

  it("puts Webhook connectors above Data sources only when webhookFirst is set", () => {
    const order = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    const { unmount } = render(<ConnectorsPanel {...baseProps()} />);
    expect(order().slice(0, 2)).toEqual(["Data sources", "Webhook connectors"]);
    unmount();
    render(<ConnectorsPanel {...baseProps({ webhookFirst: true })} />);
    expect(order().slice(0, 2)).toEqual(["Webhook connectors", "Data sources"]);
  });
});
