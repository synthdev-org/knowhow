// The login screen (docs/plans/plan-management-plane.md WP8) — the first
// real screen, proving the whole chain the scaffold (WP7) only wired a
// placeholder for: on mount it fetches `GET /csrf` (§3.5's double-submit
// mint), then submits `POST /login` carrying that value back as the
// `x-csrf-token` header; on success it hands off to the members route;
// on failure it renders a DISTINCT state per §3.6's 401/429/503 rows
// rather than one generic banner, so an operator (or this screen's own
// tests) can tell "wrong password" apart from "come back in a minute"
// apart from "the backend is down".
//
// docs/specs/spec-sso.md UX "Login page" / plan-sso-delivery.md Phase 5:
// email-first progressive disclosure. On "Continue," `GET /login-method`
// (R7) resolves the email's tenant to either `{method:'password'}` — the
// password field reveals IN PLACE, extending this same single-form
// component rather than a second screen — or `{method:'sso', startUrl}` —
// a brief "Redirecting…" transient state, then a real browser navigation to
// the IdP. While SSO is not required (`passwordAllowed`), the user first picks
// SSO or password, so a broken IdP setup cannot keep a password holder out. Error taxonomy extended with `idp_unavailable` /
// `domain_not_allowed`+`email_not_verified` (surfaced via the
// `?ssoError=...` query param `GET /api/accounts/sso/callback`'s own
// redirect appends — read once, on mount, since that callback is a REAL
// top-level browser navigation the IdP drives, never an XHR/fetch call this
// component makes itself) and a client-side-request-failure case distinct
// from server-observed `idp_unavailable` (Acceptance scenario 4).
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";

import { Alert, Button, Field, FieldLabel, Heading, Input, Skeleton, Stack, Text } from "@knowhow/ui";

import type { CsrfResponse, InstallStatusResponse, LoginMethodResponse, LoginRequest, LoginResponse } from "@knowhow/accounts/http-contract";
import { SSO_ERROR_QUERY_PARAM } from "@knowhow/accounts/http-contract";

import { ApiHttpError, ApiNetworkError, apiGet, apiPost, type ApiClientDeps } from "../../api/client";
import { ClaimScreen } from "./ClaimScreen";

/** docs/specs/spec-connector-health.md Decision 4 /
 * plan-deliver-connector-health.md WP1: the post-login landing page is now
 * the dashboard shell's Home route, not the Members screen directly — the
 * persistent nav (`AppShell`) puts Members one click away regardless. */
export const DASHBOARD_ROUTE = "/admin";

/** Submit button label for the progressive-disclosure form (email-only
 * "Continue" step vs. password-revealed "Log in" step), each with its own
 * in-flight wording. Pure and exported for direct unit testing
 * (rule-testing rule 1). */
export function submitButtonLabel(submitting: boolean, showPassword: boolean): string {
  if (submitting) {
    return showPassword ? "Logging in…" : "Continuing…";
  }
  return showPassword ? "Log in" : "Continue";
}

type LoginErrorKind =
  | "unauthenticated"
  | "rate_limited"
  | "unavailable"
  | "idp_unavailable"
  | "sso_not_set_up"
  | "sso_email_not_verified"
  | "client_network_error"
  | "generic";

interface LoginErrorState {
  kind: LoginErrorKind;
  message: string;
  /** Only `client_network_error` offers a manual retry action (spec-sso.md
   * UX: "no auto-retry loop", matching this SPA's existing zero-polling
   * precedent) — every other kind is a terminal answer for that attempt. It
   * resubmits the form, so it sends what the fields hold now. */
  retry?: true;
}

/** §3.6's three rows this screen is required to render distinctly, plus
 * spec-sso.md's own three named SSO copies and a catch-all `"generic"` for
 * anything else (CSRF mismatch, validation, an unrecognized `ssoError`
 * value). */
const KNOWN_ERROR_MESSAGES: Record<Exclude<LoginErrorKind, "generic" | "client_network_error">, string> = {
  unauthenticated: "Incorrect email or password.",
  rate_limited: "Too many attempts. Wait a moment and try again.",
  unavailable: "The server is temporarily unavailable. Try again shortly.",
  idp_unavailable: "Your organization's sign-in service is unavailable — try again, or contact your workspace admin.",
  sso_not_set_up: "This sign-in service isn't set up for your email address — contact your workspace admin.",
  sso_email_not_verified:
    "Your sign-in provider did not confirm your email address as verified. Ask your workspace admin to check that the provider includes a verified email in its sign-in token.",
};

const CLIENT_NETWORK_ERROR_MESSAGE = "Couldn't reach the server — check your connection and try again.";

function errorStateFrom(cause: unknown): LoginErrorState {
  if (cause instanceof ApiHttpError) {
    if (cause.status === 401) {
      return { kind: "unauthenticated", message: KNOWN_ERROR_MESSAGES.unauthenticated };
    }
    if (cause.status === 429) {
      return { kind: "rate_limited", message: KNOWN_ERROR_MESSAGES.rate_limited };
    }
    if (cause.status === 503 && cause.body?.error === "idp_unavailable") {
      return { kind: "idp_unavailable", message: KNOWN_ERROR_MESSAGES.idp_unavailable };
    }
    if (cause.status === 503) {
      return { kind: "unavailable", message: KNOWN_ERROR_MESSAGES.unavailable };
    }
    return { kind: "generic", message: cause.body?.error ?? `Login failed (${cause.status}). Try again.` };
  }
  if (cause instanceof ApiNetworkError) {
    // spec-sso.md UX "Offline / slow network / client-side request failure"
    // — distinct from `idp_unavailable` (a SERVER-observed IdP failure
    // surfaced at callback time). This is the client's own call to
    // `/login-method` failing before the flow even starts.
    return { kind: "client_network_error", message: CLIENT_NETWORK_ERROR_MESSAGE, retry: true };
  }
  return { kind: "generic", message: "Something went wrong. Try again." };
}

/** Maps the `?ssoError=...` query param `GET /api/accounts/sso/callback`'s
 * own redirect appends (auth-handlers.ts's `ssoErrorQueryValue`) to this
 * screen's error copy — `null` when absent (the ordinary case: no SSO
 * attempt just completed). `sign_in_failed` (the callback's own generic
 * fallback for `invalid_or_expired_attempt`/`unauthenticated`) gets a plain
 * "try again" message distinct from both the domain/idp copies. */
function ssoErrorStateFromQuery(search: string): LoginErrorState | null {
  const value = new URLSearchParams(search).get(SSO_ERROR_QUERY_PARAM);
  if (value === null) {
    return null;
  }
  if (value === "idp_unavailable") {
    return { kind: "idp_unavailable", message: KNOWN_ERROR_MESSAGES.idp_unavailable };
  }
  if (value === "email_not_verified") {
    return { kind: "sso_email_not_verified", message: KNOWN_ERROR_MESSAGES.sso_email_not_verified };
  }
  if (value === "domain_not_allowed") {
    return { kind: "sso_not_set_up", message: KNOWN_ERROR_MESSAGES.sso_not_set_up };
  }
  return { kind: "generic", message: "Sign-in didn't complete. Try again, or contact your workspace admin." };
}

export interface LoginScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/`401`
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
  /** Defaults to a real browser navigation; tests inject a spy. Used for
   * BOTH the post-login dashboard hand-off and an SSO `startUrl` redirect —
   * `defaultNavigate` sets `window.location.href` either way, which works
   * identically for an internal path or an absolute external IdP URL. */
  navigate?: (path: string) => void;
  /** Injectable `location.search` seam for the `ssoError` query-param read
   * on mount — defaults to the real `window.location.search`. */
  locationSearch?: string;
}

function defaultNavigate(path: string): void {
  window.location.href = path;
}

/** spec-sso.md UX: "sso_required on the password path (R12, defense-in-depth
 * against a client that skips step 1): same 'redirecting...' UX as a fresh
 * SSO attempt, not an error at all." `POST /login` itself never distinguishes
 * `sso_required` from a plain wrong password over the wire (spec-sso.md's own
 * Compatibility & rollout note: every failure reason collapses to one generic
 * 401, deliberately, to avoid leaking account existence) — so this re-resolves
 * the SAME `/login-method` lookup a client that didn't skip step 1 would
 * already have gotten `{method:'sso'}` from. Returns the redirect URL when the
 * recheck says SSO is required (not merely offered, or every wrong password
 * would bounce to the IdP), the recheck's own error when it says the IdP is down (so
 * that is not reported as a wrong password), and `null` otherwise, so the
 * caller falls through to its ordinary error state. Split out of `submitPassword` to keep the nested
 * try/catch out of that function's own complexity. */
async function checkIfSsoRequired(email: string, apiDeps: ApiClientDeps): Promise<string | ApiHttpError | null> {
  try {
    const recheck = await apiGet<LoginMethodResponse>(`/login-method?email=${encodeURIComponent(email)}`, apiDeps);
    return recheck.method === "sso" && !recheck.passwordAllowed ? recheck.startUrl : null;
  } catch (cause) {
    return cause instanceof ApiHttpError && cause.body?.error === "idp_unavailable" ? cause : null;
  }
}

type Step = "email" | "choose" | "password" | "redirecting";

// The server expires a login attempt and its cookie after 10 minutes; leave time at the IdP.
const SSO_START_MAX_AGE_MS = 5 * 60 * 1000;

export function SignInScreen({ apiDeps = {}, navigate = defaultNavigate, locationSearch = window.location.search }: LoginScreenProps) {
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [ssoStart, setSsoStart] = useState({ url: "", at: 0 });
  const [csrfToken, setCsrfToken] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<LoginErrorState | null>(() => ssoErrorStateFromQuery(locationSearch));

  const errorRegionRef = useRef<HTMLDivElement>(null);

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

  // Accessibility (spec-sso.md UX "Accessibility"): focus moves
  // programmatically to the revealed password field, or to the alert/
  // redirect region on an error/redirect state — never left for a
  // keyboard/screen-reader user to hunt for. The choice step focuses its SSO
  // button, which is described by the text above it. Coming back to the email
  // step removes the focused control, so focus moves to the email field.
  const previousStep = useRef(step);
  useEffect(() => {
    // `packages/ui`'s `Input` is a plain function component (not
    // `forwardRef`) — its `id` prop still lands on the real DOM node, so a
    // plain `getElementById` lookup is the reliable way to move focus
    // programmatically without depending on ref forwarding this shared
    // component doesn't implement.
    if (step === "password") {
      document.getElementById("login-password")?.focus();
    } else if (step === "choose") {
      document.getElementById("login-sso")?.focus();
    } else if (step === "email" && previousStep.current !== "email") {
      // Only on a return: the first render must not steal focus.
      document.getElementById("login-email")?.focus();
    }
    previousStep.current = step;
  }, [step]);
  useEffect(() => {
    if (error !== null || step === "redirecting") {
      errorRegionRef.current?.focus();
    }
  }, [error, step]);

  // Back from the IdP can restore this page from the bfcache, still "redirecting".
  useEffect(() => {
    function reset(event: PageTransitionEvent): void {
      if (event.persisted) {
        setStep("email");
        setPassword("");
      }
    }
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  async function resolveMethodAndAdvance(ssoChosen = false): Promise<void> {
    if (submitting || csrfToken === undefined) {
      return;
    }
    setSubmitting(true);
    setError(null);
    setSsoStart({ url: "", at: 0 });
    // SSO was offered and chosen a moment ago: say why a password field appears instead.
    const showPasswordStep = (): void => {
      setStep("password");
      if (ssoChosen) {
        setError({ kind: "idp_unavailable", message: KNOWN_ERROR_MESSAGES.idp_unavailable });
      }
    };
    try {
      const result = await apiGet<LoginMethodResponse>(`/login-method?email=${encodeURIComponent(email)}`, apiDeps);
      if (result.method === "sso") {
        if (result.passwordAllowed && !ssoChosen) {
          setSsoStart({ url: result.startUrl, at: Date.now() });
          setStep("choose");
          return;
        }
        setStep("redirecting");
        navigate(result.startUrl);
        return;
      }
      showPasswordStep();
    } catch (cause) {
      // `/login-method` only exists when SSO is configured (main.ts: the
      // route "stay[s] undefined ... and 404s when SSO isn't wired" —
      // ACCOUNTS_SSO_ENABLED=false, the common case for a deployment with no
      // SSO). That 404 isn't a failure from this screen's perspective —
      // every email is password-only when SSO is off — so fall through
      // exactly as a real {method:'password'} response would, instead of
      // surfacing the route's raw {error:"not_found"} body as a login error.
      if (cause instanceof ApiHttpError && cause.status === 404) {
        showPasswordStep();
        return;
      }
      setError(errorStateFrom(cause));
    } finally {
      setSubmitting(false);
    }
  }

  function handleContinue(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void resolveMethodAndAdvance();
  }

  async function submitPassword(): Promise<void> {
    if (submitting || csrfToken === undefined) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await apiPost<LoginResponse, LoginRequest>("/login", { email, password }, apiDeps, {
        "x-csrf-token": csrfToken,
      });
      navigate(DASHBOARD_ROUTE);
    } catch (cause) {
      // A 401 whose email genuinely still resolves to `{method:'password'}`
      // (the ordinary wrong-password case) falls through to the normal
      // error state unchanged — see checkIfSsoRequired's own doc comment.
      const recheck = cause instanceof ApiHttpError && cause.status === 401 ? await checkIfSsoRequired(email, apiDeps) : null;
      if (typeof recheck === "string") {
        setStep("redirecting");
        navigate(recheck);
        return;
      }
      setError(errorStateFrom(recheck ?? cause));
    } finally {
      setSubmitting(false);
    }
  }

  function handlePasswordSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void submitPassword();
  }

  function continueWithSso(): void {
    if (Date.now() - ssoStart.at > SSO_START_MAX_AGE_MS) {
      // Start a fresh attempt. The email step is where an error can show.
      setStep("email");
      void resolveMethodAndAdvance(true);
      return;
    }
    setStep("redirecting");
    navigate(ssoStart.url);
  }

  function backToSso(): void {
    setPassword("");
    setError(null);
    setStep("choose");
  }

  // The password step disables the email field, so this is the way to correct it.
  function changeEmail(): void {
    setPassword("");
    setError(null);
    setStep("email");
  }

  const showPassword = step === "password";
  const redirecting = step === "redirecting";

  return (
    <Stack gap="lg" className="max-w-sm mx-auto pt-3xl" data-touch-targets>
      <Heading size="xl" as="h1">
        Log in
      </Heading>
      {redirecting ? (
        <RedirectingNotice regionRef={errorRegionRef} />
      ) : step === "choose" ? (
        <SsoChoice onSso={continueWithSso} onPassword={() => setStep("password")} onChangeEmail={changeEmail} />
      ) : (
        <LoginForm
          showPassword={showPassword}
          email={email}
          setEmail={setEmail}
          password={password}
          setPassword={setPassword}
          error={error}
          submitting={submitting}
          csrfToken={csrfToken}
          errorRegionRef={errorRegionRef}
          onSubmit={showPassword ? handlePasswordSubmit : handleContinue}
          onBackToSso={showPassword && ssoStart.url !== "" ? backToSso : undefined}
          onChangeEmail={changeEmail}
        />
      )}
    </Stack>
  );
}

interface RedirectingNoticeProps {
  regionRef: RefObject<HTMLDivElement | null>;
}

/** The "redirecting to your organization's sign-in…" transient state, split
 * out of `LoginScreen` to keep this alternate branch's markup out of that
 * function's own complexity. */
function RedirectingNotice({ regionRef }: RedirectingNoticeProps) {
  return (
    // aria-live="polite" (spec-sso.md UX "Accessibility") — announced to a
    // screen-reader user rather than leaving them silently waiting for the
    // real browser navigation that follows.
    <div ref={regionRef} tabIndex={-1} aria-live="polite" role="status">
      <Stack gap="sm">
        <Text size="sm" tone="muted">
          Redirecting to your organization's sign-in…
        </Text>
        <Skeleton />
      </Stack>
    </div>
  );
}

function SsoChoice({ onSso, onPassword, onChangeEmail }: { onSso: () => void; onPassword: () => void; onChangeEmail: () => void }) {
  return (
    <Stack gap="md">
      <Text size="sm" tone="muted" id="login-sso-hint">
        Your organization uses single sign-on.
      </Text>
      <Button id="login-sso" type="button" intent="primary" aria-describedby="login-sso-hint" onClick={onSso}>
        Continue with single sign-on
      </Button>
      <Button type="button" intent="secondary" onClick={onPassword}>
        Use password instead
      </Button>
      <Button type="button" intent="ghost" onClick={onChangeEmail}>
        Use a different email
      </Button>
    </Stack>
  );
}

interface LoginFormProps {
  showPassword: boolean;
  email: string;
  setEmail: (value: string) => void;
  password: string;
  setPassword: (value: string) => void;
  error: LoginErrorState | null;
  submitting: boolean;
  csrfToken: string | undefined;
  errorRegionRef: RefObject<HTMLDivElement | null>;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  /** Set only when single sign-on was offered for this email. */
  onBackToSso: (() => void) | undefined;
  onChangeEmail: () => void;
}

/** The email/password form (progressive disclosure + error banner), split
 * out of `LoginScreen` to keep its own conditional rendering out of that
 * function's complexity. */
function LoginForm({
  showPassword,
  email,
  setEmail,
  password,
  setPassword,
  error,
  submitting,
  csrfToken,
  errorRegionRef,
  onSubmit,
  onBackToSso,
  onChangeEmail,
}: LoginFormProps) {
  return (
    <form onSubmit={onSubmit} noValidate>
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
            onChange={(event) => setEmail(event.target.value)}
            disabled={showPassword}
            // The in-flight lookup is for the address as submitted.
            readOnly={submitting}
          />
        </Field>
        {showPassword ? (
          <Field>
            <FieldLabel id="login-password-label">Password</FieldLabel>
            <Input
              id="login-password"
              aria-labelledby="login-password-label"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
        ) : null}
        {error ? <LoginErrorBanner error={error} regionRef={errorRegionRef} /> : null}
        <Button type="submit" intent="primary" disabled={submitting || csrfToken === undefined}>
          {submitButtonLabel(submitting, showPassword)}
        </Button>
        {onBackToSso ? (
          <Button type="button" intent="ghost" disabled={submitting} onClick={onBackToSso}>
            Use single sign-on instead
          </Button>
        ) : null}
        {showPassword ? (
          <Button type="button" intent="ghost" disabled={submitting} onClick={onChangeEmail}>
            Use a different email
          </Button>
        ) : null}
      </Stack>
    </form>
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
          <Button type="button" intent="secondary" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Button>
        </Stack>
      ) : null}
      <SignInScreen {...props} />
    </>
  );
}
