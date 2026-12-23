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
import type { ApiClientDeps } from "../../api/client";
import { SsoSettingsPanel } from "./SsoSettingsPanel";
import { useSsoSettings } from "./useSsoSettings";

const SSO_OFF_MESSAGE =
  "Single sign-on is not enabled on this server. The person who runs it sets ACCOUNTS_OIDC_ENCRYPTION_KEY and ACCOUNTS_OIDC_REDIRECT_BASE_URL, then restarts it.";

export interface SsoSettingsScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function SsoSettingsScreen({ apiDeps = {} }: SsoSettingsScreenProps) {
  const sso = useSsoSettings(apiDeps);
  return (
    <SsoSettingsPanel
      loading={sso.loading}
      error={sso.ssoOff ? SSO_OFF_MESSAGE : sso.loadError}
      onRetry={sso.reload}
      oidcConfig={sso.oidcConfig}
      redirectUri={sso.redirectUri}
      isAdmin={sso.isAdmin}
      saving={sso.saving}
      saveError={sso.saveError}
      onSave={sso.save}
      toast={sso.toast}
    />
  );
}
