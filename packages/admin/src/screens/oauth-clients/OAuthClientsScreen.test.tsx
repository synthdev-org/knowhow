import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { OAuthClientsScreen } from "./OAuthClientsScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function oauthClient(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "c1",
    issuer: "https://idp.example.com",
    clientId: "client-abc",
    accessLevel: "internal",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastVerificationError: null,
    lastVerificationErrorAt: null,
    ...overrides,
  };
}

async function fillRegisterForm(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.type(screen.getByLabelText("Issuer URL"), "https://idp.example.com");
  await user.type(screen.getByLabelText("Client ID"), "client-abc");
  await user.type(screen.getByLabelText("Access token"), "a-real-token");
}

describe("OAuthClientsScreen", () => {
  it("renders oauth client summaries from the list response", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse(200, {
        oauthClients: [
          oauthClient({ id: "c1", issuer: "https://idp-one.example.com", clientId: "client-one" }),
          oauthClient({ id: "c2", issuer: "https://idp-two.example.com", clientId: "client-two", status: "revoked" }),
        ],
      }),
    );

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("https://idp-one.example.com")).toBeInTheDocument();
    expect(screen.getByText("client-one")).toBeInTheDocument();
    expect(screen.getByText("https://idp-two.example.com")).toBeInTheDocument();
    expect(screen.getByText("client-two")).toBeInTheDocument();

    const [url] = fetchImpl.mock.calls[0] as [string];
    expect(url).toBe("/api/accounts/oauth-clients");
  });

  it("renders an empty state, not a bare table with only headers, when the tenant has no OAuth clients", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }));

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText(/no oauth clients yet/i)).toBeInTheDocument();
    expect(screen.queryByText("Issuer")).not.toBeInTheDocument();
  });

  it("renders an inline Alert with a Retry action when the initial list load fails", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }));

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("registers a new client and appends the returned row directly to the table, without a second fetch", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }))
      .mockResolvedValueOnce(
        jsonResponse(201, {
          oauthClient: oauthClient({ id: "c9", issuer: "https://idp.example.com", clientId: "client-abc" }),
        }),
      );
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /register new client/i }));
    await fillRegisterForm(user);
    await user.click(screen.getByRole("button", { name: /^register client$/i }));

    expect(await screen.findByText("https://idp.example.com")).toBeInTheDocument();
    expect(screen.getByText("client-abc")).toBeInTheDocument();
    // Exactly the initial list GET plus the register POST — no re-fetch,
    // unlike ApiKeysScreen's issue flow (there is no shown-once secret here
    // to protect by re-fetching).
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [, registerInit] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(registerInit.body as string)).toEqual({
      issuer: "https://idp.example.com",
      clientId: "client-abc",
      proofToken: "a-real-token",
      accessLevel: "internal",
    });
  });

  it("Escape closes the register-client modal and returns focus to the triggering button, same as Cancel", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }));
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    const triggerButton = await screen.findByRole("button", { name: /register new client/i });
    await user.click(triggerButton);
    await screen.findByRole("dialog");

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(triggerButton).toHaveFocus();
  });

  it("shows the never-stored helper text under the access token field", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }));
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /register new client/i }));

    expect(screen.getByText(/verified once and never stored/i)).toBeInTheDocument();
  });

  it("disables the submit button and shows 'Registering…' while a registration is in flight", async () => {
    let resolveRegister!: (value: Response) => void;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => (resolveRegister = resolve)));
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /register new client/i }));
    await fillRegisterForm(user);
    await user.click(screen.getByRole("button", { name: /^register client$/i }));

    const submitButton = await screen.findByRole("button", { name: /registering/i });
    expect(submitButton).toBeDisabled();

    resolveRegister(jsonResponse(201, { oauthClient: oauthClient({ id: "c9" }) }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /registering/i })).not.toBeInTheDocument());
  });

  it.each([
    { serverError: "unreachable", expected: /could not reach the issuer/i },
    { serverError: "host_not_allowed", expected: /isn't allowed/i },
    { serverError: "malformed_document", expected: /didn't return a valid oidc discovery document/i },
    { serverError: "proof_token_invalid", expected: /could not be verified/i },
  ])("shows distinct copy for a $serverError discovery/verification failure", async ({ serverError, expected }) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }))
      .mockResolvedValueOnce(jsonResponse(400, { error: serverError, field: "issuer" }));
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /register new client/i }));
    await fillRegisterForm(user);
    await user.click(screen.getByRole("button", { name: /^register client$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });

  it("shows distinct copy for a duplicate-registration (409 conflict) failure", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }))
      .mockResolvedValueOnce(jsonResponse(409, { error: "conflict" }));
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /register new client/i }));
    await fillRegisterForm(user);
    await user.click(screen.getByRole("button", { name: /^register client$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/already registered/i);
  });

  it("shows network-error copy, distinct from the typed server failures, when the request never reaches the server", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }))
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockRejectedValueOnce(new TypeError("network down"));
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /register new client/i }));
    await fillRegisterForm(user);
    await user.click(screen.getByRole("button", { name: /^register client$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/network error/i);
  });

  it("does not auto-retry a failed registration — it offers an explicit retry that re-issues the same request", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { oauthClients: [] }))
      .mockResolvedValueOnce(jsonResponse(409, { error: "conflict" }))
      .mockResolvedValueOnce(
        jsonResponse(201, { oauthClient: oauthClient({ id: "c9", issuer: "https://idp.example.com", clientId: "client-abc" }) }),
      );
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("button", { name: /register new client/i }));
    await fillRegisterForm(user);
    await user.click(screen.getByRole("button", { name: /^register client$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/already registered/i);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [secondUrl, secondInit] = fetchImpl.mock.calls[1] as [string, RequestInit];
    const [thirdUrl, thirdInit] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(thirdUrl).toBe(secondUrl);
    expect(thirdInit.body).toBe(secondInit.body);
    expect(await screen.findByText("client-abc")).toBeInTheDocument();
  });

  it("calls the api client to revoke a client after a two-step confirmation", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { oauthClients: [oauthClient({ id: "c1", clientId: "client-abc" })] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("client-abc");
    await user.click(screen.getByRole("button", { name: /^revoke$/i }));
    await user.click(screen.getByRole("button", { name: /confirm revoke/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/accounts/oauth-clients/c1");
    expect(init.method).toBe("DELETE");
    expect(await screen.findByText("revoked")).toBeInTheDocument();
  });

  it("does not auto-retry a failed revoke — it offers an explicit retry instead", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { oauthClients: [oauthClient({ id: "c1", clientId: "client-abc" })] }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "internal_error" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const user = userEvent.setup();

    render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("client-abc");
    await user.click(screen.getByRole("button", { name: /^revoke$/i }));
    await user.click(screen.getByRole("button", { name: /confirm revoke/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent("internal_error");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/oauth-clients/c1");
    expect(init.method).toBe("DELETE");
  });

  describe("oauthResolutionEnabled warning banner (code-review finding)", () => {
    it("shows a warning banner when the list response reports oauthResolutionEnabled: false", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { oauthClients: [], oauthResolutionEnabled: false }));

      render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

      expect(await screen.findByText(/oauth resolution is currently disabled/i)).toBeInTheDocument();
    });

    it("does not show the warning banner when oauthResolutionEnabled: true", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { oauthClients: [], oauthResolutionEnabled: true }));

      render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

      await screen.findByText(/no oauth clients yet/i);
      expect(screen.queryByText(/oauth resolution is currently disabled/i)).not.toBeInTheDocument();
    });

    it("does not show the warning banner before the initial load resolves", async () => {
      const fetchImpl = vi.fn().mockReturnValueOnce(new Promise<Response>(() => undefined));

      render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

      expect(screen.queryByText(/oauth resolution is currently disabled/i)).not.toBeInTheDocument();
    });
  });

  describe("last verification error indicator", () => {
    it("renders the indicator with the error and timestamp when lastVerificationError is present", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(
        jsonResponse(200, {
          oauthClients: [
            oauthClient({
              id: "c1",
              clientId: "client-abc",
              lastVerificationError: "jwks_fetch_failed",
              lastVerificationErrorAt: "2026-08-10T12:00:00.000Z",
            }),
          ],
        }),
      );

      render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

      const indicator = await screen.findByTestId("oauth-client-last-error");
      expect(indicator.getAttribute("title")).toContain("jwks_fetch_failed");
      expect(indicator.getAttribute("title")).toMatch(/Aug 10, 2026, \d{2}:\d{2} (AM|PM)/);
      expect(indicator.getAttribute("title")).not.toContain("2026-08-10T12:00:00.000Z");
      expect(indicator.getAttribute("aria-label")).toContain("jwks_fetch_failed");
    });

    it("does not render the indicator when lastVerificationError is null", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(
        jsonResponse(200, { oauthClients: [oauthClient({ id: "c1", clientId: "client-abc", lastVerificationError: null })] }),
      );

      render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

      await screen.findByText("client-abc");
      expect(screen.queryByTestId("oauth-client-last-error")).not.toBeInTheDocument();
    });

    it("never replaces the status badge's own active/revoked text — the indicator is additive", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(
        jsonResponse(200, {
          oauthClients: [
            oauthClient({
              id: "c1",
              clientId: "client-abc",
              status: "active",
              lastVerificationError: "jwks_fetch_failed",
              lastVerificationErrorAt: "2026-08-10T12:00:00.000Z",
            }),
          ],
        }),
      );

      render(<OAuthClientsScreen apiDeps={{ fetchImpl }} />);

      await screen.findByTestId("oauth-client-last-error");
      expect(screen.getByText("active")).toBeInTheDocument();
    });
  });
});
