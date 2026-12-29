// The join screen behind a shared invite link (docs/plans/plan-first-run.md
// Phase 3). The link is `<origin>/admin/join#token=...`: the token is in the
// fragment so no server or proxy log sees it. On load this screen reads it,
// removes it from the address bar, mints a CSRF pair, and asks the server
// what the link wants (`POST /join/preview`):
//   - `password`: show an email + password form that names the company domain;
//   - gone (410): the link is expired, revoked or orphaned.
// The shell treats this route like the login route (no session lookup, no
// nav): a 401 there would redirect away and lose the token.
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Alert, Button, Field, FieldLabel, Heading, Input, Skeleton, Stack, Text } from "@knowhow/ui";

import type { CsrfResponse, JoinPreviewResponse, JoinRequest, JoinResponse, JoinSignInRequiredResponse } from "@knowhow/accounts/http-contract";

import { ApiHttpError, ApiNetworkError, apiGet, apiPost, LOGIN_ROUTE, type ApiClientDeps } from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error";

const DASHBOARD_ROUTE = "/admin";

/** The token in a `#token=...` fragment; `null` when absent or empty. */
export function tokenFromHash(hash: string): string | null {
  const token = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash).get("token");
  return token === null || token === "" ? null : token;
}

type Phase =
  | { kind: "loading" }
  | { kind: "gone" }
  | { kind: "failed"; message: string; loginLink?: boolean }
  | { kind: "password"; domain: string }
  | { kind: "created" };

/** The terminal phase a failed submit moves to, or null when the form stays up with an error. */
function phaseForJoinFailure(cause: unknown): Phase | null {
  if (cause instanceof ApiHttpError && cause.status === 410) {
    return { kind: "gone" };
  }
  // SSO took over between the preview and the submit (or the SSO service is unreachable and joining fails closed).
  return cause instanceof ApiHttpError && cause.body?.error === "sso_required" ? SSO_PHASE : null;
}

const SSO_PHASE: Phase = { kind: "failed", message: "Your organisation signs in with single sign-on. Go to the login page and enter your work email.", loginLink: true };

const SSO_UNAVAILABLE_MESSAGE = "Single sign-on is temporarily unavailable; try again shortly.";

const describeSsoOutage = (status: number, body: { error?: string } | undefined) => (status === 503 && body?.error === "sso_unavailable" ? SSO_UNAVAILABLE_MESSAGE : undefined);

function describeJoinError(cause: unknown, domain: string): string {
  return describeApiError(cause, {
    describeStatus: (status, body) => {
      const outage = describeSsoOutage(status, body);
      if (outage !== undefined) {
        return outage;
      }
      if (status === 400 && body?.error === "domain_not_allowed") {
        return `Use your company email, ending in @${domain}.`;
      }
      if (status === 400 && body?.field === "password") {
        return "Choose a password of at least 8 characters.";
      }
      if (status === 409) {
        return "That email already has an account. Log in instead, or ask your admin.";
      }
      if (status === 403) {
        return "Could not prepare the form. Reload this page and try again.";
      }
      return undefined;
    },
  });
}

export interface JoinScreenProps {
  apiDeps?: ApiClientDeps;
  navigate?: (path: string) => void;
  /** Injectable seams; default to the real address bar. */
  hash?: string;
  clearHash?: () => void;
}

function defaultNavigate(path: string): void {
  window.location.href = path;
}

function defaultClearHash(): void {
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

export function JoinScreen({ apiDeps = {}, navigate = defaultNavigate, hash = window.location.hash, clearHash = defaultClearHash }: JoinScreenProps) {
  // Read once: the fragment is removed below, and the token must outlive that.
  const [token] = useState(() => tokenFromHash(hash));
  const [phase, setPhase] = useState<Phase>(token === null ? { kind: "gone" } : { kind: "loading" });
  const [csrfToken, setCsrfToken] = useState<string | undefined>(undefined);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (token === null) {
      return;
    }
    clearHash();
    let cancelled = false;
    (async () => {
      try {
        const { csrfToken: csrf } = await apiGet<CsrfResponse>("/csrf", apiDeps);
        const preview = await apiPost<JoinPreviewResponse, { token: string }>("/join/preview", { token }, apiDeps, { "x-csrf-token": csrf });
        if (cancelled) {
          return;
        }
        if (preview.method === "sso") {
          setPhase(SSO_PHASE);
          return;
        }
        setCsrfToken(csrf);
        setPhase({ kind: "password", domain: preview.domain });
      } catch (cause) {
        if (cancelled) {
          return;
        }
        if (cause instanceof ApiHttpError && cause.status === 410) {
          setPhase({ kind: "gone" });
        } else {
          // eslint-disable-next-line no-console
          console.error("admin: failed to read the invite link", cause);
          setPhase({ kind: "failed", message: cause instanceof ApiNetworkError ? "Could not reach the server. Check your connection and reload this page." : describeApiError(cause, { describeStatus: describeSsoOutage }) });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // apiDeps and navigate are test seams, stable in real use; the effect must run once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (error !== null) {
      errorRef.current?.focus();
    }
  }, [error]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting || csrfToken === undefined || token === null || phase.kind !== "password") {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- Codacy cannot resolve the cross-package response types, so it reads them as any
      const joined = await apiPost<JoinResponse | JoinSignInRequiredResponse, JoinRequest>("/join", { token, email, password }, apiDeps, { "x-csrf-token": csrfToken });
      // 202: the account exists but SSO applies now, so no session was minted. Login enforces SSO.
      if ("outcome" in joined) {
        setPhase({ kind: "created" });
        return;
      }
      navigate(DASHBOARD_ROUTE);
    } catch (cause) {
      const next = phaseForJoinFailure(cause);
      if (next !== null) {
        setPhase(next);
        return;
      }
      setError(describeJoinError(cause, phase.domain));
      setSubmitting(false);
    }
  }

  return (
    <Stack gap="lg" className="max-w-sm mx-auto pt-3xl" data-touch-targets>
      <Heading size="xl" as="h1">
        Join your team
      </Heading>
      {phase.kind === "loading" ? (
        <div role="status" aria-label="Loading">
          <Skeleton />
        </div>
      ) : null}
      {phase.kind === "gone" ? (
        <Alert tone="danger" role="alert">
          This invite link is no longer valid. It may have expired or been replaced. Ask your admin for a new one.
        </Alert>
      ) : null}
      {phase.kind === "failed" ? (
        <Alert tone="danger" role="alert">
          {phase.message}
          {phase.loginLink === true ? (
            <>
              {" "}
              <a href={LOGIN_ROUTE}>Go to login</a>
            </>
          ) : null}
        </Alert>
      ) : null}
      {phase.kind === "created" ? (
        <Alert tone="success" role="status">
          Your account was created; sign in to continue.{" "}
          <a href={LOGIN_ROUTE}>Go to sign in</a>
        </Alert>
      ) : null}
      {phase.kind === "password" ? (
        <>
          <Text size="sm" tone="muted">
            Create your account with your company email, ending in @{phase.domain}. You will join as a member.
          </Text>
          <form onSubmit={(event) => { void handleSubmit(event); }} noValidate>
            <Stack gap="md">
              <Field>
                <FieldLabel id="join-email-label">Company email</FieldLabel>
                <Input
                  id="join-email"
                  aria-labelledby="join-email-label"
                  type="email"
                  autoComplete="username"
                  placeholder={`you@${phase.domain}`}
                  required
                  value={email}
                  onChange={(event) => { setEmail(event.target.value); }}
                />
              </Field>
              <Field>
                <FieldLabel id="join-password-label">Password</FieldLabel>
                <Input
                  id="join-password"
                  aria-labelledby="join-password-label"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={password}
                  onChange={(event) => { setPassword(event.target.value); }}
                />
              </Field>
              {error === null ? null : (
                <div ref={errorRef} tabIndex={-1}>
                  <Alert tone="danger" role="alert">
                    {error}
                  </Alert>
                </div>
              )}
              <Button type="submit" intent="primary" disabled={submitting || csrfToken === undefined}>
                {submitting ? "Joining…" : "Join"}
              </Button>
            </Stack>
          </form>
        </>
      ) : null}
    </Stack>
  );
}
