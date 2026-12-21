// docs/specs/spec-sso.md UX "Login page" / plan-sso-delivery.md Phase 5:
// extends the pre-SSO single-step form's own test suite for the email-first
// progressive-disclosure flow — "Continue" resolves `GET /login-method`
// first; a password field never appears until that resolves to
// `{method:'password'}`.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DASHBOARD_ROUTE, LoginScreen, SignInScreen, submitButtonLabel } from "./LoginScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** jsdom implements no `window.matchMedia` at all — mirrors
 * `AppShell.test.tsx`'s own `stubMatchMedia` helper (Acceptance scenario 7's
 * "same technique as Phase 3's admin-panel version"). LoginScreen itself
 * introduces no NEW breakpoint-dependent branch (its single-column layout is
 * already breakpoint-independent — plan-sso-delivery.md Phase 5's own
 * bullet: "no new layout mechanism") — this proves that claim rather than
 * assuming it, the same way AppShell's suite proves its own collapse. */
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

/** Fills the email step and clicks "Continue" — every test now needs this
 * before a password field exists at all. */
async function continueWithEmail(email = "admin@example.com"): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email"), email);
  await user.click(screen.getByRole("button", { name: /continue/i }));
}

async function fillAndSubmitPassword(password = "hunter2"): Promise<void> {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: /log in/i }));
}

describe("LoginScreen — email step", () => {
  it("fetches a csrf token on mount and does not show the password field yet", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /continue/i })).toBeInTheDocument();
  });

  it("does not submit before the csrf token has been fetched", async () => {
    const fetchImpl = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    const continueButton = screen.getByRole("button", { name: /continue/i });
    expect(continueButton).toBeDisabled();
  });

  it("on {method:'password'}, calls GET /login-method with the entered email and reveals the password field in place", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }));
    const navigate = vi.fn();

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await continueWithEmail("admin@example.com");

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const [loginMethodUrl] = fetchImpl.mock.calls[1] as [string];
    expect(loginMethodUrl).toBe("/api/accounts/login-method?email=admin%40example.com");
    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("regression: a 404 from /login-method (SSO not configured — ACCOUNTS_SSO_ENABLED=false, so the route is never wired) reveals the password field instead of showing the route's raw {error:\"not_found\"} body as a login error", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(404, { error: "not_found" }));
    const navigate = vi.fn();

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await continueWithEmail("admin@example.com");

    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("on {method:'sso'} with SSO required, shows the 'Redirecting…' transient state (aria-live=polite) and navigates to startUrl, without ever revealing a password field", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "sso", startUrl: "https://idp.example.com/authorize?x=1", passwordAllowed: false }));
    const navigate = vi.fn();

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await continueWithEmail("employee@acme.com");

    const status = await screen.findByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent(/redirecting/i);
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://idp.example.com/authorize?x=1"));
    expect(screen.queryByRole("button", { name: /use password instead/i })).not.toBeInTheDocument();
  });

  const optionalSso = { method: "sso", startUrl: "https://idp.example.com/authorize?x=3", passwordAllowed: true };

  async function renderAtChoiceStep(...responses: (Response | Promise<Response>)[]) {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" })).mockResolvedValueOnce(jsonResponse(200, optionalSso));
    for (const response of responses) {
      fetchImpl.mockResolvedValueOnce(response);
    }
    const navigate = vi.fn();
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await continueWithEmail();
    return { navigate, sso: await screen.findByRole("button", { name: /continue with single sign-on/i }) };
  }

  it("with SSO optional, does not redirect: focuses a described SSO button that redirects only when chosen", async () => {
    const { navigate, sso } = await renderAtChoiceStep();

    await waitFor(() => expect(sso).toHaveFocus());
    expect(sso).toHaveAccessibleDescription(/single sign-on/i);
    expect(navigate).not.toHaveBeenCalled();

    await userEvent.setup().keyboard("{Enter}");

    expect(navigate).toHaveBeenCalledWith(optionalSso.startUrl);
    expect(screen.getByRole("status")).toHaveTextContent(/redirecting/i);
  });

  it("with SSO optional, 'Use a different email' returns to an editable email field", async () => {
    await renderAtChoiceStep();

    await userEvent.setup().click(screen.getByRole("button", { name: /different email/i }));

    expect(screen.getByRole("textbox", { name: /email/i })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: /email/i })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
  });

  it("with SSO optional, the password step leads back to the single sign-on choice", async () => {
    await renderAtChoiceStep();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /use password instead/i }));
    await user.click(screen.getByRole("button", { name: /use single sign-on instead/i }));

    expect(screen.getByRole("button", { name: /continue with single sign-on/i })).toHaveFocus();
  });

  it("lets the user change the email from the password step", async () => {
    await renderAtChoiceStep();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /use password instead/i }));
    await user.click(screen.getByRole("button", { name: /different email/i }));

    expect(screen.getByRole("textbox", { name: /email/i })).toBeEnabled();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  });

  it("locks the ways off the password step while the login is in flight", async () => {
    await renderAtChoiceStep(new Promise<Response>(() => {}));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /use password instead/i }));

    await fillAndSubmitPassword();

    expect(screen.getByRole("button", { name: /different email/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /use single sign-on instead/i })).toBeDisabled();
  });

  it("says why a password field appears when the chosen single sign-on is gone", async () => {
    const { navigate, sso } = await renderAtChoiceStep(jsonResponse(200, { method: "password" }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 1000);

    await userEvent.setup().click(sso);

    expect(await screen.findByRole("alert")).toHaveTextContent(/sign-in service is unavailable/i);
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
    clock.mockRestore();
  });

  it("with SSO optional, a choice left open too long starts a fresh attempt before redirecting", async () => {
    const freshUrl = "https://idp.example.com/authorize?x=4";
    const { navigate, sso } = await renderAtChoiceStep(jsonResponse(200, { ...optionalSso, startUrl: freshUrl }));
    const later = Date.now() + 6 * 60 * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);

    await userEvent.setup().click(sso);

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(freshUrl));
    expect(navigate).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });

  it("leaves the 'Redirecting…' state when Back restores the page from the bfcache", async () => {
    const { sso } = await renderAtChoiceStep();
    await userEvent.setup().click(sso);

    fireEvent(window, Object.assign(new Event("pageshow"), { persisted: true }));

    expect(await screen.findByRole("button", { name: "Continue" })).toBeInTheDocument();
  });

  it("stays on the current step for a pageshow that is not a bfcache restore", async () => {
    const { sso } = await renderAtChoiceStep();
    await userEvent.setup().click(sso);

    fireEvent(window, Object.assign(new Event("pageshow"), { persisted: false }));

    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  });

  it("with SSO optional, a 401 while the IdP has gone down says so instead of blaming the password", async () => {
    const { navigate } = await renderAtChoiceStep(jsonResponse(401, { error: "unauthenticated" }), jsonResponse(503, { error: "idp_unavailable" }));

    await userEvent.setup().click(screen.getByRole("button", { name: /use password instead/i }));
    await fillAndSubmitPassword();

    expect(await screen.findByRole("alert")).toHaveAttribute("data-error-kind", "idp_unavailable");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("with SSO optional, 'Use password instead' logs in with a password", async () => {
    const { navigate } = await renderAtChoiceStep(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));

    await userEvent.setup().click(screen.getByRole("button", { name: /use password instead/i }));
    await waitFor(() => expect(screen.getByLabelText("Password")).toHaveFocus());
    await fillAndSubmitPassword();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(DASHBOARD_ROUTE));
  });

  it("with SSO optional, a wrong password shows the error instead of bouncing to the IdP", async () => {
    const { navigate } = await renderAtChoiceStep(jsonResponse(401, { error: "unauthenticated" }), jsonResponse(200, optionalSso));

    await userEvent.setup().click(screen.getByRole("button", { name: /use password instead/i }));
    await fillAndSubmitPassword("wrong-password");

    expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect email or password.");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("ACCEPTANCE SCENARIO 4: a client-side network failure on /login-method renders the distinct 'couldn't reach the server' copy, not idp_unavailable, with a manual retry action", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      // api/client.ts retries a failed GET exactly once before throwing
      // ApiNetworkError — both attempts must fail to reach that path.
      .mockRejectedValueOnce(new TypeError("network failure"))
      .mockRejectedValueOnce(new TypeError("network failure"));
    const navigate = vi.fn();

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await continueWithEmail();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-kind", "client_network_error");
    expect(alert).toHaveTextContent("Couldn't reach the server — check your connection and try again.");
    expect(alert).not.toHaveTextContent(/organization's sign-in service/i);
    // A manual retry action — no auto-retry loop (spec-sso.md UX).
    expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("retrying after a client network failure re-issues the SAME /login-method call", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockRejectedValueOnce(new TypeError("network failure"))
      .mockRejectedValueOnce(new TypeError("network failure"))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await continueWithEmail();
    await screen.findByRole("alert");

    await userEvent.setup().click(screen.getByRole("button", { name: /try again/i }));

    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("'Try again' sends the email the field holds now, not the one that failed", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockRejectedValueOnce(new TypeError("network failure"))
      .mockRejectedValueOnce(new TypeError("network failure"))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await continueWithEmail();
    await screen.findByRole("alert");

    const user = userEvent.setup();
    const email = screen.getByRole("textbox", { name: /email/i });
    await user.clear(email);
    await user.type(email, "fixed@acme.com");
    await user.click(screen.getByRole("button", { name: /try again/i }));

    await screen.findByLabelText("Password");
    expect(String(fetchImpl.mock.calls[3]?.[0])).toContain("fixed%40acme.com");
  });

  it("renders the idp_unavailable copy, not the generic 503 one, when /login-method answers 503 idp_unavailable", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValue(jsonResponse(503, { error: "idp_unavailable" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await continueWithEmail();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-kind", "idp_unavailable");
    expect(alert).toHaveTextContent(/organization's sign-in service is unavailable/);
  });

  it.each([
    [429, "Too many attempts. Wait a moment and try again."],
    [503, "The server is temporarily unavailable. Try again shortly."],
  ])("renders a distinct error state for a %i /login-method response", async (status, expectedMessage) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(status, { error: "does-not-matter" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await continueWithEmail();

    expect(await screen.findByRole("alert")).toHaveTextContent(expectedMessage);
  });
});

describe("LoginScreen — password step", () => {
  async function renderAtPasswordStep(fetchImpl: typeof fetch, navigate = vi.fn()) {
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await continueWithEmail();
    await screen.findByLabelText("Password");
    return navigate;
  }

  it("submits POST /login with the x-csrf-token header once the password step is reached", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockResolvedValueOnce(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));
    const navigate = await renderAtPasswordStep(fetchImpl);

    await fillAndSubmitPassword();

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    const [loginUrl, loginInit] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(loginUrl).toBe("/api/accounts/login");
    const headers = loginInit.headers as Record<string, string>;
    expect(headers["x-csrf-token"]).toBe("csrf-123");
    expect(JSON.parse(loginInit.body as string)).toEqual({ email: "admin@example.com", password: "hunter2" });
  });

  it("navigates to the dashboard on a successful login", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockResolvedValueOnce(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));
    const navigate = await renderAtPasswordStep(fetchImpl);

    await fillAndSubmitPassword();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(DASHBOARD_ROUTE));
  });

  it("a plain wrong password (401, and /login-method still resolves to 'password' on re-check) renders the generic incorrect-credentials copy", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockResolvedValueOnce(jsonResponse(401, { error: "unauthenticated" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }));
    const navigate = await renderAtPasswordStep(fetchImpl);

    await fillAndSubmitPassword("wrong-password");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Incorrect email or password.");
    expect(navigate).not.toHaveBeenCalledWith(DASHBOARD_ROUTE);
  });

  it("R12 defense-in-depth: a 401 on the password path whose email now re-resolves to SSO gets the SAME redirecting UX as a fresh SSO attempt, not an error", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockResolvedValueOnce(jsonResponse(401, { error: "unauthenticated" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "sso", startUrl: "https://idp.example.com/authorize?x=2", passwordAllowed: false }));
    const navigate = await renderAtPasswordStep(fetchImpl);

    await fillAndSubmitPassword();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://idp.example.com/authorize?x=2"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("LoginScreen — ssoError query param (GET /sso/callback's own redirect)", () => {
  it("renders the idp_unavailable copy on mount when ?ssoError=idp_unavailable is present", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} locationSearch="?ssoError=idp_unavailable" />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-kind", "idp_unavailable");
    expect(alert).toHaveTextContent(/organization's sign-in service is unavailable/i);
  });

  it("renders the 'not set up for your email' copy for ?ssoError=domain_not_allowed", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} locationSearch="?ssoError=domain_not_allowed" />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-kind", "sso_not_set_up");
    expect(alert).toHaveTextContent(/isn't set up for your email address/i);
  });

  it("renders distinct copy naming the unverified email for ?ssoError=email_not_verified", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} locationSearch="?ssoError=email_not_verified" />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-kind", "sso_email_not_verified");
    expect(alert).toHaveTextContent(/did not confirm your email address as verified/i);
  });
});

describe("LoginScreen — keyboard-only completion", () => {
  it("keyboard-only tab order reaches and submits both the email step and the revealed password step", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockResolvedValueOnce(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));
    const navigate = vi.fn();
    const user = userEvent.setup();

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    // Email step: Tab from nothing focused reaches the email field, type,
    // Tab again reaches "Continue", Enter submits it — no mouse click.
    await user.tab();
    expect(screen.getByLabelText("Email")).toHaveFocus();
    await user.keyboard("admin@example.com");
    await user.tab();
    expect(screen.getByRole("button", { name: /continue/i })).toHaveFocus();
    await user.keyboard("{Enter}");

    // Password step: focus moves PROGRAMMATICALLY to the revealed password
    // field (spec-sso.md UX "Accessibility") — no Tab needed to reach it.
    const passwordInput = await screen.findByLabelText("Password");
    await waitFor(() => expect(passwordInput).toHaveFocus());
    await user.keyboard("hunter2");
    await user.tab();
    expect(screen.getByRole("button", { name: /log in/i })).toHaveFocus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(DASHBOARD_ROUTE));
  });
});

describe("LoginScreen — responsive (Acceptance scenario 7)", () => {
  it.each([true, false])("renders the same single-column email step regardless of a %s narrow-viewport matchMedia result", async (matches) => {
    stubMatchMedia(matches);
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }));

    const { container } = render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("Email")).toBeInTheDocument();
    const continueButton = screen.getByRole("button", { name: /continue/i });
    expect(continueButton).toBeInTheDocument();
    expect(continueButton).not.toBeDisabled();
    // The single-column claim's actual mechanism: the root is a `Stack`
    // (`@knowhow/ui`'s vertical-flex primitive, unconditionally
    // `flex flex-col`, no breakpoint-gated alternate layout) — real evidence
    // there's no multi-column mode either matchMedia result could regress
    // into, not just that the form renders without crashing either way.
    expect(container.querySelector(".flex-col")).not.toBeNull();
  });
});

// Preserves the pre-SSO regression: fireEvent-level submit-before-loaded
// guard still holds now that "Continue" is the email step's own submit.
describe("LoginScreen — submit guard", () => {
  it("ignores a submit event fired while csrfToken is still undefined", async () => {
    const fetchImpl = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    const form = screen.getByRole("button", { name: /continue/i }).closest("form")!;
    fireEvent.submit(form);

    expect(fetchImpl).toHaveBeenCalledTimes(1); // only the csrf GET, no /login-method call
  });
});

describe("submitButtonLabel", () => {
  it("reads 'Continue' on the idle email step", () => {
    expect(submitButtonLabel(false, false)).toBe("Continue");
  });

  it("reads 'Continuing…' while the email step is submitting", () => {
    expect(submitButtonLabel(true, false)).toBe("Continuing…");
  });

  it("reads 'Log in' on the idle password step", () => {
    expect(submitButtonLabel(false, true)).toBe("Log in");
  });

  it("reads 'Logging in…' while the password step is submitting", () => {
    expect(submitButtonLabel(true, true)).toBe("Logging in…");
  });
});
