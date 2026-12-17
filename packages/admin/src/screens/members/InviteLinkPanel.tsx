// The "Invite link" panel of the Members screen (docs/plans/plan-first-run.md
// Phase 3, Q1/Q9/Q10/Q12): ONE shareable link per organisation, replacing the
// per-person invite form. The server returns the token once, on create or
// replace, so the full link lives only in this component's state until the
// page is left; a reload shows the status (domain, expiry) but never a link
// again. The domain field is hidden while SSO is configured, since colleagues
// then sign in through SSO and the link admits nobody with a password.
//
// D12: nothing here auto-retries; a failed request shows its error and the
// admin presses the button again.
import { useCallback, useEffect, useState } from "react";

import { Alert, Button, Field, FieldLabel, Heading, Input, Stack, Text } from "@knowhow/ui";

import type { CreateInviteLinkRequest, CreateInviteLinkResponse, InviteLinkStatusResponse } from "@knowhow/accounts/http-contract";

import { apiDelete, apiGet, apiPost, type ApiClientDeps } from "../../api/client";
import { describeApiError as describeApiErrorDefault } from "../../lib/describe-api-error.js";
import { formatDateTime } from "../../lib/format-date.js";
import { useConfirmAction } from "../../lib/use-confirm-action.js";
import { ConfirmActionCell } from "../../lib/confirm-action-cell.js";

/** The path a colleague opens; the token rides in the fragment, which the
 * browser never sends to a server or a proxy log. */
export const JOIN_PATH = "/admin/join";

export function joinUrl(origin: string, token: string): string {
  return `${origin}${JOIN_PATH}#token=${encodeURIComponent(token)}`;
}

/** The domain part of an email, to prefill the field; `""` when there is none. */
export function domainOf(email: string | undefined): string {
  const at = email?.lastIndexOf("@") ?? -1;
  return email !== undefined && at >= 0 ? email.slice(at + 1) : "";
}

function describeApiError(cause: unknown): string {
  return describeApiErrorDefault(cause, {
    describeStatus: (status, body) => {
      if (status === 400 && body?.field === "allowedEmailDomain") {
        return "That is not a company email domain. Public mail providers such as gmail.com cannot be used.";
      }
      return undefined;
    },
  });
}

export interface InviteLinkPanelProps {
  apiDeps?: ApiClientDeps;
  /** Prefill for the domain field, from the admin's own email. */
  defaultDomain: string;
  /** Injectable seams; default to the real browser. */
  origin?: string;
  copyText?: (text: string) => Promise<void>;
}

export function InviteLinkPanel({ apiDeps = {}, defaultDomain, origin = window.location.origin, copyText = (text) => navigator.clipboard.writeText(text) }: InviteLinkPanelProps) {
  const [status, setStatus] = useState<InviteLinkStatusResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [domain, setDomain] = useState(defaultDomain);
  const [issued, setIssued] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setStatus(await apiGet<InviteLinkStatusResponse>("/invite-link", apiDeps));
    } catch (cause) {
      setLoadError(describeApiError(cause));
    }
    // apiDeps is a test-only seam, stable in real use (see MembersScreen).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The prefill arrives once the roster has loaded; never overwrite typing.
  useEffect(() => {
    setDomain((current) => (current === "" ? defaultDomain : current));
  }, [defaultDomain]);

  async function create(): Promise<void> {
    setBusy(true);
    setError(null);
    setCopied(false);
    setCopyFailed(false);
    try {
      const body: CreateInviteLinkRequest = status?.ssoConfigured ? {} : { allowedEmailDomain: domain.trim() };
      const result = await apiPost<CreateInviteLinkResponse, CreateInviteLinkRequest>("/invite-link", body, apiDeps);
      setIssued(joinUrl(origin, result.token));
      setStatus({
        link: { allowedEmailDomain: result.allowedEmailDomain, expiresAt: result.expiresAt, expired: false },
        ssoConfigured: status?.ssoConfigured ?? false,
      });
    } catch (cause) {
      setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  // Replace asks first: it stops the link people may already have.
  const replaceAction = useConfirmAction<"replace">(() => create(), { describeError: describeApiError });
  const revokeAction = useConfirmAction<"revoke">(
    () =>
      apiDelete<void>("/invite-link", apiDeps).then(() => {
        setIssued(null);
        setStatus((previous) => (previous === null ? previous : { ...previous, link: null }));
      }),
    { describeError: describeApiError },
  );

  async function copy(): Promise<void> {
    if (issued === null) {
      return;
    }
    setCopyFailed(false);
    try {
      await copyText(issued);
      setCopied(true);
    } catch (cause) {
      // eslint-disable-next-line no-console
      console.error("admin: failed to copy the invite link", cause);
      setCopyFailed(true);
    }
  }

  const link = status?.link ?? null;
  const ssoConfigured = status?.ssoConfigured ?? false;

  return (
    <Stack gap="sm" aria-labelledby="invite-link-heading" role="region">
      <Heading size="lg" as="h2" id="invite-link-heading">
        Invite link
      </Heading>

      {loadError ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>{loadError}</Text>
            <Button intent="secondary" onClick={() => void load()}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {status === null && loadError === null ? <Text tone="muted">Loading invite link…</Text> : null}

      {status !== null ? (
        <>
          <Text size="sm" tone="muted">
            {ssoConfigured
              ? "Share this link with colleagues. They sign in with single sign-on and join as members."
              : "Share this link with colleagues. They choose a password with an email on your company domain and join as members. Their email is not verified."}{" "}
            It works for 7 days. Anyone who has it can join, so send it only to people you trust.
          </Text>

          {link === null ? <Text>No invite link yet.</Text> : null}
          {link !== null ? (
            <Text>
              {link.expired ? "The current link has expired." : `The current link expires ${formatDateTime(link.expiresAt)}.`}
              {link.allowedEmailDomain !== null ? ` Joins are limited to @${link.allowedEmailDomain}.` : ""}
            </Text>
          ) : null}

          {issued !== null ? (
            <Stack gap="2xs">
              <Alert tone="primary" role="status">
                You will not see this link again after you leave this page. Copy it now. Replacing the link stops this one.
              </Alert>
              <Field>
                <FieldLabel id="invite-link-url-label">Link to share</FieldLabel>
                <Input id="invite-link-url" aria-labelledby="invite-link-url-label" readOnly value={issued} onFocus={(event) => event.currentTarget.select()} />
              </Field>
              <Button type="button" intent="secondary" onClick={() => void copy()}>
                {copied ? "Copied" : "Copy link"}
              </Button>
              {copyFailed ? <Text size="xs" role="alert">Could not copy. Select the link above and copy it by hand.</Text> : null}
            </Stack>
          ) : null}

          {!ssoConfigured ? (
            <Field>
              <FieldLabel id="invite-link-domain-label">Company email domain</FieldLabel>
              <Input
                id="invite-link-domain"
                aria-labelledby="invite-link-domain-label"
                autoComplete="off"
                value={domain}
                onChange={(event) => setDomain(event.target.value)}
              />
              <Text size="xs" tone="muted">
                Only emails ending in this domain can join. Confirm it before you create the link.
              </Text>
            </Field>
          ) : null}

          {error ? (
            <Alert tone="danger" role="alert">
              {error}
            </Alert>
          ) : null}

          <Stack gap="xs" align="start">
            {link === null || link.expired ? (
              <Button intent="primary" onClick={() => void create()} disabled={busy || (!ssoConfigured && domain.trim() === "")}>
                {busy ? "Creating…" : "Create invite link"}
              </Button>
            ) : (
              <ConfirmActionCell action={replaceAction} id="replace" activeLabel="Replace link" confirmLabel="Confirm replace (the old link stops working)" disabled={busy || (!ssoConfigured && domain.trim() === "")} />
            )}
            {link !== null ? <ConfirmActionCell action={revokeAction} id="revoke" activeLabel="Revoke link" confirmLabel="Confirm revoke" /> : null}
          </Stack>
        </>
      ) : null}
    </Stack>
  );
}
