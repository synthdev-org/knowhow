import { useState } from "react";

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { ConflictSummaryDto } from "@knowhow/accounts/http-contract";

import { ConflictsPanel, type ConflictActionTarget } from "./ConflictsPanel";

function conflict(overrides: Partial<ConflictSummaryDto> = {}): ConflictSummaryDto {
  return {
    id: "c1",
    factA: { ref: { type: "chunk", id: "f1" }, excerpt: "The API timeout is 30s." },
    factB: { ref: { type: "chunk", id: "f2" }, excerpt: "The API timeout is 10s." },
    disposition: "unresolved",
    reasoning: "Both facts assert the API timeout with no explicit ordering between them.",
    detectedAt: "2026-08-01T00:00:00.000Z",
    status: "active",
    resolvedAt: null,
    ...overrides,
  };
}

const NOOP_PROPS = {
  onNextPage: vi.fn(),
  onRetry: vi.fn(),
  onOpenAction: vi.fn(),
  onCloseAction: vi.fn(),
  onConfirmAction: vi.fn(),
};

describe("ConflictsPanel", () => {
  it("shows a loading skeleton and nothing else while loading", () => {
    render(
      <ConflictsPanel
        loading
        error={null}
        raceMessage={null}
        conflicts={[]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    expect(screen.getByLabelText("Loading conflicts")).toBeInTheDocument();
    expect(screen.queryByText("Fact A")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a danger alert with a retry action when there is an error, and nothing else", () => {
    const onRetry = vi.fn();

    render(
      <ConflictsPanel
        loading={false}
        error="Request failed (500)."
        raceMessage={null}
        conflicts={[]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Request failed (500).");
    expect(screen.queryByText("Fact A")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Loading conflicts")).not.toBeInTheDocument();
  });

  it("calls onRetry when the retry button is clicked", async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup();

    render(
      <ConflictsPanel
        loading={false}
        error="Something went wrong. Try again."
        raceMessage={null}
        conflicts={[]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
        onRetry={onRetry}
      />,
    );

    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders an empty state, not a bare table, when there are no conflicts", () => {
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    expect(screen.getByText(/no conflicts/i)).toBeInTheDocument();
    expect(screen.queryByText("Fact A")).not.toBeInTheDocument();
  });

  it("renders both facts' excerpts, disposition, status, reasoning, and detected date, with status/disposition encoded by label text", () => {
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict()]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    expect(screen.getByText("The API timeout is 30s.")).toBeInTheDocument();
    expect(screen.getByText("The API timeout is 10s.")).toBeInTheDocument();
    expect(screen.getByText("Unresolved")).toBeInTheDocument();
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(screen.getByText(/both facts assert the api timeout/i)).toBeInTheDocument();
    expect(screen.getByText("August 1, 2026")).toBeInTheDocument();
  });

  it.each([
    ["supersede", "Supersede"],
    ["split_scope", "Split scope"],
    ["unresolved", "Unresolved"],
  ] as const)("renders a distinct label for disposition %s", (disposition, label) => {
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict({ disposition, status: "reverted" })]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it.each([
    ["active", "Active"],
    ["dismissed", "Dismissed"],
    ["reverted", "Reverted"],
  ] as const)("renders a distinct label for status %s", (status, label) => {
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict({ status, disposition: "supersede" })]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it("renders no actions column at all for a non-admin viewer", () => {
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict({ disposition: "unresolved", status: "active" })]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    expect(screen.queryByText("Actions")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /dismiss/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /revert/i })).not.toBeInTheDocument();
  });

  it("renders only Dismiss for an admin viewer on an unresolved/active row", () => {
    const row = conflict({ id: "c1", disposition: "unresolved", status: "active" });
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[row]}
        isAdmin
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    const rowEl = screen.getByTestId("conflict-row-c1");
    expect(within(rowEl).getByRole("button", { name: /^dismiss$/i })).toBeInTheDocument();
    expect(within(rowEl).queryByRole("button", { name: /^revert$/i })).not.toBeInTheDocument();
  });

  it("renders only Revert for an admin viewer on a supersede/active row", () => {
    const row = conflict({ id: "c1", disposition: "supersede", status: "active" });
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[row]}
        isAdmin
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    const rowEl = screen.getByTestId("conflict-row-c1");
    expect(within(rowEl).getByRole("button", { name: /^revert$/i })).toBeInTheDocument();
    expect(within(rowEl).queryByRole("button", { name: /^dismiss$/i })).not.toBeInTheDocument();
  });

  it("renders neither action for an admin viewer on an already-resolved row", () => {
    const row = conflict({ id: "c1", disposition: "unresolved", status: "dismissed" });
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[row]}
        isAdmin
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    const rowEl = screen.getByTestId("conflict-row-c1");
    expect(within(rowEl).queryByRole("button", { name: /^dismiss$/i })).not.toBeInTheDocument();
    expect(within(rowEl).queryByRole("button", { name: /^revert$/i })).not.toBeInTheDocument();
  });

  it("calls onOpenAction with the row and 'dismiss' when the Dismiss button is clicked", async () => {
    const onOpenAction = vi.fn();
    const user = userEvent.setup();
    const row = conflict({ disposition: "unresolved", status: "active" });

    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[row]}
        isAdmin
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
        onOpenAction={onOpenAction}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^dismiss$/i }));

    expect(onOpenAction).toHaveBeenCalledWith(row, "dismiss");
  });

  it("disables the Next pagination control and does not call onNextPage when there is no next cursor", async () => {
    const onNextPage = vi.fn();
    const user = userEvent.setup();

    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict()]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
        onNextPage={onNextPage}
      />,
    );

    const next = screen.getByRole("button", { name: /next page/i });
    expect(next).toHaveAttribute("aria-disabled", "true");

    await user.click(next);

    expect(onNextPage).not.toHaveBeenCalled();
  });

  it("calls onNextPage when Next is clicked and a next cursor exists", async () => {
    const onNextPage = vi.fn();
    const user = userEvent.setup();

    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict()]}
        isAdmin={false}
        nextCursor="cursor-2"
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
        onNextPage={onNextPage}
      />,
    );

    await user.click(screen.getByRole("button", { name: /next page/i }));

    expect(onNextPage).toHaveBeenCalledTimes(1);
  });

  it("opens a modal requiring a note, and calls onConfirmAction with the typed note", async () => {
    const onConfirmAction = vi.fn();
    const user = userEvent.setup();
    const target: ConflictActionTarget = { conflict: conflict(), action: "dismiss" };

    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict()]}
        isAdmin
        nextCursor={undefined}
        actionTarget={target}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
        onConfirmAction={onConfirmAction}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: /dismiss conflict/i })).toBeInTheDocument();

    const submit = within(dialog).getByRole("button", { name: /^confirm dismiss$/i });
    expect(submit).toBeDisabled();

    await user.type(within(dialog).getByLabelText("Note"), "Confirmed correct after manual review.");
    expect(submit).not.toBeDisabled();

    await user.click(submit);

    expect(onConfirmAction).toHaveBeenCalledWith("Confirmed correct after manual review.");
  });

  it("Escape closes the action modal and returns focus to the triggering Dismiss button, same as Cancel", async () => {
    const user = userEvent.setup();
    const row = conflict({ disposition: "unresolved", status: "active" });

    /** A small stateful harness driving a REAL open -> close cycle through
     *  ConflictsPanel's own callbacks — needed to prove focus-trap/return
     *  end-to-end, mirroring ConnectorsPanel.test.tsx's ClearQuarantineHarness. */
    function DismissHarness() {
      const [actionTarget, setActionTarget] = useState<ConflictActionTarget | null>(null);
      return (
        <ConflictsPanel
          loading={false}
          error={null}
          raceMessage={null}
          conflicts={[row]}
          isAdmin
          nextCursor={undefined}
          actionTarget={actionTarget}
          actionSubmitting={false}
          actionError={null}
          toast={null}
          onNextPage={vi.fn()}
          onRetry={vi.fn()}
          onOpenAction={(conflict, action) => setActionTarget({ conflict, action })}
          onCloseAction={() => setActionTarget(null)}
          onConfirmAction={() => setActionTarget(null)}
        />
      );
    }

    render(<DismissHarness />);

    const triggerButton = screen.getByRole("button", { name: /^dismiss$/i });
    await user.click(triggerButton);
    await screen.findByRole("dialog");

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(triggerButton).toHaveFocus();
  });

  it("disables Cancel while a dismiss/revert is submitting, so it cannot be clicked mid-flight", async () => {
    const onCloseAction = vi.fn();
    const user = userEvent.setup();
    const target: ConflictActionTarget = { conflict: conflict({ disposition: "unresolved" }), action: "dismiss" };

    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict({ disposition: "unresolved" })]}
        isAdmin
        nextCursor={undefined}
        actionTarget={target}
        actionSubmitting
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
        onCloseAction={onCloseAction}
      />,
    );

    const cancelButton = screen.getByRole("button", { name: /^cancel$/i });
    expect(cancelButton).toBeDisabled();

    await user.click(cancelButton);

    expect(onCloseAction).not.toHaveBeenCalled();
  });

  it("calls onCloseAction when the modal is cancelled", async () => {
    const onCloseAction = vi.fn();
    const user = userEvent.setup();
    const target: ConflictActionTarget = { conflict: conflict({ disposition: "supersede" }), action: "revert" };

    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict({ disposition: "supersede" })]}
        isAdmin
        nextCursor={undefined}
        actionTarget={target}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
        onCloseAction={onCloseAction}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^cancel$/i }));

    expect(onCloseAction).toHaveBeenCalledTimes(1);
  });

  it("shows the modal's own error with a retry action, distinct from the top-level error alert", () => {
    const target: ConflictActionTarget = { conflict: conflict(), action: "dismiss" };

    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[conflict()]}
        isAdmin
        nextCursor={undefined}
        actionTarget={target}
        actionSubmitting={false}
        actionError="Request failed (500)."
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Request failed (500).");
  });

  it("renders a success toast", () => {
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage={null}
        conflicts={[]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast="Conflict dismissed."
        {...NOOP_PROPS}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Conflict dismissed.");
  });

  it("renders the race-message banner alongside the (already refreshed) table, unlike a genuine load error", () => {
    render(
      <ConflictsPanel
        loading={false}
        error={null}
        raceMessage="This conflict was already resolved by someone else. The list has been refreshed."
        conflicts={[conflict({ status: "dismissed" })]}
        isAdmin={false}
        nextCursor={undefined}
        actionTarget={null}
        actionSubmitting={false}
        actionError={null}
        toast={null}
        {...NOOP_PROPS}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/already resolved/i);
    // The table is still visible — a race message never blocks it the way
    // `error` does.
    expect(screen.getByText("The API timeout is 30s.")).toBeInTheDocument();
    expect(screen.getByText("Dismissed")).toBeInTheDocument();
  });
});
