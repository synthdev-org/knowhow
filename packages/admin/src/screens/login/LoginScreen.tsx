// The login screen (docs/plans/plan-management-plane.md WP8) — the first
// real screen, proving the whole chain the scaffold (WP7) only wired a
// placeholder for: on mount it fetches `GET /csrf` (§3.5's double-submit
// mint), then submits `POST /login` carrying that value back as the
// `x-csrf-token` header; on success it hands off to the members route;
// on failure it renders a DISTINCT state per §3.6's 401/429/503 rows
// rather than one generic banner, so an operator (or this screen's own
// tests) can tell "wrong password" apart from "come back in a minute"
// apart from "the backend is down". One form: email and password.
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";

import { Alert, Button, Field, FieldLabel, Heading, Input, Skeleton, Stack } from "@knowhow/ui";

import type { CsrfResponse, InstallStatusResponse, LoginMethodResponse, LoginRequest, LoginResponse } from "@knowhow/accounts/http-contract";
import { SSO_ERROR_QUERY_PARAM } from "@knowhow/accounts/http-contract";

import { ApiHttpError, ApiNetworkError, apiGet, apiPost, type ApiClientDeps } from "../../api/client";
import { ClaimScreen } from "./ClaimScreen";

/** docs/specs/spec-connector-health.md Decision 4 /
 * plan-deliver-connector-health.md WP1: the post-login landing page is now
 * the dashboard shell's Home route, not the Members screen directly — the
 * persistent nav (`AppShell`) puts Members one click away regardless. */
export const DASHBOARD_ROUTE = "/admin";

type LoginErrorKind =
  | "unauthenticated"
  | "rate_limited"
  | "unavailable"
  | "client_network_error"
  | "generic";

interface LoginErrorState {
  kind: LoginErrorKind;
  message: string;
  /** Only `client_network_error` offers a manual retry action (no
   * auto-retry loop, matching this SPA's zero-polling precedent) — every
   * other kind is a terminal answer for that attempt. It resubmits the form,
   * so it sends what the fields hold now. */
  retry?: true;
}

/** §3.6's three rows this screen is required to render distinctly, plus a
 * catch-all `"generic"` for anything else (CSRF mismatch, validation). */
const KNOWN_ERROR_MESSAGES: Record<Exclude<LoginErrorKind, "generic" | "client_network_error">, string> = {
  unauthenticated: "Incorrect email or password.",
  rate_limited: "Too many attempts, try again shortly.",
  unavailable: "The server is temporarily unavailable. Try again shortly.",
};

const SSO_REQUIRED_MESSAGE = "Your organisation requires single sign-on. Contact your administrator.";
const SSO_UNAVAILABLE_MESSAGE = "Single sign-on is temporarily unavailable; try again shortly.";

const CLIENT_NETWORK_ERROR_MESSAGE = "Couldn't reach the server — check your connection and try again.";

function httpErrorState(cause: ApiHttpError): LoginErrorState {
  if (cause.status === 401) return { kind: "unauthenticated", message: KNOWN_ERROR_MESSAGES.unauthenticated };
  if (cause.status === 429) return { kind: "rate_limited", message: KNOWN_ERROR_MESSAGES.rate_limited };
  if (cause.status === 503) {
    const message = cause.body?.error === "sso_unavailable" ? SSO_UNAVAILABLE_MESSAGE : KNOWN_ERROR_MESSAGES.unavailable;
    return { kind: "unavailable", message };
  }
  return { kind: "generic", message: cause.body?.error ?? `Login failed (${cause.status}). Try again.` };
}

function errorStateFrom(cause: unknown): LoginErrorState {
  if (cause instanceof ApiHttpError) return httpErrorState(cause);
  if (cause instanceof ApiNetworkError) {
    // The client's own request failing before any server answer.
    return { kind: "client_network_error", message: CLIENT_NETWORK_ERROR_MESSAGE, retry: true };
  }
  return { kind: "generic", message: "Something went wrong. Try again." };
}

/** `?ssoError=` values the server's SSO callback can send back (a fixed enum; anything else reads as generic). */
const SSO_ERROR_MESSAGES: Record<string, string> = {
  idp_unavailable: "Your organisation's sign-in service is unavailable. Try again shortly.",
  domain_not_allowed: "That email address is not allowed to sign in to this organisation.",
  email_not_verified: "Your email address has not been verified with your sign-in provider.",
  sign_in_failed: "Sign-in did not complete. Try again.",
};

function ssoErrorFromLocation(): LoginErrorState | null {
  const code = new URLSearchParams(window.location.search).get(SSO_ERROR_QUERY_PARAM);
  if (code === null) {
    return null;
  }
  // hasOwn: `?ssoError=constructor` must not resolve to an inherited Object member.
  const known = Object.entries(SSO_ERROR_MESSAGES).find(([key]) => key === code);
  return { kind: "generic", message: known?.[1] ?? "Sign-in did not complete. Try again." };
}

/** The address to send the browser to, or null when it is not a plain http(s) URL. */
function safeRedirectTarget(startUrl: unknown): string | null {
  if (typeof startUrl !== "string") {
    return null;
  }
  try {
    const url = new URL(startUrl, window.location.origin);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Asks the server how this email signs in. Any failure or odd answer means "password": discovery never blocks a login,
 *  except a 429, which is surfaced: falling through would send an SSO user's password to POST /login. */
async function fetchLoginMethod(email: string, apiDeps: ApiClientDeps): Promise<LoginMethodResponse | null> {
  try {
    return await apiGet<LoginMethodResponse>(`/login-method?email=${encodeURIComponent(email)}`, apiDeps);
  } catch (cause) {
    if (cause instanceof ApiHttpError && cause.status === 429) {
      throw cause;
    }
    return null;
  }
}

/** Where to send the browser, or null to use the password. A typed password on a domain that still allows one goes to
 *  POST /login, so an admin can sign in while the IdP is down. */
function redirectFrom(answer: LoginMethodResponse | null, hasPassword: boolean): string | null {
  return answer?.method === "sso" && !(answer.passwordAllowed === true && hasPassword) ? safeRedirectTarget(answer.startUrl) : null;
}

// Each SSO answer carries a fresh 10-minute login attempt, so the answer fetched when the email field is left is reused
// for the submit instead of minting a second one, but only briefly.
const LOOKUP_TTL_MS = 60_000;

export interface LoginScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/`401`
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
  /** Defaults to a real browser navigation; tests inject a spy. */
  navigate?: (path: string) => void;
  /** Leaves for the identity provider; defaults to `window.location.assign`. Tests inject a spy. */
  // eslint-disable-next-line no-unused-vars -- parameter name in a function type
  redirectToProvider?: (url: string) => void;
}

function assignLocation(url: string): void {
  window.location.assign(url);
}

function defaultNavigate(path: string): void {
  window.location.href = path;
}

export function SignInScreen({ apiDeps = {}, navigate = defaultNavigate, redirectToProvider = assignLocation }: LoginScreenProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [csrfToken, setCsrfToken] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<LoginErrorState | null>(ssoErrorFromLocation);

  const errorRegionRef = useRef<HTMLDivElement>(null);
  // Set once the email field is left and the server says this address signs in with SSO.
  const [sso, setSso] = useState<{ email: string; passwordAllowed: boolean } | null>(null);
  const [wantPassword, setWantPassword] = useState(false);
  const lookup = useRef<{ email: string; at: number; answer: Promise<LoginMethodResponse | null> } | null>(null);
  const ssoOnly = sso?.email === email && !wantPassword;

  function lookUp(forEmail: string): Promise<LoginMethodResponse | null> {
    const cached = lookup.current;
    if (cached?.email === forEmail && Date.now() - cached.at < LOOKUP_TTL_MS) {
      return cached.answer;
    }
    const answer = fetchLoginMethod(forEmail, apiDeps);
    lookup.current = { email: forEmail, at: Date.now(), answer };
    return answer;
  }

  function onEmailBlur(): void {
    if (!email.includes("@")) {
      return;
    }
    // Failures are ignored here: the submit awaits the same answer and reports them.
    lookUp(email).then(
      (answer) => {
        setSso(answer?.method === "sso" && redirectFrom(answer, false) !== null ? { email, passwordAllowed: answer.passwordAllowed === true } : null);
      },
      () => {
        setSso(null);
      },
    );
  }

  // Fetch the CSRF token once, on mount — §3.5: the login POST needs it
  // echoed back as a header, and the mint-and-cookie side effect only
  // happens on this GET.
  useEffect(() => {
    let cancelled = false;
    apiGet<CsrfResponse>("/csrf", apiDeps)
      .then((response) => {
        if (!cancelled) {
          setCsrfToken(response.csrfToken);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          // eslint-disable-next-line no-console
          console.error("admin: failed to fetch csrf token", cause);
          setError({ kind: "generic", message: "Could not prepare the login form. Reload and try again." });
        }
      });
    return () => {
      cancelled = true;
    };
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage; re-running this effect on every render
    // (its default `{}` is a fresh object each render) would re-mint the
    // CSRF token pointlessly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Accessibility: focus moves to the alert on an error — never left for a
  // keyboard/screen-reader user to hunt for.
  useEffect(() => {
    if (error !== null) {
      errorRegionRef.current?.focus();
    }
  }, [error]);

  async function submitPassword(): Promise<void> {
    if (submitting || csrfToken === undefined) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      // Email first: an SSO domain goes to its provider; everything else falls through to the password.
      const providerUrl = redirectFrom(await lookUp(email), !ssoOnly && password !== "");
      if (providerUrl !== null) {
        redirectToProvider(providerUrl);
        return;
      }
      await apiPost<LoginResponse, LoginRequest>("/login", { email, password }, apiDeps, {
        "x-csrf-token": csrfToken,
      });
      navigate(DASHBOARD_ROUTE);
    } catch (cause) {
      // A verified password for an SSO-enforced tenant: send them to the IdP via discovery, else say why.
      if (cause instanceof ApiHttpError && cause.status === 403 && cause.body?.error === "sso_required") {
        try {
          const providerUrl = redirectFrom(await fetchLoginMethod(email, apiDeps), false);
          if (providerUrl !== null) {
            redirectToProvider(providerUrl);
            return;
          }
          setError({ kind: "generic", message: SSO_REQUIRED_MESSAGE });
        } catch (discoveryCause) {
          setError(errorStateFrom(discoveryCause));
        }
      } else {
        setError(errorStateFrom(cause));
      }
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void submitPassword();
  }

  return (
    <Stack gap="lg" className="max-w-sm mx-auto pt-3xl" data-touch-targets>
      <Heading size="xl" as="h1">
        Log in
      </Heading>
      <form onSubmit={(e) => { void handleSubmit(e); }} noValidate>
        <Stack gap="md">
          <Field>
            <FieldLabel id="login-email-label">Email</FieldLabel>
            <Input
              id="login-email"
              aria-labelledby="login-email-label"
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                setSso(null);
                setWantPassword(false);
              }}
              onBlur={onEmailBlur}
            />
          </Field>
          {ssoOnly ? null : (
            <Field>
              <FieldLabel id="login-password-label">Password</FieldLabel>
              <Input
                id="login-password"
                aria-labelledby="login-password-label"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                }}
              />
            </Field>
          )}
          {error ? <LoginErrorBanner error={error} regionRef={errorRegionRef} /> : null}
          <Button type="submit" intent="primary" disabled={submitting || csrfToken === undefined}>
            {submitting ? "Logging in…" : ssoOnly ? "Continue with SSO" : "Log in"}
          </Button>
          {ssoOnly && sso.passwordAllowed ? (
            <Button
              type="button"
              intent="ghost"
              onClick={() => {
                setWantPassword(true);
              }}
            >
              Use a password instead
            </Button>
          ) : null}
        </Stack>
      </form>
    </Stack>
  );
}

interface LoginErrorBannerProps {
  error: LoginErrorState;
  regionRef: RefObject<HTMLDivElement | null>;
}

function LoginErrorBanner({ error, regionRef }: LoginErrorBannerProps) {
  return (
    <div ref={regionRef} tabIndex={-1}>
      <Alert tone="danger" role="alert" data-error-kind={error.kind}>
        <Stack gap="xs">
          <span>{error.message}</span>
          {error.retry ? (
            <Button type="submit" intent="secondary">
              Try again
            </Button>
          ) : null}
        </Stack>
      </Alert>
    </div>
  );
}

type InstallState = { kind: "loading" } | { kind: "failed" } | { kind: "status"; claimed: boolean; signupEnabled: boolean };

/** plan-first-run.md Phase 2: reads `GET /install` first. Unclaimed with
 * signup on shows the claim form; a failed read never shows it. */
export function LoginScreen(props: LoginScreenProps) {
  const navigate = props.navigate ?? defaultNavigate;
  const [install, setInstall] = useState<InstallState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [lostClaim, setLostClaim] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setInstall({ kind: "loading" });
    apiGet<InstallStatusResponse>("/install", props.apiDeps)
      .then((status) => {
        if (!cancelled) {
          setInstall({ kind: "status", claimed: status.claimed, signupEnabled: status.signupEnabled });
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          // eslint-disable-next-line no-console
          console.error("admin: failed to read install status", cause);
          setInstall({ kind: "failed" });
        }
      });
    return () => {
      cancelled = true;
    };
    // apiDeps is a test-only seam, stable in real use.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  if (install.kind === "loading") {
    return (
      <Stack gap="lg" className="max-w-sm mx-auto pt-3xl" role="status" aria-label="Loading">
        <Heading size="xl" as="h1">
          Log in
        </Heading>
        <Skeleton />
      </Stack>
    );
  }
  if (install.kind === "status" && !install.claimed) {
    if (!install.signupEnabled) {
      return (
        <Stack gap="md" className="max-w-sm mx-auto pt-3xl">
          <Heading size="xl" as="h1">
            Sign-up is turned off
          </Heading>
          <Alert tone="danger" role="alert">
            This install has no admin yet, and sign-up is turned off on this server. Ask the operator to enable it.
          </Alert>
        </Stack>
      );
    }
    return <ClaimScreen apiDeps={props.apiDeps} navigate={navigate} onAlreadyClaimed={() => { setLostClaim(true); setInstall({ kind: "status", claimed: true, signupEnabled: true }); }} />;
  }
  return (
    <>
      {lostClaim ? (
        <Alert tone="danger" role="alert" className="max-w-sm mx-auto mt-xl">
          This install already has an admin.
        </Alert>
      ) : null}
      {install.kind === "failed" ? (
        <Stack gap="sm" className="max-w-sm mx-auto mt-xl">
          <Alert tone="danger" role="alert">
            Could not check whether this install is set up.
          </Alert>
          <Button type="button" intent="secondary" onClick={() => {
              setAttempt((n) => n + 1);
            }}>
            Retry
          </Button>
        </Stack>
      ) : null}
      <SignInScreen {...props} />
    </>
  );
}
