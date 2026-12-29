// First-run claim form (docs/plans/plan-first-run.md Phase 2). Submitting
// `POST /register` (CSRF double-submit, as the login form) makes this account
// the install's admin; the server closes registration right after.
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Alert, Button, Field, FieldLabel, Heading, Input, Stack, Text } from "@knowhow/ui";

import type { CsrfResponse, RegisterRequest, RegisterResponse } from "@knowhow/accounts/http-contract";

import { ApiHttpError, apiGet, apiPost, type ApiClientDeps } from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error";

/** Where a successful claim goes: the dashboard. */
export const AFTER_CLAIM_ROUTE = "/admin";

/** Company name to a tenant key: lowercase letters, digits and single dashes. */
export function slugifyCompanyKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function describeClaimError(cause: unknown): string {
  return describeApiError(cause, {
    describeStatus: (status, body) => {
      if (status === 409 && body?.error === "install_unavailable") {
        return "This install can't be claimed until an operator fixes its tenant setup.";
      }
      if (status === 400) {
        return body?.field === undefined ? "Check the details you entered." : `Check the ${body.field} field: ${body.error}`;
      }
      if (status === 403) {
        return "Could not prepare the form. Reload and try again.";
      }
      return undefined;
    },
  });
}

export interface ClaimScreenProps {
  apiDeps?: ApiClientDeps;
  navigate: (path: string) => void;
  /** The server answered `install_claimed`: someone else got there first. */
  onAlreadyClaimed: () => void;
}

export function ClaimScreen({ apiDeps = {}, navigate, onAlreadyClaimed }: ClaimScreenProps) {
  const [companyName, setCompanyName] = useState("");
  const [companyKey, setCompanyKey] = useState("");
  const [keyEdited, setKeyEdited] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [csrfToken, setCsrfToken] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);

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
          setError("Could not prepare the form. Reload and try again.");
        }
      });
    return () => {
      cancelled = true;
    };
    // apiDeps is a test-only seam, stable in real use.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (error !== null) {
      errorRef.current?.focus();
    }
  }, [error]);

  function changeName(value: string): void {
    setCompanyName(value);
    if (!keyEdited) {
      setCompanyKey(slugifyCompanyKey(value));
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting || csrfToken === undefined) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await apiPost<RegisterResponse, RegisterRequest>(
        "/register",
        { companyKey, companyName, adminEmail: email, adminPassword: password },
        apiDeps,
        { "x-csrf-token": csrfToken },
      );
      navigate(AFTER_CLAIM_ROUTE);
    } catch (cause) {
      if (cause instanceof ApiHttpError && cause.status === 409 && cause.body?.error === "install_claimed") {
        onAlreadyClaimed();
        return;
      }
      setError(describeClaimError(cause));
      setSubmitting(false);
    }
  }

  return (
    <Stack gap="lg" className="max-w-sm mx-auto pt-3xl" data-touch-targets>
      <Heading size="xl" as="h1">
        Claim this install
      </Heading>
      <Text size="sm" tone="muted">
        Nobody has set this install up yet. Submitting this form makes your account its admin, and closes sign-up for everyone else.
      </Text>
      <form onSubmit={(event) => { void handleSubmit(event); }} noValidate>
        <Stack gap="md">
          <Field>
            <FieldLabel id="claim-name-label">Company name</FieldLabel>
            <Input id="claim-name" aria-labelledby="claim-name-label" required value={companyName} onChange={(e) => { changeName(e.target.value); }} />
          </Field>
          <Field>
            <FieldLabel id="claim-key-label">Company key</FieldLabel>
            <Input
              id="claim-key"
              aria-labelledby="claim-key-label"
              required
              value={companyKey}
              onChange={(e) => {
                setKeyEdited(true);
                setCompanyKey(e.target.value);
              }}
            />
          </Field>
          <Field>
            <FieldLabel id="claim-email-label">Admin email</FieldLabel>
            <Input id="claim-email" aria-labelledby="claim-email-label" type="email" autoComplete="username" required value={email} onChange={(e) => { setEmail(e.target.value); }} />
          </Field>
          <Field>
            <FieldLabel id="claim-password-label">Password</FieldLabel>
            <Input
              id="claim-password"
              aria-labelledby="claim-password-label"
              type="password"
              autoComplete="new-password"
              required
              value={password}
              onChange={(e) => { setPassword(e.target.value); }}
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
            {submitting ? "Claiming…" : "Claim this install"}
          </Button>
        </Stack>
      </form>
    </Stack>
  );
}
