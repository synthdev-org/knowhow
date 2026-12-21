// plan-first-run.md Phase 3: the join screen, rendered through App so the
// route table and the shell's treatment of `/admin/join` are exercised too.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { App } from "../../App";
import { JoinScreen, tokenFromHash } from "./JoinScreen";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Routes by "METHOD /path" so call order does not matter. */
function server(routes: Record<string, () => Response | Promise<Response>>) {
  return vi.fn((url: string, init?: RequestInit) => {
    const handler = routes[`${init?.method ?? "GET"} ${url.replace("/api/accounts", "")}`];
    return Promise.resolve(handler ? handler() : json(404, { error: "not_found" }));
  });
}

const CSRF = () => json(200, { csrfToken: "csrf-1" });
const PASSWORD = () => json(200, { method: "password", domain: "acme.test" });

function renderJoin(fetchImpl: ReturnType<typeof server>, overrides: Partial<Parameters<typeof JoinScreen>[0]> = {}) {
  const navigate = vi.fn();
  const clearHash = vi.fn();
  render(<JoinScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={navigate} hash="#token=raw" clearHash={clearHash} {...overrides} />);
  return { navigate, clearHash };
}

async function fillAndSubmit(email = "ann@acme.test", password = "correct horse") {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Company email"), email);
  await user.type(screen.getByLabelText("Password"), password);
  await waitFor(() => expect(screen.getByRole("button", { name: /^join$/i })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: /^join$/i }));
}

describe("tokenFromHash", () => {
  it.each([
    ["#token=abc", "abc"],
    ["token=abc", "abc"],
    ["#token=a%2Fb", "a/b"],
    ["#token=", null],
    ["", null],
    ["#other=1", null],
  ])("reads %j as %j", (hash, expected) => {
    expect(tokenFromHash(hash)).toBe(expected);
  });
});

describe("JoinScreen", () => {
  it("removes the token from the address bar and previews it with the CSRF pair", async () => {
    const fetchImpl = server({ "GET /csrf": CSRF, "POST /join/preview": PASSWORD });
    const { clearHash } = renderJoin(fetchImpl);

    expect(await screen.findByText(/ending in @acme\.test/i)).toBeInTheDocument();
    expect(clearHash).toHaveBeenCalledTimes(1);
    const preview = fetchImpl.mock.calls.find(([url]) => url.endsWith("/join/preview"))!;
    expect(JSON.parse(preview[1]!.body as string)).toEqual({ token: "raw" });
    expect((preview[1]!.headers as Record<string, string>)["x-csrf-token"]).toBe("csrf-1");
  });

  it("names the domain in the form and uses a new-password field", async () => {
    renderJoin(server({ "GET /csrf": CSRF, "POST /join/preview": PASSWORD }));

    expect(await screen.findByLabelText("Company email")).toHaveAttribute("placeholder", "you@acme.test");
    expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "new-password");
  });

  it("joins with the token, email and password, then goes to the dashboard", async () => {
    const fetchImpl = server({ "GET /csrf": CSRF, "POST /join/preview": PASSWORD, "POST /join": () => json(201, { userId: "u", tenantId: "t", role: "member" }) });
    const { navigate } = renderJoin(fetchImpl);

    await fillAndSubmit();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/admin"));
    const join = fetchImpl.mock.calls.find(([url]) => url.endsWith("/api/accounts/join"))!;
    expect(JSON.parse(join[1]!.body as string)).toEqual({ token: "raw", email: "ann@acme.test", password: "correct horse" });
    expect((join[1]!.headers as Record<string, string>)["x-csrf-token"]).toBe("csrf-1");
  });

  it("sends the holder to the sign-in page when the organisation uses SSO", async () => {
    const { navigate } = renderJoin(server({ "GET /csrf": CSRF, "POST /join/preview": () => json(200, { method: "sso" }) }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/admin/login"));
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /sign-in page/i })).toHaveAttribute("href", "/admin/login");
  });

  it("says the link is no longer valid on a 410 preview", async () => {
    renderJoin(server({ "GET /csrf": CSRF, "POST /join/preview": () => json(410, { error: "invalid_or_expired_link" }) }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/no longer valid/i);
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  });

  it("says the link is invalid, calling nothing, when there is no token in the address", async () => {
    const fetchImpl = server({});
    const { clearHash } = renderJoin(fetchImpl, { hash: "" });

    expect(await screen.findByRole("alert")).toHaveTextContent(/no longer valid/i);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(clearHash).not.toHaveBeenCalled();
  });

  it("shows a server error, not 'invalid', when the preview fails for another reason", async () => {
    renderJoin(server({ "GET /csrf": CSRF, "POST /join/preview": () => json(503, { error: "unavailable" }) }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/temporarily unavailable/i);
  });

  it.each([
    ["domain_not_allowed", 400, { error: "domain_not_allowed" }, /ending in @acme\.test/i],
    ["a weak password", 400, { error: "validation_failed", field: "password" }, /at least 8 characters/i],
    ["a taken email", 409, { error: "email_in_use" }, /already has an account/i],
    ["rate limiting", 429, { error: "rate_limited" }, /too many attempts/i],
  ])("explains %s and keeps the form", async (_name, status, body, message) => {
    renderJoin(server({ "GET /csrf": CSRF, "POST /join/preview": PASSWORD, "POST /join": () => json(status, body) }));

    await fillAndSubmit();

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByLabelText("Company email")).toBeInTheDocument();
  });

  it("shows the invalid-link state when the join itself answers 410 (revoked in between)", async () => {
    renderJoin(server({ "GET /csrf": CSRF, "POST /join/preview": PASSWORD, "POST /join": () => json(410, { error: "invalid_or_expired_link" }) }));

    await fillAndSubmit();

    expect(await screen.findByRole("alert")).toHaveTextContent(/no longer valid/i);
  });

  it("goes to sign-in when SSO was configured after the preview (sso_required)", async () => {
    const { navigate } = renderJoin(
      server({ "GET /csrf": CSRF, "POST /join/preview": PASSWORD, "POST /join": () => json(403, { error: "sso_required" }) }),
    );

    await fillAndSubmit();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/admin/login"));
  });

  it("does not redirect to the login page on a 401-like failure of its own calls: a failed join stays on the page", async () => {
    const { navigate } = renderJoin(server({ "GET /csrf": CSRF, "POST /join/preview": PASSWORD, "POST /join": () => json(500, { error: "internal_error" }) }));

    await fillAndSubmit();

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("/admin/join through App", () => {
  it("renders the join screen with no nav and no session lookup", async () => {
    const fetchImpl = server({ "GET /csrf": CSRF, "POST /join/preview": PASSWORD });
    const original = window.fetch;
    window.fetch = fetchImpl as unknown as typeof fetch;
    window.history.replaceState(null, "", "/admin/join#token=raw");
    try {
      render(<App pathname="/admin/join" />);

      expect(await screen.findByRole("heading", { name: /join your team/i })).toBeInTheDocument();
      expect(await screen.findByLabelText("Company email")).toBeInTheDocument();
      expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
      expect(fetchImpl.mock.calls.some(([url]) => url.endsWith("/session"))).toBe(false);
      expect(window.location.hash).toBe("");
    } finally {
      window.fetch = original;
    }
  });
});
