// Wizard behaviour (plan-first-run.md Phase 4): save then continue, Skip, SSO off, member
// refused, save error, and no enforcement switch (Q8).
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { SetupWizardScreen } from "./SetupWizardScreen";

const REDIRECT = "https://kh.example.com/api/accounts/sso/callback";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const session = (role: "admin" | "member" = "admin") => jsonResponse(200, { userId: "u1", tenantId: "t1", role });
const noConfig = () => jsonResponse(200, { oidcConfig: null, redirectUri: REDIRECT });
const savedConfig = {
  id: "o1", issuer: "https://idp.example.com", clientId: "c1", allowedEmailDomain: "acme.com",
  ssoEnforced: false, status: "active", hasBeenUsedSuccessfully: false,
  createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
};

async function fillAndSave(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText("Issuer"), "https://idp.example.com");
  await user.type(screen.getByLabelText("Client ID"), "c1");
  await user.type(screen.getByLabelText("Client secret"), "s3cret");
  await user.type(screen.getByLabelText("Allowed email domain"), "acme.com");
  await user.click(screen.getByRole("button", { name: "Test connection" }));
}

describe("SetupWizardScreen", () => {
  it("shows the redirect URI before any config exists, says the password keeps working, and has no Require SSO switch", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(session()).mockResolvedValueOnce(noConfig());
    render(<SetupWizardScreen apiDeps={{ fetchImpl, navigate: vi.fn() }} />);

    expect(await screen.findByRole("heading", { name: "Secure sign-in" })).toBeInTheDocument();
    expect(screen.getByText(REDIRECT)).toBeInTheDocument();
    expect(screen.getByText(/password keeps working/i)).toBeInTheDocument();
    expect(screen.queryByText("Require SSO for this tenant")).not.toBeInTheDocument();
  });

  it("goes to /admin after a successful save", async () => {
    const navigate = vi.fn();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(noConfig())
      .mockResolvedValueOnce(jsonResponse(201, { oidcConfig: savedConfig }));
    render(<SetupWizardScreen apiDeps={{ fetchImpl, navigate }} />);

    await fillAndSave(userEvent.setup());

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/admin"));
    expect(fetchImpl.mock.calls[2]?.[0]).toBe("/api/accounts/oidc-config");
  });

  it("goes to /admin on Skip for now without saving", async () => {
    const navigate = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValueOnce(session()).mockResolvedValueOnce(noConfig());
    render(<SetupWizardScreen apiDeps={{ fetchImpl, navigate }} />);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Skip for now" }));

    expect(navigate).toHaveBeenCalledWith("/admin");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("names the two server variables and still offers Skip when SSO is off (404)", async () => {
    const navigate = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValueOnce(session()).mockResolvedValueOnce(jsonResponse(404, { error: "not_found" }));
    render(<SetupWizardScreen apiDeps={{ fetchImpl, navigate }} />);

    expect(await screen.findByText(/ACCOUNTS_OIDC_ENCRYPTION_KEY/)).toBeInTheDocument();
    expect(screen.getByText(/ACCOUNTS_OIDC_REDIRECT_BASE_URL/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Issuer")).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Skip for now" }));
    expect(navigate).toHaveBeenCalledWith("/admin");
  });

  it("refuses a member with no form", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(session("member")).mockResolvedValueOnce(noConfig());
    render(<SetupWizardScreen apiDeps={{ fetchImpl, navigate: vi.fn() }} />);

    expect(await screen.findByText("Only an admin can set up sign-in.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Issuer")).not.toBeInTheDocument();
  });

  it.each([
    [400, { error: "discovery_failed", field: "issuer" }, /discovery document/],
    [409, { error: "domain_taken", field: "allowedEmailDomain" }, /already used for SSO/],
    [400, { error: "invalid_argument", field: "allowedEmailDomain" }, /Public mail providers/],
  ])("keeps the %s refusal visible and stays on the page", async (status, body, message) => {
    const navigate = vi.fn();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(noConfig())
      .mockResolvedValueOnce(jsonResponse(status, body));
    render(<SetupWizardScreen apiDeps={{ fetchImpl, navigate }} />);

    await fillAndSave(userEvent.setup());

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("shows an error and stays on the page when the save fails with a server error", async () => {
    const navigate = vi.fn();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(noConfig())
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal" }));
    render(<SetupWizardScreen apiDeps={{ fetchImpl, navigate }} />);

    await fillAndSave(userEvent.setup());

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });
});
