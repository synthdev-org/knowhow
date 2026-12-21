// plan-first-run.md Phase 2: the claim form and LoginScreen's install-status gate.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { LoginScreen } from "./LoginScreen";
import { slugifyCompanyKey } from "./ClaimScreen";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const unclaimed = () => json(200, { claimed: false, signupEnabled: true });

/** Routes by path so call order does not matter. */
function server(routes: Record<string, () => Response | Promise<Response>>) {
  return vi.fn((url: string) => {
    const handler = routes[url.replace("/api/accounts", "")];
    return Promise.resolve(handler ? handler() : json(404, { error: "not_found" }));
  });
}

async function fillClaim(): Promise<void> {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Company name"), "Acme Corp");
  await user.type(screen.getByLabelText("Admin email"), "a@acme.com");
  await user.type(screen.getByLabelText("Password"), "longenough1");
  await waitFor(() => expect(screen.getByRole("button", { name: /claim this install/i })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: /claim this install/i }));
}

describe("slugifyCompanyKey", () => {
  it("lowercases and collapses separators", () => {
    expect(slugifyCompanyKey("  Acme, Corp & Co.! ")).toBe("acme-corp-co");
  });
});

describe("LoginScreen install gate", () => {
  it("shows the claim form, saying the account becomes admin, when unclaimed and signup is on", async () => {
    const fetchImpl = server({ "/install": unclaimed, "/csrf": () => json(200, { csrfToken: "t" }) });
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: /claim this install/i })).toBeInTheDocument();
    expect(screen.getByText(/makes your account its admin/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "new-password");
  });

  it("says signup is turned off, with no form, when unclaimed and disabled", async () => {
    const fetchImpl = server({ "/install": () => json(200, { claimed: false, signupEnabled: false }) });
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    expect(await screen.findByText(/sign-up is turned off on this server/i)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  });

  it("shows the login form when claimed", async () => {
    const fetchImpl = server({ "/install": () => json(200, { claimed: true, signupEnabled: true }), "/csrf": () => json(200, { csrfToken: "t" }) });
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    expect(await screen.findByLabelText("Email")).toBeInTheDocument();
  });

  it("on a failed install read shows the login form, never the claim form, and a retry that recovers", async () => {
    let installOk = false;
    const fetchImpl = server({
      "/install": () => (installOk ? unclaimed() : json(500, { error: "boom" })),
      "/csrf": () => json(200, { csrfToken: "t" }),
    });
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    expect(await screen.findByLabelText("Email")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /claim this install/i })).not.toBeInTheDocument();

    installOk = true;
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: /claim this install/i })).toBeInTheDocument();
  });
});

describe("ClaimScreen submit", () => {
  it("posts the prefilled key with the csrf header and goes to /admin/setup", async () => {
    const register = vi.fn(() => json(201, { userId: "u", tenantId: "t", role: "admin" }));
    const fetchImpl = server({ "/install": unclaimed, "/csrf": () => json(200, { csrfToken: "tok" }), "/register": register });
    const navigate = vi.fn();
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={navigate} />);

    await fillClaim();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/admin/setup"));
    const call = fetchImpl.mock.calls.find(([url]) => url.endsWith("/register")) as unknown as [string, RequestInit];
    expect(JSON.parse(call[1].body as string)).toEqual({ companyKey: "acme-corp", companyName: "Acme Corp", adminEmail: "a@acme.com", adminPassword: "longenough1" });
    expect((call[1].headers as Record<string, string>)["x-csrf-token"]).toBe("tok");
  });

  it("on install_claimed shows the admin-exists notice and the login form", async () => {
    const fetchImpl = server({
      "/install": unclaimed,
      "/csrf": () => json(200, { csrfToken: "t" }),
      "/register": () => json(409, { error: "install_claimed" }),
    });
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    await fillClaim();

    expect(await screen.findByText("This install already has an admin.")).toBeInTheDocument();
    expect(await screen.findByLabelText("Email")).toBeInTheDocument();
  });

  it("announces and focuses a validation error, keeping the form", async () => {
    const fetchImpl = server({
      "/install": unclaimed,
      "/csrf": () => json(200, { csrfToken: "t" }),
      "/register": () => json(400, { error: "must be at least 8 characters", field: "adminPassword" }),
    });
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    await fillClaim();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("adminPassword");
    await waitFor(() => expect(alert.parentElement).toHaveFocus());
    expect(screen.getByLabelText("Company name")).toBeInTheDocument();
  });

  it("says an operator must fix it on install_unavailable", async () => {
    const fetchImpl = server({
      "/install": unclaimed,
      "/csrf": () => json(200, { csrfToken: "t" }),
      "/register": () => json(409, { error: "install_unavailable" }),
    });
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    await fillClaim();

    expect(await screen.findByRole("alert")).toHaveTextContent(/operator/i);
  });
});

describe("ClaimScreen form preparation", () => {
  it("says the form could not be prepared when the csrf fetch fails, and posts nothing", async () => {
    const register = vi.fn(() => json(201, {}));
    const fetchImpl = server({ "/install": unclaimed, "/csrf": () => json(500, { error: "boom" }), "/register": register });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    expect(await screen.findByText(/could not prepare the form/i)).toBeInTheDocument();
    expect(register).not.toHaveBeenCalled();
  });

  it("stops deriving the key from the name once the key is edited by hand", async () => {
    const fetchImpl = server({ "/install": unclaimed, "/csrf": () => json(200, { csrfToken: "t" }) });
    const user = userEvent.setup();
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    await user.type(await screen.findByLabelText("Company name"), "Acme");
    const key = screen.getByLabelText("Company key");
    await user.clear(key);
    await user.type(key, "custom");
    await user.type(screen.getByLabelText("Company name"), " Corp");

    expect(key).toHaveValue("custom");
  });
});

describe("ClaimScreen refusals", () => {
  it("asks for a reload when the register call is refused for its csrf token", async () => {
    const fetchImpl = server({
      "/install": unclaimed,
      "/csrf": () => json(200, { csrfToken: "t" }),
      "/register": () => json(403, { error: "csrf" }),
    });
    render(<LoginScreen apiDeps={{ fetchImpl: fetchImpl as unknown as typeof fetch }} navigate={vi.fn()} />);

    await fillClaim();

    expect(await screen.findByRole("alert")).toHaveTextContent(/reload and try again/i);
  });
});
