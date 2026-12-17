// plan-first-run.md Phase 3: the Members screen's "Invite link" panel.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { domainOf, InviteLinkPanel, joinUrl } from "./InviteLinkPanel";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const NO_LINK = { link: null, ssoConfigured: false };
const LINK = { link: { allowedEmailDomain: "acme.test", expiresAt: "2026-08-03T00:00:00.000Z", expired: false }, ssoConfigured: false };
const CREATED = { token: "raw-token", allowedEmailDomain: "acme.test", expiresAt: "2026-08-03T00:00:00.000Z" };

/** Routes by "METHOD /path" so call order does not matter. */
function server(routes: Record<string, () => Response | Promise<Response>>) {
  return vi.fn((url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url.replace("/api/accounts", "")}`;
    const handler = routes[key];
    return Promise.resolve(handler ? handler() : json(404, { error: "not_found" }));
  });
}

function panel(fetchImpl: ReturnType<typeof server>, props: Partial<Parameters<typeof InviteLinkPanel>[0]> = {}) {
  return render(
    <InviteLinkPanel
      apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }}
      defaultDomain="acme.test"
      origin="https://kh.example"
      copyText={vi.fn().mockResolvedValue(undefined)}
      {...props}
    />,
  );
}

function bodyOf(fetchImpl: ReturnType<typeof server>, key: string): unknown {
  const call = fetchImpl.mock.calls.find(([url, init]) => `${init?.method ?? "GET"} ${url.replace("/api/accounts", "")}` === key);
  return call?.[1]?.body === undefined ? undefined : JSON.parse(call[1].body as string);
}

describe("joinUrl and domainOf", () => {
  it("puts the token in the fragment, URL-encoded", () => {
    expect(joinUrl("https://kh.example", "a/b+c")).toBe("https://kh.example/admin/join#token=a%2Fb%2Bc");
  });

  it("takes the part after the last @, and nothing when there is none", () => {
    expect([domainOf("boss@acme.test"), domainOf("nope"), domainOf(undefined)]).toEqual(["acme.test", "", ""]);
  });
});

describe("InviteLinkPanel", () => {
  it("offers to create a link, prefilling the admin's domain, and posts the confirmed domain", async () => {
    const fetchImpl = server({ "GET /invite-link": () => json(200, NO_LINK), "POST /invite-link": () => json(201, CREATED) });
    const user = userEvent.setup();
    panel(fetchImpl);

    const domain = await screen.findByLabelText("Company email domain");
    expect(domain).toHaveValue("acme.test");
    await user.clear(domain);
    await user.type(domain, "corp.test");
    await user.click(screen.getByRole("button", { name: /create invite link/i }));

    await waitFor(() => expect(bodyOf(fetchImpl, "POST /invite-link")).toEqual({ allowedEmailDomain: "corp.test" }));
  });

  it("shows the full link once, with a warning, and copies it", async () => {
    const copyText = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = server({ "GET /invite-link": () => json(200, NO_LINK), "POST /invite-link": () => json(201, CREATED) });
    const user = userEvent.setup();
    panel(fetchImpl, { copyText });

    await user.click(await screen.findByRole("button", { name: /create invite link/i }));

    expect(await screen.findByLabelText("Link to share")).toHaveValue("https://kh.example/admin/join#token=raw-token");
    expect(screen.getByText(/will not see this link again/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /copy link/i }));
    expect(copyText).toHaveBeenCalledWith("https://kh.example/admin/join#token=raw-token");
    expect(await screen.findByRole("button", { name: /copied/i })).toBeInTheDocument();
  });

  it("says so when copying fails, leaving the link selectable", async () => {
    const fetchImpl = server({ "GET /invite-link": () => json(200, NO_LINK), "POST /invite-link": () => json(201, CREATED) });
    const user = userEvent.setup();
    panel(fetchImpl, { copyText: vi.fn().mockRejectedValue(new Error("denied")) });

    await user.click(await screen.findByRole("button", { name: /create invite link/i }));
    await user.click(await screen.findByRole("button", { name: /copy link/i }));

    expect(await screen.findByText(/could not copy/i)).toBeInTheDocument();
  });

  it("never shows a link for an existing one: only its domain and expiry", async () => {
    const fetchImpl = server({ "GET /invite-link": () => json(200, LINK) });
    panel(fetchImpl);

    expect(await screen.findByText(/limited to @acme\.test/i)).toBeInTheDocument();
    expect(screen.getByText(/expires/i)).toBeInTheDocument();
    expect(screen.queryByLabelText("Link to share")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /create invite link/i })).not.toBeInTheDocument();
  });

  it("replaces only after a confirm step, then shows the new link", async () => {
    const fetchImpl = server({ "GET /invite-link": () => json(200, LINK), "POST /invite-link": () => json(201, { ...CREATED, token: "fresh" }) });
    const user = userEvent.setup();
    panel(fetchImpl);

    await user.click(await screen.findByRole("button", { name: /replace link/i }));
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    await user.click(screen.getByRole("button", { name: /confirm replace/i }));

    expect(await screen.findByLabelText("Link to share")).toHaveValue("https://kh.example/admin/join#token=fresh");
  });

  it("revokes after a confirm step and goes back to no link", async () => {
    const fetchImpl = server({ "GET /invite-link": () => json(200, LINK), "DELETE /invite-link": () => new Response(null, { status: 204 }) });
    const user = userEvent.setup();
    panel(fetchImpl);

    await user.click(await screen.findByRole("button", { name: /revoke link/i }));
    await user.click(screen.getByRole("button", { name: /confirm revoke/i }));

    expect(await screen.findByText(/no invite link yet/i)).toBeInTheDocument();
    expect(fetchImpl.mock.calls.some(([url, init]) => url === "/api/accounts/invite-link" && init?.method === "DELETE")).toBe(true);
  });

  it("hides the domain field while SSO is configured, and posts no domain", async () => {
    const fetchImpl = server({ "GET /invite-link": () => json(200, { link: null, ssoConfigured: true }), "POST /invite-link": () => json(201, { ...CREATED, allowedEmailDomain: null }) });
    const user = userEvent.setup();
    panel(fetchImpl);

    await user.click(await screen.findByRole("button", { name: /create invite link/i }));

    expect(screen.queryByLabelText("Company email domain")).not.toBeInTheDocument();
    await waitFor(() => expect(bodyOf(fetchImpl, "POST /invite-link")).toEqual({}));
    expect(screen.getByText(/single sign-on/i)).toBeInTheDocument();
  });

  it("explains a refused public mail domain", async () => {
    const fetchImpl = server({
      "GET /invite-link": () => json(200, NO_LINK),
      "POST /invite-link": () => json(400, { error: "validation_failed", field: "allowedEmailDomain" }),
    });
    const user = userEvent.setup();
    panel(fetchImpl, { defaultDomain: "gmail.com" });

    await user.click(await screen.findByRole("button", { name: /create invite link/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/public mail providers/i);
  });

  it("offers a new link when the current one has expired", async () => {
    const expired = { link: { allowedEmailDomain: "acme.test", expiresAt: "2026-07-01T00:00:00.000Z", expired: true }, ssoConfigured: false };
    panel(server({ "GET /invite-link": () => json(200, expired) }));

    expect(await screen.findByText(/has expired/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create invite link/i })).toBeEnabled();
  });

  it("disables create until a domain is given", async () => {
    panel(server({ "GET /invite-link": () => json(200, NO_LINK) }), { defaultDomain: "" });

    expect(await screen.findByRole("button", { name: /create invite link/i })).toBeDisabled();
  });

  it("shows a load error with a Retry that reloads, never an automatic retry", async () => {
    let calls = 0;
    const fetchImpl = server({ "GET /invite-link": () => (++calls === 1 ? json(503, { error: "unavailable" }) : json(200, NO_LINK)) });
    const user = userEvent.setup();
    panel(fetchImpl);

    expect(await screen.findByRole("alert")).toHaveTextContent(/temporarily unavailable/i);
    expect(calls).toBe(1);
    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText(/no invite link yet/i)).toBeInTheDocument();
  });
});
