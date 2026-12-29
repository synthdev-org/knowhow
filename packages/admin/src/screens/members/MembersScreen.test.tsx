import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { MembersScreen } from "./MembersScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Serves `GET /invite-link` (no link yet) beside the ordered session/members mocks, so
 * the panel's own request never shifts the call order the tests below assert on. */
function withInviteLink(inner: unknown): typeof fetch {
  const call = inner as (url: string, init?: RequestInit) => Promise<Response>;
  return ((url: string, init?: RequestInit) =>
    url === "/api/accounts/invite-link"
      ? Promise.resolve(jsonResponse(200, { link: null }))
      : call(url, init)) as unknown as typeof fetch;
}

const ADMIN_SESSION = { userId: "u1", tenantId: "t1", role: "admin" };
const MEMBER_SESSION = { userId: "u2", tenantId: "t1", role: "member" };

function member(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "m1",
    email: "admin@example.com",
    role: "admin",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("MembersScreen", () => {
  it("renders the member list once session and members load", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          members: [
            member({ id: "m1", email: "admin@example.com", role: "admin" }),
            member({ id: "m2", email: "teammate@example.com", role: "member" }),
          ],
        }),
      );

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    expect(await screen.findByText("admin@example.com")).toBeInTheDocument();
    expect(screen.getByText("teammate@example.com")).toBeInTheDocument();

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const [sessionUrl] = fetchImpl.mock.calls[0] as [string];
    const [membersUrl] = fetchImpl.mock.calls[1] as [string];
    expect(sessionUrl).toBe("/api/accounts/session");
    expect(membersUrl).toBe("/api/accounts/members");
  });

  it("renders an empty state, not a bare table with only headers, when the tenant has no members", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(jsonResponse(200, { members: [] }));

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    expect(await screen.findByText(/no members yet/i)).toBeInTheDocument();
    // The member table (with its "Email"/"Role"/"Status" column headers)
    // must not render at all alongside the empty state — a bare table with
    // only headers and no rows is exactly the gap this fix closes.
    expect(screen.queryByText("Email")).not.toBeInTheDocument();
  });

  it("disables every admin-only control for a member-role viewer", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, MEMBER_SESSION))
      .mockResolvedValueOnce(jsonResponse(200, { members: [member()] }));

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    await screen.findByText("admin@example.com");

    expect(screen.queryByRole("button", { name: /invite member/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /invite link/i })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: /role for admin@example\.com/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^remove$/i })).toBeDisabled();
  });

  it("still shows a visible error state when the API responds 403, even though the server is the real enforcer", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(jsonResponse(403, { error: "forbidden" }));

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission to do that.");
  });

  it("changing a member's role via the select fires an exact PATCH and reflects the new role", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          members: [member({ id: "m2", email: "teammate@example.com", role: "member" })],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(200, {}));
    const user = userEvent.setup();

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    await screen.findByText("teammate@example.com");
    const roleSelect = screen.getByRole("combobox", { name: /role for teammate@example\.com/i });

    await user.selectOptions(roleSelect, "admin");

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/members/m2/role");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ role: "admin" });

    await waitFor(() => expect(roleSelect).toHaveValue("admin"));
  });

  it("does not auto-retry a failed role change — it offers an explicit retry that re-issues the same PATCH", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          members: [member({ id: "m5", email: "teammate@example.com", role: "member" })],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(jsonResponse(200, {}));
    const user = userEvent.setup();

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    await screen.findByText("teammate@example.com");
    const roleSelect = screen.getByRole("combobox", { name: /role for teammate@example\.com/i });

    await user.selectOptions(roleSelect, "admin");

    expect(await screen.findByRole("alert")).toHaveTextContent("internal_error");
    // Exactly one attempt so far — nothing resubmitted on its own.
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    const [url, init] = fetchImpl.mock.calls[3] as [string, RequestInit];
    expect(url).toBe("/api/accounts/members/m5/role");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ role: "admin" });

    await waitFor(() => expect(roleSelect).toHaveValue("admin"));
  });

  it("removing a member: Remove then Confirm remove fires an exact DELETE and drops the row", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          members: [member({ id: "m9", email: "leaving@example.com", role: "member" })],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(200, {}));
    const user = userEvent.setup();

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    await screen.findByText("leaving@example.com");

    await user.click(screen.getByRole("button", { name: /^remove$/i }));
    await user.click(screen.getByRole("button", { name: /^confirm remove$/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/members/m9");
    expect(init.method).toBe("DELETE");

    await waitFor(() => expect(screen.queryByText("leaving@example.com")).not.toBeInTheDocument());
  });

  it.each([[true, true], [false, false]])("the remove warning mentions the group effect only when groups are on (flag %s)", async (flag, mentioned) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { ...ADMIN_SESSION, groupsEnabled: flag }))
      .mockResolvedValueOnce(jsonResponse(200, { members: [member({ id: "m9", email: "leaving@example.com", role: "member" })] }));
    const user = userEvent.setup();
    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);
    await screen.findByText("leaving@example.com");
    await user.click(screen.getByRole("button", { name: /^remove$/i }));
    const text = screen.getByText(/ends their sessions/i);
    expect(/removes them from every group/i.test(text.textContent ?? "")).toBe(mentioned);
  });

  it.each([[true, true], [false, false]])("the remove warning mentions the private-note purge only when agent notes are on (flag %s)", async (flag, mentioned) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { ...ADMIN_SESSION, agentNotesEnabled: flag }))
      .mockResolvedValueOnce(jsonResponse(200, { members: [member({ id: "m9", email: "leaving@example.com", role: "member" })] }));
    const user = userEvent.setup();
    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);
    await screen.findByText("leaving@example.com");
    await user.click(screen.getByRole("button", { name: /^remove$/i }));
    const purge = screen.queryByText(/deletes their private agent notes/i);
    expect(purge !== null).toBe(mentioned);
  });

  it("Cancel is disabled while a Confirm remove DELETE is in flight, so it can't be used to (falsely) dismiss an in-progress removal (bug fix)", async () => {
    let resolveDelete!: (value: Response) => void;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          members: [member({ id: "m9", email: "leaving@example.com", role: "member" })],
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveDelete = resolve;
          }),
      );
    const user = userEvent.setup();

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    await screen.findByText("leaving@example.com");

    await user.click(screen.getByRole("button", { name: /^remove$/i }));
    await user.click(screen.getByRole("button", { name: /^confirm remove$/i }));

    const cancelButton = await screen.findByRole("button", { name: /^cancel$/i });
    await waitFor(() => expect(cancelButton).toBeDisabled());

    // Clicking a disabled button is a no-op, but this also proves the
    // underlying state machine itself refuses to disarm mid-flight (see
    // useConfirmAction's own cancel() guard) — the row must still be
    // showing the confirm step, not silently back to "Remove", while the
    // DELETE is still pending.
    await user.click(cancelButton);
    expect(screen.getByRole("button", { name: /^confirm remove$/i })).toBeInTheDocument();
    expect(screen.getByText("leaving@example.com")).toBeInTheDocument();

    resolveDelete(jsonResponse(200, {}));
    await waitFor(() => expect(screen.queryByText("leaving@example.com")).not.toBeInTheDocument());
  });

  it("does not auto-retry a failed remove — it offers an explicit retry that re-issues the same DELETE", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          members: [member({ id: "m3", email: "leaving@example.com", role: "member" })],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(jsonResponse(200, {}));
    const user = userEvent.setup();

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    await screen.findByText("leaving@example.com");

    await user.click(screen.getByRole("button", { name: /^remove$/i }));
    await user.click(screen.getByRole("button", { name: /^confirm remove$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent("internal_error");
    // Exactly one attempt so far — nothing resubmitted on its own.
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    const [url, init] = fetchImpl.mock.calls[3] as [string, RequestInit];
    expect(url).toBe("/api/accounts/members/m3");
    expect(init.method).toBe("DELETE");

    await waitFor(() => expect(screen.queryByText("leaving@example.com")).not.toBeInTheDocument());
  });

  it("cancelling a failed remove clears the stale error/Retry — a later Remove click starts a fresh, unconfirmed arm (bug fix)", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          members: [member({ id: "m3", email: "leaving@example.com", role: "member" })],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }));
    const user = userEvent.setup();

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    await screen.findByText("leaving@example.com");

    await user.click(screen.getByRole("button", { name: /^remove$/i }));
    await user.click(screen.getByRole("button", { name: /^confirm remove$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("internal_error");

    // Cancelling the failed attempt must leave NO way to re-run the DELETE
    // without arming and confirming again from scratch — previously `cancel`
    // only reset the armed state, leaving the error and its "Retry" button
    // (which re-issues the DELETE immediately, no confirmation) rendered
    // forever.
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^remove$/i })).toBeInTheDocument();

    // The DELETE was never re-issued just by cancelling.
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });


  it("has no per-person invite form: only the shared invite link panel, for admins", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(jsonResponse(200, { members: [member({ id: "u1", email: "boss@acme.test" })] }));

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    expect(await screen.findByRole("region", { name: /invite link/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /invite member/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Pending invitations")).not.toBeInTheDocument();
    // The admin's own email domain prefills the link's domain field.
    expect(await screen.findByLabelText("Company email domain")).toHaveValue("acme.test");
  });

  it("tells the admin to replace the link when confirming a removal", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, ADMIN_SESSION))
      .mockResolvedValueOnce(jsonResponse(200, { members: [member({ id: "m2", email: "other@acme.test", role: "member" })] }));
    const user = userEvent.setup();

    render(<MembersScreen apiDeps={{ fetchImpl: withInviteLink(fetchImpl) }} />);

    await user.click(await screen.findByRole("button", { name: /^remove$/i }));

    expect(screen.getByText(/replace the link too/i)).toBeInTheDocument();
  });
});
