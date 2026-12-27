// Single-step password sign-in form: email and password together, CSRF token
// fetched on mount and echoed back on `POST /login`.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DASHBOARD_ROUTE, SignInScreen } from "./LoginScreen";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** jsdom implements no `window.matchMedia` at all — mirrors
 * `AppShell.test.tsx`'s own `stubMatchMedia` helper. LoginScreen introduces
 * no breakpoint-dependent branch (its single-column layout is
 * breakpoint-independent) — this proves that claim rather than assuming it. */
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

async function fillAndSubmit(email = "admin@example.com", password = "hunter2"): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: /log in|continue with sso/i }));
}

describe("SignInScreen", () => {
  it("fetches a csrf token on mount and shows email and password fields together", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("Email")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
  });

  it("does not allow submitting before the csrf token has been fetched", () => {
    const fetchImpl = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    expect(screen.getByRole("button", { name: /log in/i })).toBeDisabled();
  });

  it("ignores a submit event fired while csrfToken is still undefined", () => {
    const fetchImpl = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    fireEvent.submit(screen.getByRole("button", { name: /log in/i }).closest("form")!);

    expect(fetchImpl).toHaveBeenCalledTimes(1); // only the csrf GET
  });

  it("submits POST /login with the x-csrf-token header and navigates to the dashboard on success", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockResolvedValueOnce(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));
    const navigate = vi.fn();
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await fillAndSubmit();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(DASHBOARD_ROUTE));
    const [loginUrl, loginInit] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(loginUrl).toBe("/api/accounts/login");
    expect((loginInit.headers as Record<string, string>)["x-csrf-token"]).toBe("csrf-123");
    expect(JSON.parse(loginInit.body as string)).toEqual({ email: "admin@example.com", password: "hunter2" });
  });

  it.each([
    [401, "Incorrect email or password."],
    [429, "Too many attempts, try again shortly."],
    [503, "The server is temporarily unavailable. Try again shortly."],
  ])("renders a distinct error state for a %i /login response", async (status, expectedMessage) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockResolvedValueOnce(jsonResponse(status, { error: "does-not-matter" }));
    const navigate = vi.fn();
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await fillAndSubmit();

    expect(await screen.findByRole("alert")).toHaveTextContent(expectedMessage);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("renders the distinct 'couldn't reach the server' copy with a manual retry on a client-side network failure", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockRejectedValueOnce(new TypeError("network failure"));
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await fillAndSubmit();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-error-kind", "client_network_error");
    expect(alert).toHaveTextContent("Couldn't reach the server — check your connection and try again.");
    expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument();
  });

  it("shows an error when the csrf token cannot be fetched", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(500, { error: "internal_error" }));

    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/could not prepare the login form/i);
    consoleError.mockRestore();
  });

  it("keyboard-only tab order reaches and submits the form", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }))
      .mockResolvedValueOnce(jsonResponse(200, { method: "password" }))
      .mockResolvedValueOnce(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));
    const navigate = vi.fn();
    const user = userEvent.setup();
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    await user.tab();
    expect(screen.getByLabelText("Email")).toHaveFocus();
    await user.keyboard("admin@example.com");
    await user.tab();
    expect(screen.getByLabelText("Password")).toHaveFocus();
    await user.keyboard("hunter2");
    await user.tab();
    expect(screen.getByRole("button", { name: /log in/i })).toHaveFocus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(DASHBOARD_ROUTE));
  });

  it.each([true, false])("renders the same single-column form regardless of a %s narrow-viewport matchMedia result", async (matches) => {
    stubMatchMedia(matches);
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, { csrfToken: "csrf-123" }));

    const { container } = render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} />);

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("Email")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /log in/i })).not.toBeDisabled();
    // `Stack` is unconditionally `flex flex-col`: no breakpoint-gated alternate layout.
    expect(container.querySelector(".flex-col")).not.toBeNull();
  });
});

describe("SignInScreen SSO discovery", () => {
  const csrf = () => jsonResponse(200, { csrfToken: "csrf-123" });
  const loginOk = () => jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" });

  async function submitWith(responses: Array<Response | Error>, redirectToProvider = vi.fn(), navigate = vi.fn()) {
    const fetchImpl = vi.fn();
    for (const r of responses) {
      if (r instanceof Error) fetchImpl.mockRejectedValueOnce(r);
      else fetchImpl.mockResolvedValueOnce(r);
    }
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} redirectToProvider={redirectToProvider} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await fillAndSubmit();
    return { fetchImpl, redirectToProvider, navigate };
  }

  it("redirects to the provider when the server says sso, without posting the password", async () => {
    const { fetchImpl, redirectToProvider } = await submitWith([csrf(), jsonResponse(200, { method: "sso", startUrl: "https://idp.example/authorize?x=1", passwordAllowed: false })]);

    await waitFor(() => expect(redirectToProvider).toHaveBeenCalledWith("https://idp.example/authorize?x=1"));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[1]![0])).toContain("/login-method?email=admin%40example.com");
  });

  describe("after a verified password is refused", () => {
    const refused = (status: number, error: string) => jsonResponse(status, { error });
    const discovery = (method: "sso" | "password") => jsonResponse(200, method === "sso" ? { method, startUrl: "https://idp.example/authorize", passwordAllowed: false } : { method });

    it("redirects to the provider when discovery now says sso (403 sso_required)", async () => {
      // First discovery answers password (typed password on a domain that allowed one), then login refuses, then discovery says sso.
      const { redirectToProvider, navigate } = await submitWith([csrf(), jsonResponse(200, { method: "sso", startUrl: "https://idp.example/authorize", passwordAllowed: true }), refused(403, "sso_required"), discovery("sso")]);

      await waitFor(() => expect(redirectToProvider).toHaveBeenCalledWith("https://idp.example/authorize"));
      expect(navigate).not.toHaveBeenCalled();
    });

    it("tells the user to contact their administrator when discovery still says password", async () => {
      const { redirectToProvider } = await submitWith([csrf(), discovery("password"), refused(403, "sso_required"), discovery("password")]);

      expect(await screen.findByRole("alert")).toHaveTextContent("Your organisation requires single sign-on. Contact your administrator.");
      expect(redirectToProvider).not.toHaveBeenCalled();
    });

    it("says single sign-on is temporarily unavailable on 503 sso_unavailable", async () => {
      const { navigate } = await submitWith([csrf(), discovery("password"), refused(503, "sso_unavailable")]);

      expect(await screen.findByRole("alert")).toHaveTextContent("Single sign-on is temporarily unavailable; try again shortly.");
      expect(navigate).not.toHaveBeenCalled();
    });

    it("keeps the generic server-unavailable copy for a plain 503", async () => {
      await submitWith([csrf(), discovery("password"), refused(503, "unavailable")]);

      expect(await screen.findByRole("alert")).toHaveTextContent("The server is temporarily unavailable. Try again shortly.");
    });
  });

  it("shows the rate-limit message and does not post the password when discovery is rate limited", async () => {
    const { fetchImpl, redirectToProvider, navigate } = await submitWith([csrf(), jsonResponse(429, { error: "rate_limited" })]);

    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts, try again shortly.");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(redirectToProvider).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("posts the password after 'Use a password instead' when sso is not enforced", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(csrf()).mockResolvedValueOnce(jsonResponse(200, { method: "sso", startUrl: "https://idp.example/authorize", passwordAllowed: true })).mockResolvedValueOnce(loginOk());
    const redirectToProvider = vi.fn();
    const navigate = vi.fn();
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={navigate} redirectToProvider={redirectToProvider} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Email"), "admin@example.com");
    await user.tab();
    await user.click(await screen.findByRole("button", { name: /use a password instead/i }));
    await user.type(screen.getByLabelText("Password"), "hunter2");
    await user.click(screen.getByRole("button", { name: /log in/i }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(DASHBOARD_ROUTE));
    expect(redirectToProvider).not.toHaveBeenCalled();
    expect(String(fetchImpl.mock.calls[2]![0])).toContain("/login");
  });

  it("still redirects when sso is not enforced but no password was typed", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(csrf()).mockResolvedValueOnce(jsonResponse(200, { method: "sso", startUrl: "https://idp.example/authorize", passwordAllowed: true }));
    const redirectToProvider = vi.fn();
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} redirectToProvider={redirectToProvider} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Email"), "admin@example.com");
    await user.click(screen.getByRole("button", { name: /log in/i }));

    await waitFor(() => expect(redirectToProvider).toHaveBeenCalledWith("https://idp.example/authorize"));
  });

  it.each([
    ["a 404", () => jsonResponse(404, { error: "not_found" })],
    // The client retries a failed GET once, so the failure takes two answers.
    ["a network error", () => [new TypeError("down"), new TypeError("down")]],
    ["a garbage body", () => jsonResponse(200, "nonsense")],
    ["an sso answer with a javascript: url", () => jsonResponse(200, { method: "sso", startUrl: "javascript:alert(1)", passwordAllowed: true })],
    ["an sso answer with no url", () => jsonResponse(200, { method: "sso", passwordAllowed: true })],
  ])("falls through to the password login on %s", async (_name, make) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answer = make();
    const { redirectToProvider, navigate } = await submitWith([csrf(), ...(Array.isArray(answer) ? answer : [answer]), loginOk()]);

    await waitFor(() => expect(navigate).toHaveBeenCalledWith(DASHBOARD_ROUTE));
    expect(redirectToProvider).not.toHaveBeenCalled();
  });

  it.each([
    ["idp_unavailable", /unavailable/i],
    ["domain_not_allowed", /not allowed/i],
    ["email_not_verified", /not been verified/i],
    ["sign_in_failed", /did not complete/i],
    ["something_else", /did not complete/i],
  ])("shows copy for ?ssoError=%s", async (code, pattern) => {
    window.history.replaceState(null, "", `/admin/login?ssoError=${code}`);
    try {
      render(<SignInScreen apiDeps={{ fetchImpl: vi.fn().mockResolvedValue(csrf()) }} navigate={vi.fn()} />);
      expect(await screen.findByRole("alert")).toHaveTextContent(pattern);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
});

describe("SignInScreen SSO-first form", () => {
  const csrf = () => jsonResponse(200, { csrfToken: "csrf-123" });
  const sso = (passwordAllowed: boolean) => jsonResponse(200, { method: "sso", startUrl: "https://idp.example/authorize", passwordAllowed });

  async function typeEmailAndLeave(responses: Response[], email = "admin@example.com") {
    const fetchImpl = vi.fn();
    for (const r of responses) fetchImpl.mockResolvedValueOnce(r);
    const redirectToProvider = vi.fn();
    render(<SignInScreen apiDeps={{ fetchImpl }} navigate={vi.fn()} redirectToProvider={redirectToProvider} />);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Email"), email);
    await user.tab();
    return { fetchImpl, redirectToProvider, user };
  }

  it("swaps the password box for a Continue with SSO button once the email is known to use SSO", async () => {
    const { user, redirectToProvider, fetchImpl } = await typeEmailAndLeave([csrf(), sso(false)]);

    await user.click(await screen.findByRole("button", { name: /continue with sso/i }));

    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /use a password instead/i })).not.toBeInTheDocument();
    await waitFor(() => expect(redirectToProvider).toHaveBeenCalledWith("https://idp.example/authorize"));
    // The answer fetched on leaving the field is reused: no second login attempt is minted.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("offers a way back to the password when the domain still allows one", async () => {
    const { user } = await typeEmailAndLeave([csrf(), sso(true)]);

    await user.click(await screen.findByRole("button", { name: /use a password instead/i }));

    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /log in/i })).toBeInTheDocument();
  });

  it("keeps the password box for an email that signs in with a password", async () => {
    await typeEmailAndLeave([csrf(), jsonResponse(200, { method: "password" })]);

    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /log in/i })).toBeInTheDocument();
  });

  it("goes back to the plain form when the email is edited", async () => {
    const { user } = await typeEmailAndLeave([csrf(), sso(false)]);
    await screen.findByRole("button", { name: /continue with sso/i });

    await user.type(screen.getByLabelText("Email"), "x");

    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /log in/i })).toBeInTheDocument();
  });

  it("does not look anything up for text that is not an email address", async () => {
    const { fetchImpl } = await typeEmailAndLeave([csrf()], "admin");

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports a rate limit on submit even though the lookup on leaving the field failed quietly", async () => {
    const { user } = await typeEmailAndLeave([csrf(), jsonResponse(429, { error: "rate_limited" })]);

    await user.click(screen.getByRole("button", { name: /log in/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts, try again shortly.");
  });
});
