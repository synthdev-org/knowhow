// The SSO settings screen (spec-sso.md UX "Admin settings — new 'Single
// Sign-On' panel", plan-sso-delivery.md Phase 3): on mount fetches
// `GET /session` (to learn the viewer's own role — the admin-only form/
// switch controls render disabled for a `member`-role viewer, same
// mechanism `MembersScreen`/`ConnectorsScreen`/`ConflictsScreen` already
// use) and `GET /oidc-config` (the tenant's current configuration, or
// `null` if never configured). A "Test connection" save creates
// (`POST /oidc-config`, R3) or replaces (`PUT /oidc-config`, a full
// replacement) the tenant's configuration depending on whether one already
// exists — R4's discovery-document validation on the server IS the test, no
// separate dry-run endpoint — and on success refreshes the panel's badge/
// switch state in place from the response, no full reload.
//
// Split per `ConflictsScreen`/`ConflictsPanel`'s own precedent: this file
// owns `useEffect`/fetch/mutation state (loading/error, save-in-flight/
// save-error, the success toast) and delegates every render decision to
// `SsoSettingsPanel` (sibling file), the presentation piece.
//
// D12 (no mutation is ever auto-retried) applies here too: a failed save
// surfaces inline in the panel with an explicit "Retry" action that
// re-issues the *same* request (the panel's own currently-typed field
// values) — nothing resubmits on its own.
import { useCallback, useEffect, useState } from "react";

import type { SessionResponse } from "@knowhow/accounts/http-contract";

import { configureOidc, getOidcConfig, getSession, updateOidcConfig, type ApiClientDeps, type OidcConfigDto } from "../../api/client";
import { SsoSettingsPanel, type SsoConfigFormInput } from "./SsoSettingsPanel";

import { describeApiError as describeApiErrorDefault } from "../../lib/describe-api-error.js";

/** How long a success toast stays visible before auto-dismissing — mirrors
 * ConflictsScreen/ConnectorsScreen's own `TOAST_DURATION_MS` (generous
 * enough that no test needs to wait for it to disappear; rule-testing.md:
 * no sleep-based waits — tests only assert the toast appears). */
const TOAST_DURATION_MS = 5_000;

/** This screen's own status-code copy (R4's discovery failure, R3's
 * duplicate-config race) layered on the shared `describeApiError`, same
 * pattern `MembersScreen`'s own 409 "last admin" override uses. */
function describeApiError(cause: unknown): string {
  return describeApiErrorDefault(cause, {
    describeStatus: (status, body) => {
      // The server only 404s the oidc-config routes when SSO is not wired
      // at startup (a tenant with no config gets 200 + null instead).
      if (status === 404 && body?.error === "not_found") {
        return "Single sign-on is not enabled on this server. Ask whoever runs it to set ACCOUNTS_OIDC_ENCRYPTION_KEY and ACCOUNTS_OIDC_REDIRECT_BASE_URL, then restart.";
      }
      if (status === 400 && body?.error === "discovery_failed") {
        return "Could not verify the issuer's OIDC discovery document. Check the issuer URL and try again.";
      }
      if (status === 409 && body?.error === "already_exists") {
        return "This tenant already has an SSO configuration. Reload the page to see the latest version.";
      }
      if (status === 409 && body?.error === "domain_taken") {
        return "That email domain is already used for SSO by another organisation.";
      }
      if (status === 400 && body?.error === "invalid_argument" && body.field === "allowedEmailDomain") {
        return "Enter your organisation's own email domain, such as example.com. Public mail providers are not allowed.";
      }
      if (status === 400 && body?.error === "invalid_argument") {
        // The form sends every field, so a save with a blank client secret
        // fails here. Without this override the shared default falls through
        // to the raw `invalid_argument` error code.
        return "Check that every field, including the client secret, is filled in.";
      }
      return undefined;
    },
  });
}

export interface SsoSettingsScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function SsoSettingsScreen({ apiDeps = {} }: SsoSettingsScreenProps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [oidcConfig, setOidcConfig] = useState<OidcConfigDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [sessionResponse, configResponse] = await Promise.all([
        getSession(apiDeps),
        getOidcConfig(apiDeps),
      ]);
      setSession(sessionResponse);
      setOidcConfig(configResponse.oidcConfig);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see MembersScreen's identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (toast === null) {
      return;
    }
    const timer = setTimeout(() => setToast(null), TOAST_DURATION_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  const isAdmin = session?.role === "admin";

  async function handleSave(input: SsoConfigFormInput): Promise<void> {
    setSaving(true);
    setSaveError(null);
    try {
      const request = { issuer: input.issuer, clientId: input.clientId, clientSecret: input.clientSecret, allowedEmailDomain: input.allowedEmailDomain };
      // No config exists yet -> create (R3); one already exists -> a full
      // replacement (contract.ts: PUT carries every field; only the
      // enforcement toggle leaves the client secret out, which keeps it). `ssoEnforced` (R11) rides along on the
      // update call only — `ConfigureOidcRequest`'s own schema has no such
      // field (a brand-new config can never satisfy R11's guard yet anyway,
      // since `hasBeenUsedSuccessfully` starts false) — this is also the
      // real toggle mutation `SsoEnforcementSwitch` now fires (bug fix: it
      // used to be wired to nothing at all).
      const response =
        oidcConfig === null
          ? await configureOidc({ ...request, clientSecret: input.clientSecret ?? "" }, apiDeps)
          : await updateOidcConfig({ ...request, ssoEnforced: input.ssoEnforced }, apiDeps);
      setOidcConfig(response.oidcConfig);
      // The server turns enforcement off when the issuer, client, secret or domain changed.
      const enforcementDropped = oidcConfig !== null && input.ssoEnforced && !response.oidcConfig.ssoEnforced;
      setToast(
        enforcementDropped
          ? "SSO configuration saved. Requiring SSO is now off: sign in by SSO once, then turn it on again."
          : "SSO configuration saved.",
      );
    } catch (cause) {
      setSaveError(describeApiError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <SsoSettingsPanel
      loading={loading}
      error={loadError}
      onRetry={() => load()}
      oidcConfig={oidcConfig}
      isAdmin={isAdmin}
      saving={saving}
      saveError={saveError}
      onSave={handleSave}
      toast={toast}
    />
  );
}
