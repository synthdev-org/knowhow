// The SSO form's fetch/save state, shared by `SsoSettingsScreen` (/admin/sso) and the
// first-run wizard (/admin/setup, plan-first-run.md Phase 4): one copy of the load, the
// create-or-update save and the error wording (R3/R4 refusals stay visible in both).
import { useCallback, useEffect, useState } from "react";

import type { SessionResponse } from "@knowhow/accounts/http-contract";

import { ApiHttpError, configureOidc, getOidcConfig, getSession, updateOidcConfig, type ApiClientDeps, type OidcConfigDto } from "../../api/client";
import { describeApiError as describeApiErrorDefault } from "../../lib/describe-api-error.js";
import type { SsoConfigFormInput } from "./SsoSettingsPanel";

/** How long a success toast stays visible before auto-dismissing (no test waits for it). */
const TOAST_DURATION_MS = 5_000;

/** This screen's own status-code copy (R4's discovery failure, R3's
 * duplicate-config race) layered on the shared `describeApiError`, same
 * pattern `MembersScreen`'s own 409 "last admin" override uses. */
function describeApiError(cause: unknown): string {
  return describeApiErrorDefault(cause, {
    describeStatus: (status, body) => {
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

export interface SsoSettingsState {
  loading: boolean;
  loadError: string | null;
  reload: () => void;
  oidcConfig: OidcConfigDto | null;
  /** The callback URL to register at the IdP, from server config; undefined if unknown. */
  redirectUri: string | undefined;
  /** The server answered 404: SSO is switched off (ACCOUNTS_SSO_ENABLED=false). */
  ssoOff: boolean;
  isAdmin: boolean;
  saving: boolean;
  saveError: string | null;
  save: (input: SsoConfigFormInput) => Promise<void>;
  toast: string | null;
}

/** `onSaved` fires after a successful save (the wizard moves on there). */
export function useSsoSettings(apiDeps: ApiClientDeps, onSaved?: () => void): SsoSettingsState {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [oidcConfig, setOidcConfig] = useState<OidcConfigDto | null>(null);
  const [redirectUri, setRedirectUri] = useState<string | undefined>(undefined);
  const [ssoOff, setSsoOff] = useState(false);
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
      setRedirectUri(configResponse.redirectUri);
    } catch (cause) {
      // 404 = SSO switched off on the server; the wizard words that itself.
      setSsoOff(cause instanceof ApiHttpError && cause.status === 404);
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

  async function save(input: SsoConfigFormInput): Promise<void> {
    setSaving(true);
    setSaveError(null);
    try {
      const request = { issuer: input.issuer, clientId: input.clientId, clientSecret: input.clientSecret, allowedEmailDomain: input.allowedEmailDomain };
      // No config yet -> create (R3); one exists -> a full replacement (PUT carries every field;
      // only the enforcement toggle leaves the client secret out, which keeps it). `ssoEnforced`
      // rides along on the update call only: `ConfigureOidcRequest` has no such field.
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
      onSaved?.();
    } catch (cause) {
      setSaveError(describeApiError(cause));
    } finally {
      setSaving(false);
    }
  }

  return { loading, loadError, reload: load, oidcConfig, redirectUri, ssoOff, isAdmin, saving, saveError, save, toast };
}
