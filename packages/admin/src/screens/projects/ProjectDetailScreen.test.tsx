// ProjectDetailScreen rendered directly against a fetch fake at the HTTP boundary: save, disable, per-source LLM override,
// error display, the delete modal's cancel path and the mirror-freshness lines. (Sync now, purge delete and read-only
// members are covered through ProjectsScreen.test.tsx.)
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { ProjectDto } from "../../api/client";
import { ProjectDetailScreen } from "./ProjectDetailScreen";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const source = { id: "s1", source: "code", containerKey: "alpha", config: {}, scopes: [], trustTier: 2, sensitivity: "internal", status: "active", runtimeStatus: "pending_first_sync" };
const project = (over: Record<string, unknown> = {}) =>
  ({ id: "p1", name: "Alpha", status: "active", policy: { llmEnrichment: false }, createdAt: "c", updatedAt: "u", sources: [source], ...over }) as unknown as ProjectDto;

function setup(opts: { project?: ProjectDto; isAdmin?: boolean; respond?: (method: string, url: string, body: unknown) => Response } = {}) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    return (opts.respond ?? (() => json(200, {})))(init.method ?? "GET", String(input), body);
  });
  const handlers = { onUpdated: vi.fn(), onDeleted: vi.fn(), onBack: vi.fn(), onMessage: vi.fn() };
  const user = userEvent.setup();
  render(<ProjectDetailScreen project={opts.project ?? project()} isAdmin={opts.isAdmin ?? true} apiDeps={{ fetchImpl }} {...handlers} />);
  return { fetchImpl, user, ...handlers };
}
const sent = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => ({ url: String(c[0]), method: (c[1] as RequestInit | undefined)?.method ?? "GET", body: (c[1] as RequestInit | undefined)?.body ? JSON.parse(String((c[1] as RequestInit).body)) : undefined }));

describe("ProjectDetailScreen", () => {
  it("saves a trimmed name and the LLM choice, keeping the rest of the policy, then reports it", async () => {
    const updated = project({ name: "Beta" });
    const { fetchImpl, user, onUpdated, onMessage } = setup({ project: project({ policy: { llmEnrichment: false, layer4Enabled: true } }), respond: () => json(200, { project: updated }) });
    const name = screen.getByLabelText("Project name");
    await user.clear(name);
    await user.type(name, "  Beta  ");
    await user.selectOptions(screen.getByLabelText(/LLM enrichment/), "on");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(sent(fetchImpl)).toEqual([{ url: "/api/accounts/projects/p1", method: "PUT", body: { name: "Beta", policy: { llmEnrichment: true, layer4Enabled: true } } }]);
    expect(onUpdated).toHaveBeenCalledWith(updated);
    expect(onMessage).toHaveBeenCalledWith("Project saved.");
  });

  it("will not save a blank name", async () => {
    const { user } = setup();
    await user.clear(screen.getByLabelText("Project name"));
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("disables the project and says indexed data is kept", async () => {
    const updated = project({ status: "disabled" });
    const { fetchImpl, user, onUpdated, onMessage } = setup({ respond: () => json(200, { project: updated }) });
    await user.click(screen.getByRole("button", { name: "Disable project" }));
    expect(sent(fetchImpl)[0]).toMatchObject({ url: "/api/accounts/projects/p1/disable", method: "POST" });
    expect(onUpdated).toHaveBeenCalledWith(updated);
    expect(onMessage).toHaveBeenCalledWith("Project disabled. Indexed data is kept.");
  });

  it("offers no Disable for an already-disabled project, and labels it Disabled", () => {
    setup({ project: project({ status: "disabled" }) });
    expect((screen.getByRole("button", { name: "Disable project" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Disabled")).toBeTruthy();
  });

  it("sets a per-source LLM override: on and off as booleans, inherit as null", async () => {
    const { fetchImpl, user, onMessage } = setup();
    const select = screen.getByLabelText("LLM override for alpha");
    await user.selectOptions(select, "on");
    await user.selectOptions(select, "off");
    await user.selectOptions(select, "inherit");
    expect(sent(fetchImpl).map((c) => [c.method, c.url, c.body])).toEqual([
      ["PUT", "/api/accounts/projects/p1/sources/s1/policy", { llmEnrichment: true }],
      ["PUT", "/api/accounts/projects/p1/sources/s1/policy", { llmEnrichment: false }],
      ["PUT", "/api/accounts/projects/p1/sources/s1/policy", { llmEnrichment: null }],
    ]);
    expect(onMessage).toHaveBeenCalledWith("LLM setting for alpha saved.");
  });

  it("shows a server failure as an alert and does not report success", async () => {
    const { user, onMessage, onUpdated } = setup({ respond: () => json(503, { error: "unavailable" }) });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect((await screen.findByRole("alert")).textContent?.length).toBeGreaterThan(0);
    expect(onMessage).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it("deletes without purge after confirmation, keeping the data", async () => {
    const { fetchImpl, user, onDeleted } = setup();
    await user.click(screen.getByRole("button", { name: "Delete project" }));
    await user.click(screen.getAllByRole("button", { name: "Delete project" }).at(-1)!); // the modal's confirm
    expect(sent(fetchImpl)[0]).toMatchObject({ url: "/api/accounts/projects/p1", method: "DELETE" });
    expect(onDeleted).toHaveBeenCalledWith("Project deleted. Indexed data is kept.");
  });

  it("cancelling the delete modal closes it, forgets the purge tick and calls nothing", async () => {
    const { fetchImpl, user } = setup();
    await user.click(screen.getByRole("button", { name: "Delete project" }));
    await user.click(screen.getByLabelText(/Also permanently delete/));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Delete project" }));
    expect((screen.getByLabelText(/Also permanently delete/) as HTMLInputElement).checked).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("Back returns to the list", async () => {
    const { user, onBack } = setup();
    await user.click(screen.getByRole("button", { name: "Back to projects" }));
    expect(onBack).toHaveBeenCalled();
  });

  it("members see no action buttons and cannot change the override", () => {
    setup({ isAdmin: false });
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect((screen.getByLabelText("LLM override for alpha") as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("disables Sync now for a source that is not active", () => {
    setup({ project: project({ sources: [{ ...source, status: "disabled" }] }) });
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("describes a fresh mirror, a stale one with its reason, and a mirror with no fetch time", () => {
    const mirrors = [
      { ...source, id: "a", containerKey: "fresh", mirror: { stale: false, fetchedAt: "2026-12-01T10:00:00Z" } },
      { ...source, id: "b", containerKey: "stale", mirror: { stale: true, fetchedAt: "2026-12-01T10:00:00Z", reason: "token expired" } },
      { ...source, id: "c", containerKey: "never", mirror: { stale: false } },
      { ...source, id: "d", containerKey: "stale-no-time", mirror: { stale: true } },
    ];
    setup({ project: project({ sources: mirrors }) });
    expect(screen.getByText(/Copy of the repository fetched .*2026/)).toBeTruthy();
    expect(screen.getByText(/Showing the last good copy from .*token expired/)).toBeTruthy();
    expect(screen.getByText(/fetched just now/)).toBeTruthy();
    expect(screen.getByText(/^Showing the last good copy\./)).toBeTruthy();
  });

  it("shows Credential saved and replaces it by sending only the new token", async () => {
    const withCred = project({ sources: [{ ...source, source: "slack", containerKey: "C0123456789", hasCredential: true }] });
    const { fetchImpl, user, onMessage } = setup({ project: withCred, respond: () => json(200, { source: {} }) });
    expect(screen.getByText("Credential saved")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Replace credential for C0123456789" }));
    await user.type(screen.getByLabelText(/New access token/), "xoxb-new");
    await user.click(screen.getByRole("button", { name: "Save token" }));
    expect(sent(fetchImpl)).toEqual([{ url: "/api/accounts/projects/p1/sources/s1", method: "PUT", body: { config: { token: "xoxb-new" } } }]);
    expect(onMessage).toHaveBeenCalledWith("Credential for C0123456789 replaced.");
    expect(screen.queryByLabelText(/New access token/)).toBeNull();
    expect(document.body.textContent).not.toContain("xoxb-new");
  });

  it("offers no replace action to members", () => {
    setup({ isAdmin: false, project: project({ sources: [{ ...source, hasCredential: true }] }) });
    expect(screen.queryByRole("button", { name: /Replace credential/ })).toBeNull();
  });
});
