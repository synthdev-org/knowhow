// Wiring-only tests: `ConflictsScreen` owns fetch/mutation state and
// delegates all rendering to `ConflictsPanel` (see ConflictsPanel.tsx and
// its own test file for full loading/error/empty/table/modal/pagination
// rendering coverage). These tests exist to prove the wiring itself — the
// right endpoints are called with the right params, loading/error/success
// state is tracked correctly, pagination advances the cursor, a
// dismiss/revert mutation updates the affected row in place without a full
// reload, and the 409 "already resolved" race is handled distinctly from
// every other failure — not to re-assert every rendered detail
// ConflictsPanel.test.tsx already covers directly.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ConflictsScreen } from "./ConflictsScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function noContent(): Response {
  return new Response(null, { status: 204 });
}

function session(role: "admin" | "member" = "admin") {
  return { userId: "u1", tenantId: "t1", role };
}

function conflict(overrides: Partial<Record<string, unknown>> = {}) {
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

describe("ConflictsScreen", () => {
  it("shows a loading skeleton while the initial fetch is in flight", () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading conflicts")).toBeInTheDocument();
  });

  it("fetches GET /api/accounts/session and GET /api/accounts/conflicts on mount and renders the resulting rows", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict()] }));

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("The API timeout is 30s.")).toBeInTheDocument();

    const urls = fetchImpl.mock.calls.map((call) => call[0] as string);
    expect(urls).toContain("/api/accounts/session");
    expect(urls).toContain("/api/accounts/conflicts");
  });

  it("maps a failed fetch to a danger alert with a retry action", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, { error: "forbidden" }))
      .mockResolvedValueOnce(jsonResponse(403, { error: "forbidden" }));

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission to do that.");
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("retry re-issues the same requests and recovers on success", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict()] }));
    const user = userEvent.setup();

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("The API timeout is 30s.")).toBeInTheDocument();
  });

  it("requests the next page using the returned cursor when Next is clicked", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict({ id: "c1" })], nextCursor: "cursor-2" }))
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict({ id: "c2" })] }));
    const user = userEvent.setup();

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("The API timeout is 30s.");

    await user.click(screen.getByRole("button", { name: /next page/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    const lastListUrl = fetchImpl.mock.calls[3][0] as string;
    expect(lastListUrl).toBe("/api/accounts/conflicts?cursor=cursor-2");
  });

  it("renders no admin actions for a member-role session", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("member")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict()] }));

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("The API timeout is 30s.");

    expect(screen.queryByRole("button", { name: /dismiss/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /revert/i })).not.toBeInTheDocument();
  });

  it("dismisses a conflict, updates the row status in place, and shows a success toast", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict({ disposition: "unresolved", status: "active" })] }))
      .mockResolvedValueOnce(noContent());
    const user = userEvent.setup();

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /^dismiss$/i }));
    await user.type(screen.getByLabelText("Note"), "Reviewed and confirmed no real conflict.");
    await user.click(screen.getByRole("button", { name: /^confirm dismiss$/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/conflicts/c1/dismiss");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ note: "Reviewed and confirmed no real conflict." });

    expect(await screen.findByText("Dismissed")).toBeInTheDocument();
    expect(await screen.findByRole("status")).toHaveTextContent(/dismissed/i);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("reverts a supersede resolution and updates the row status in place", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict({ disposition: "supersede", status: "active" })] }))
      .mockResolvedValueOnce(noContent());
    const user = userEvent.setup();

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /^revert$/i }));
    await user.type(screen.getByLabelText("Note"), "Superseding fact was wrong.");
    await user.click(screen.getByRole("button", { name: /^confirm revert$/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/conflicts/c1/revert");

    expect(await screen.findByText("Reverted")).toBeInTheDocument();
  });

  it("does not auto-retry a failed dismiss — it offers an explicit retry that re-issues the same request", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict({ disposition: "unresolved", status: "active" })] }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(noContent());
    const user = userEvent.setup();

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /^dismiss$/i }));
    await user.type(screen.getByLabelText("Note"), "Note text.");
    await user.click(screen.getByRole("button", { name: /^confirm dismiss$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent("internal_error");
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    expect(await screen.findByText("Dismissed")).toBeInTheDocument();
  });

  it("disables Cancel while a dismiss is in flight, so a click during submission does not disarm it and mislead the admin", async () => {
    let resolveDismiss!: (response: Response) => void;
    const dismissPromise = new Promise<Response>((resolve) => {
      resolveDismiss = resolve;
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict({ disposition: "unresolved", status: "active" })] }))
      .mockReturnValueOnce(dismissPromise);
    const user = userEvent.setup();

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /^dismiss$/i }));
    await user.type(screen.getByLabelText("Note"), "Reviewed and confirmed no real conflict.");
    await user.click(screen.getByRole("button", { name: /^confirm dismiss$/i }));

    const cancelButton = await screen.findByRole("button", { name: /^cancel$/i });
    await waitFor(() => expect(cancelButton).toBeDisabled());

    // Clicking Cancel while the DELETE-equivalent POST is still in flight
    // must not close the modal — it has no abort mechanism, so disarming
    // here would only hide the confirm UI while the mutation still lands.
    await user.click(cancelButton);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    resolveDismiss(noContent());

    expect(await screen.findByText("Dismissed")).toBeInTheDocument();
    expect(await screen.findByRole("status")).toHaveTextContent(/dismissed/i);
  });

  it("surfaces a 409 already-resolved failure via the top-level alert and refreshes the current page instead of leaving stale data", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { conflicts: [conflict({ disposition: "unresolved", status: "active" })] }))
      .mockResolvedValueOnce(jsonResponse(409, { error: "already_resolved" }))
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(
        jsonResponse(200, { conflicts: [conflict({ disposition: "unresolved", status: "dismissed" })] }),
      );
    const user = userEvent.setup();

    render(<ConflictsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /^dismiss$/i }));
    await user.type(screen.getByLabelText("Note"), "Reviewed.");
    await user.click(screen.getByRole("button", { name: /^confirm dismiss$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/already resolved/i);
    // The modal closed rather than staying open with a modal-local error.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // The row was refreshed to its current (now-stale-free) status.
    expect(await screen.findByText("Dismissed")).toBeInTheDocument();

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(5));
  });
});
