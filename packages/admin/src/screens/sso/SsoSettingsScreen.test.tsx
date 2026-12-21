// Combined wiring + rendering coverage for SsoSettingsScreen/
// SsoSettingsPanel (spec-sso.md UX "Admin settings — new 'Single Sign-On'
// panel", plan-sso-delivery.md Phase 3 — no separate SsoSettingsPanel.test.tsx
// exists per the plan's own Tests subsection for this phase, mirroring
// ConnectorsScreen.test.tsx's own "one combined file" precedent) — loading
// skeleton, fetch-and-render (both the empty and the already-configured
// state), error+retry, a successful save's toast/badge refresh, a
// member-role render's disabled mutating controls, and (AppShell.test.tsx's
// own technique) a matchMedia-stubbed narrow-viewport smoke check.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SsoSettingsScreen } from "./SsoSettingsScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function session(role: "admin" | "member" = "admin") {
  return { userId: "u1", tenantId: "t1", role };
}

function oidcConfig(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "oidc-1",
    issuer: "https://issuer.example.com",
    clientId: "client-abc",
    allowedEmailDomain: "acme.com",
    ssoEnforced: false,
    status: "active",
    hasBeenUsedSuccessfully: false,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("SsoSettingsScreen", () => {
  it("shows a loading skeleton while the initial fetch is in flight", () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(screen.getByLabelText("Loading SSO settings")).toBeInTheDocument();
  });

  it("fetches GET /api/accounts/session and GET /api/accounts/oidc-config on mount and renders the empty state when the tenant has never configured SSO", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: null }));

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("No SSO configured yet. Fill in the form below to connect your identity provider.")).toBeInTheDocument();
    expect(screen.getByLabelText("Issuer")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Test connection" })).toBeInTheDocument();

    const urls = fetchImpl.mock.calls.map((call) => call[0] as string);
    expect(urls).toContain("/api/accounts/session");
    expect(urls).toContain("/api/accounts/oidc-config");
  });

  it("renders the existing configuration's fields (client secret always blank) and a 'pending first sign-in' badge when a config already exists but has never been used successfully", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig() }));

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText("Configured — pending first sign-in")).toBeInTheDocument();
    expect(screen.getByLabelText("Issuer")).toHaveValue("https://issuer.example.com");
    expect(screen.getByLabelText("Client ID")).toHaveValue("client-abc");
    expect(screen.getByLabelText("Allowed email domain")).toHaveValue("acme.com");
    expect(screen.getByLabelText("Client secret")).toHaveValue("");

    // R11's guard (spec-sso.md): the switch stays disabled until
    // `hasBeenUsedSuccessfully` is true — false for this fixture (a config
    // that has never completed a successful sign-in). See the "toggling the
    // unlocked 'Require SSO' switch" tests below for the unlocked case.
    expect(screen.getByRole("switch", { name: "Require SSO for this tenant" })).toBeDisabled();
  });

  it("explains that SSO is not enabled on the server when the oidc-config route 404s", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(404, { error: "not_found" }));

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByText(/not enabled on this server.*ACCOUNTS_OIDC_ENCRYPTION_KEY/)).toBeInTheDocument();
  });

  it("maps a failed fetch to a danger alert with a retry action, and recovers on retry", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(503, { error: "unavailable" }))
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: null }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("The server is temporarily unavailable. Try again shortly.");

    await user.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("No SSO configured yet. Fill in the form below to connect your identity provider.")).toBeInTheDocument();
  });

  it("a successful 'Test connection' save posts the form, shows a confirmation toast, and refreshes the badge/switch state in place", async () => {
    const saved = oidcConfig({ id: "oidc-2", issuer: "https://idp.acme.com", clientId: "new-client", allowedEmailDomain: "acme.com" });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: null }))
      .mockResolvedValueOnce(jsonResponse(201, { oidcConfig: saved }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("No SSO configured yet. Fill in the form below to connect your identity provider.");

    await user.type(screen.getByLabelText("Issuer"), "https://idp.acme.com");
    await user.type(screen.getByLabelText("Client ID"), "new-client");
    await user.type(screen.getByLabelText("Client secret"), "s3cr3t");
    await user.type(screen.getByLabelText("Allowed email domain"), "acme.com");
    await user.click(screen.getByRole("button", { name: "Test connection" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/oidc-config");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      issuer: "https://idp.acme.com",
      clientId: "new-client",
      clientSecret: "s3cr3t",
      allowedEmailDomain: "acme.com",
    });

    expect(await screen.findByRole("status")).toHaveTextContent("SSO configuration saved.");
    expect(await screen.findByText("Configured — pending first sign-in")).toBeInTheDocument();
    // The client secret field never redisplays what was just saved (write-
    // only "shown once" convention).
    expect(screen.getByLabelText("Client secret")).toHaveValue("");
  });

  it.each([
    [409, { error: "domain_taken", field: "allowedEmailDomain" }, /already used for SSO by another organisation/],
    [400, { error: "invalid_argument", field: "allowedEmailDomain" }, /Public mail providers are not allowed/],
  ])("explains a refused email domain claim (%i)", async (status, body, copy) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig() }))
      .mockResolvedValueOnce(jsonResponse(status, body));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByLabelText("Client secret");
    await user.type(screen.getByLabelText("Client secret"), "secret");
    await user.click(screen.getByRole("button", { name: "Test connection" }));

    expect(await screen.findByText(copy)).toBeInTheDocument();
  });

  it("updates (PUT) rather than creates when a configuration already exists", async () => {
    const existing = oidcConfig();
    const updated = oidcConfig({ issuer: "https://new-issuer.example.com" });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: existing }))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: updated }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByLabelText("Client secret");
    await user.type(screen.getByLabelText("Client secret"), "new-secret");
    await user.click(screen.getByRole("button", { name: "Test connection" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/oidc-config");
    expect(init.method).toBe("PUT");
  });

  // Regression test for a bug where the client secret field failed to
  // blank out after a save that rotated ONLY the secret — the realistic
  // case a secret-only rotation exists for. The panel's effect used to key
  // off `oidcConfig?.id`/`.issuer`/`.clientId`/`.allowedEmailDomain`
  // individually; when a save leaves every one of those fields unchanged
  // (as a pure secret rotation does), that field-keyed dependency array
  // saw no change and skipped resetting the field, leaving the just-typed
  // plaintext secret sitting in state/the DOM despite the "ALWAYS
  // redisplays empty, even immediately after a successful save" contract.
  it("blanks the client secret field after a save that rotates ONLY the secret (every other field unchanged)", async () => {
    const existing = oidcConfig();
    // Deliberately identical to `existing` in every field the old
    // dependency array checked (including `id`) — a secret-only rotation's
    // response is indistinguishable from the pre-save config in every field
    // this panel renders.
    const rotated = oidcConfig();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: existing }))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: rotated }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByLabelText("Client secret");
    await user.type(screen.getByLabelText("Client secret"), "rotated-secret");
    await user.click(screen.getByRole("button", { name: "Test connection" }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(await screen.findByRole("status")).toHaveTextContent("SSO configuration saved.");
    expect(screen.getByLabelText("Client secret")).toHaveValue("");
  });

  // Regression test for a bug where the client secret field's placeholder
  // claimed "unchanged unless you enter a new one" while the backend has no
  // leave-unchanged affordance for this field at all (a full PUT replacement
  // — see update-oidc-config.ts's own header comment) — so an admin editing
  // only, say, the allowed email domain would reasonably leave the secret
  // blank per the UI's own text, and the save would then fail.
  it("shows an accurate 'required every save' placeholder on the client secret field, not a false 'unchanged' claim", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig() }));

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    const secretInput = await screen.findByLabelText("Client secret");
    expect(secretInput).toHaveAttribute("placeholder", "Required — re-enter your client secret to save any change");
  });

  // Regression test for the same bug's downstream symptom: since the
  // placeholder used to imply leaving the secret blank was safe, a save with
  // a blank secret against an existing config hits the server's generic
  // `invalid_argument` validation failure — previously surfaced to the admin
  // as the raw, cryptic string "invalid_argument" via describeApiError's
  // unmapped-default fallback.
  it("maps a blank-client-secret save failure (400 invalid_argument) to a clear message instead of the raw error code", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig() }))
      .mockResolvedValueOnce(jsonResponse(400, { error: "invalid_argument" }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByLabelText("Client secret");
    // Deliberately leave the client secret blank — the exact scenario the
    // old placeholder text made look safe.
    await user.click(screen.getByRole("button", { name: "Test connection" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Check that every field, including the client secret, is filled in.");
    expect(screen.queryByText("invalid_argument")).not.toBeInTheDocument();
  });

  // Regression test for a bug where the "Require SSO for this tenant"
  // switch became enabled (clickable) once `hasBeenUsedSuccessfully` was
  // true, but its `onChange` was permanently wired to a no-op — an admin
  // whose tenant had completed one real SSO sign-in could click a live-
  // looking switch that silently did nothing, with no way to ever enable
  // SSO enforcement from this UI even though the backend
  // (`UpdateOidcConfig`) has always accepted and enforced R11's
  // `ssoEnforced`/`hasBeenUsedSuccessfully` guard.
  it("keeps the 'Require SSO' switch disabled for a disabled configuration, so a toggle cannot re-enable it", async () => {
    const disabled = oidcConfig({ hasBeenUsedSuccessfully: true, status: "disabled" });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: disabled }));

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("switch", { name: "Require SSO for this tenant" })).toBeDisabled();
  });

  it("toggling the unlocked 'Require SSO' switch calls PUT /oidc-config with ssoEnforced: true and refreshes the switch state", async () => {
    const unlocked = oidcConfig({ hasBeenUsedSuccessfully: true });
    const enforced = oidcConfig({ hasBeenUsedSuccessfully: true, ssoEnforced: true });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: unlocked }))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: enforced }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    const enforceSwitch = await screen.findByRole("switch", { name: "Require SSO for this tenant" });
    expect(enforceSwitch).not.toBeDisabled();
    expect(enforceSwitch).not.toBeChecked();

    // A half-typed secret in the form must not travel with the toggle.
    await user.type(screen.getByLabelText("Client secret"), "typo");
    await user.click(enforceSwitch);

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [url, init] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/accounts/oidc-config");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      issuer: unlocked.issuer,
      clientId: unlocked.clientId,
      allowedEmailDomain: unlocked.allowedEmailDomain,
      ssoEnforced: true,
    });

    expect(await screen.findByRole("status")).toHaveTextContent("SSO configuration saved.");
    expect(screen.getByRole("switch", { name: "Require SSO for this tenant" })).toBeChecked();
  });

  // Proves the switch reaches a REAL request (rather than being a no-op)
  // even when the admin hasn't re-typed the client secret first — it must
  // fail with the same friendly copy a blank-secret "Test connection" save
  // already produces, not silently do nothing.
  it("toggling the unlocked 'Require SSO' switch without a client secret surfaces the same 'fill in every field' error a blank-secret save does", async () => {
    const unlocked = oidcConfig({ hasBeenUsedSuccessfully: true });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: unlocked }))
      .mockResolvedValueOnce(jsonResponse(400, { error: "invalid_argument" }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    const enforceSwitch = await screen.findByRole("switch", { name: "Require SSO for this tenant" });
    await user.click(enforceSwitch);

    expect(await screen.findByRole("alert")).toHaveTextContent("Check that every field, including the client secret, is filled in.");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("retries a failed toggle as the same toggle, not as a form save with a blank secret", async () => {
    const unlocked = oidcConfig({ hasBeenUsedSuccessfully: true });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: unlocked }))
      .mockResolvedValueOnce(jsonResponse(503, { error: "unavailable" }))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: { ...unlocked, ssoEnforced: true } }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    await user.click(await screen.findByRole("switch", { name: "Require SSO for this tenant" }));
    await user.click(await screen.findByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    const bodies = fetchImpl.mock.calls.slice(2).map(([, init]) => (init as RequestInit).body);
    expect(bodies[1]).toBe(bodies[0]);
  });

  it("P8: says Require SSO was turned off when a save drops it", async () => {
    const enforced = oidcConfig({ hasBeenUsedSuccessfully: true, ssoEnforced: true });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: enforced }))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig({ issuer: "https://new-idp.example.com" }) }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);
    await user.type(await screen.findByLabelText("Client secret"), "new-secret");
    await user.click(screen.getByRole("button", { name: /test connection/i }));

    expect(await screen.findByRole("status")).toHaveTextContent("Requiring SSO is now off");
    expect(screen.getByRole("switch", { name: "Require SSO for this tenant" })).not.toBeChecked();
  });

  it("retries a failed form save with what is in the form now", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig() }))
      .mockResolvedValueOnce(jsonResponse(503, { error: "unavailable" }))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig() }));
    const user = userEvent.setup();

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);
    await user.type(await screen.findByLabelText("Client secret"), "s3cret");
    await user.click(screen.getByRole("button", { name: /test connection/i }));
    await user.click(await screen.findByRole("button", { name: /retry/i }));

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    const [, init] = fetchImpl.mock.calls[3] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ clientSecret: "s3cret" });
  });

  it("renders every mutating control disabled (never hidden) for a member-role session", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("member")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig() }));

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    await screen.findByText("Configured — pending first sign-in");

    expect(screen.getByLabelText("Issuer")).toBeDisabled();
    expect(screen.getByLabelText("Client ID")).toBeDisabled();
    expect(screen.getByLabelText("Client secret")).toBeDisabled();
    expect(screen.getByLabelText("Allowed email domain")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Require SSO for this tenant" })).toBeDisabled();
  });

  it("sends nothing when a member re-enables the Require SSO switch in the DOM and clicks it", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("member")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: oidcConfig({ hasBeenUsedSuccessfully: true }) }));

    render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);
    const toggle = await screen.findByRole<HTMLInputElement>("switch", { name: "Require SSO for this tenant" });
    toggle.disabled = false;
    fireEvent.click(toggle);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

// AppShell.test.tsx's own `matchMedia`-stub technique
// (packages/admin/src/shell/AppShell.test.tsx:16-27), applied here even
// though this screen has no responsive branching of its own (unlike
// AppShell, nothing in SsoSettingsPanel reads `matchMedia`) — a deliberate
// regression guard proving the panel renders every control unconditionally
// regardless of the shell's own collapsed/expanded state, per plan-sso-
// delivery.md Phase 3's Tests subsection and spec-sso.md UX "Responsive":
// "the form stacks to one column below the 768px breakpoint... no new
// layout mechanism introduced" — there being no new layout mechanism is
// exactly what this test proves by construction.
describe("SsoSettingsScreen — 768px breakpoint smoke check", () => {
  function stubMatchMedia(matches: boolean): void {
    const mediaQueryList = {
      matches,
      media: "(max-width: 768px)",
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue(mediaQueryList));
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders every field and the save action reachable with a narrow-viewport matchMedia stubbed in", async () => {
    stubMatchMedia(true);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, session("admin")))
      .mockResolvedValueOnce(jsonResponse(200, { oidcConfig: null }));

    const { container } = render(<SsoSettingsScreen apiDeps={{ fetchImpl }} />);

    expect(await screen.findByRole("heading", { name: "Single Sign-On" })).toBeInTheDocument();
    // The single-column claim's actual mechanism: the panel's root is a
    // `Stack` (`@knowhow/ui`'s vertical-flex primitive, unconditionally
    // `flex flex-col`, no breakpoint-gated alternate layout) — real evidence
    // there's no multi-column mode this narrow-viewport stub could regress
    // into, not just that the component renders without crashing.
    expect(container.querySelector(".flex-col")).not.toBeNull();
    expect(screen.getByLabelText("Issuer")).toBeInTheDocument();
    expect(screen.getByLabelText("Client ID")).toBeInTheDocument();
    expect(screen.getByLabelText("Client secret")).toBeInTheDocument();
    expect(screen.getByLabelText("Allowed email domain")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeInTheDocument();
  });
});
