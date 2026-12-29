import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { GroupsScreen } from "./GroupsScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const session = (role: "admin" | "member") => jsonResponse(200, { userId: "u1", tenantId: "t1", role, groupsEnabled: true });
const group = (o: Record<string, unknown> = {}) => ({ id: "g1", name: "Platform", source: "local", memberCount: 1, createdAt: "2026-12-29T00:00:00.000Z", updatedAt: "2026-12-29T00:00:00.000Z", ...o });
const member = (o: Record<string, unknown> = {}) => ({ id: "m1", email: "ann@x.test", role: "member", status: "active", createdAt: "x", updatedAt: "x", ...o });

/** Routes a mocked fetch by "METHOD path"; an unlisted call fails the test loudly. */
function router(routes: Record<string, Array<Response | (() => Response)>>) {
  const calls: Array<{ key: string; body?: unknown }> = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(url).replace("/api/accounts", "")}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const queue = routes[key];
    const next = queue?.length ? queue.shift()! : undefined;
    if (next === undefined) throw new Error(`unrouted ${key}`);
    return typeof next === "function" ? next() : next;
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

describe("GroupsScreen", () => {
  it("shows the empty state with the create form for an admin", async () => {
    const { fetchImpl } = router({ "GET /session": [session("admin")], "GET /groups": [jsonResponse(200, { groups: [] })], "GET /members": [jsonResponse(200, { members: [] })] });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByText("No groups yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create group" })).toBeDisabled();
  });

  it("gives a member the read-only list: no create form, no actions", async () => {
    const { fetchImpl } = router({ "GET /session": [session("member")], "GET /groups": [jsonResponse(200, { groups: [group()] })] });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByText("Platform")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create group" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Delete/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Members of/ })).not.toBeInTheDocument();
  });

  it("explains for a member who is in no group that an admin can add them", async () => {
    const { fetchImpl } = router({ "GET /session": [session("member")], "GET /groups": [jsonResponse(200, { groups: [] })] });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByText(/not in any group/i)).toBeInTheDocument();
  });

  it("shows a load error with Retry that refetches", async () => {
    const { fetchImpl } = router({
      "GET /session": [session("admin"), session("admin")],
      "GET /groups": [jsonResponse(503, { error: "unavailable" }), jsonResponse(200, { groups: [group()] })],
      "GET /members": [jsonResponse(200, { members: [] })],
    });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/temporarily unavailable/i);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Platform")).toBeInTheDocument();
  });

  it("creates a group by name and lists it", async () => {
    const { fetchImpl, calls } = router({
      "GET /session": [session("admin")],
      "GET /groups": [jsonResponse(200, { groups: [] })],
      "GET /members": [jsonResponse(200, { members: [] })],
      "POST /groups": [jsonResponse(201, { group: group({ name: "Infra", memberCount: 0 }) })],
    });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    await userEvent.type(await screen.findByLabelText("New group name"), "Infra");
    await userEvent.click(screen.getByRole("button", { name: "Create group" }));
    expect(await screen.findByText("Infra")).toBeInTheDocument();
    expect(calls.find((c) => c.key === "POST /groups")?.body).toEqual({ name: "Infra" });
  });

  it("says plainly when the name is already taken", async () => {
    const { fetchImpl } = router({
      "GET /session": [session("admin")],
      "GET /groups": [jsonResponse(200, { groups: [group()] })],
      "GET /members": [jsonResponse(200, { members: [] })],
      "POST /groups": [jsonResponse(409, { error: "name_taken" })],
    });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    await userEvent.type(await screen.findByLabelText("New group name"), "platform");
    await userEvent.click(screen.getByRole("button", { name: "Create group" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("A group with that name already exists.");
  });

  it("delete needs a second click and says notes become private, nothing is erased", async () => {
    const { fetchImpl, calls } = router({
      "GET /session": [session("admin")],
      "GET /groups": [jsonResponse(200, { groups: [group()] })],
      "GET /members": [jsonResponse(200, { members: [] })],
      "DELETE /groups/g1": [new Response(null, { status: 204 })],
    });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(screen.getByText(/not erased: they become private to the member who wrote them/i)).toBeInTheDocument();
    expect(calls.some((c) => c.key.startsWith("DELETE"))).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(screen.queryByText("Platform")).not.toBeInTheDocument());
    expect(await screen.findByText("No groups yet")).toBeInTheDocument();
  });

  it("members editor: empty group explains nobody can read until someone is added, then adds a member", async () => {
    const { fetchImpl, calls } = router({
      "GET /session": [session("admin")],
      "GET /groups": [jsonResponse(200, { groups: [group({ memberCount: 0 })] }), jsonResponse(200, { groups: [group({ memberCount: 1 })] })],
      "GET /members": [jsonResponse(200, { members: [member()] })],
      "GET /groups/g1/members": [jsonResponse(200, { members: [] }), jsonResponse(200, { members: [{ userId: "m1", email: "ann@x.test", source: "local", addedAt: "x" }] })],
      "POST /groups/g1/members": [jsonResponse(201, { outcome: "added" })],
    });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    await userEvent.click(await screen.findByRole("button", { name: "Members of Platform" }));
    expect(await screen.findByText("This group has no members")).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Member to add"), "m1");
    await userEvent.click(screen.getByRole("button", { name: "Add member" }));
    expect(await screen.findByRole("button", { name: "Remove" })).toBeInTheDocument();
    expect(calls.find((c) => c.key === "POST /groups/g1/members")?.body).toEqual({ userId: "m1" });
  });

  it("a directory group is badged and offers no rename, delete or add", async () => {
    const { fetchImpl } = router({
      "GET /session": [session("admin")],
      "GET /groups": [jsonResponse(200, { groups: [group({ source: "directory" })] })],
      "GET /members": [jsonResponse(200, { members: [] })],
    });
    render(<GroupsScreen apiDeps={{ fetchImpl }} />);
    expect(await screen.findByText("Directory")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Rename/ })).not.toBeInTheDocument();
  });
});
