// The presentational half of the SSO settings screen split (mirrors
// LicenseStatusPanel.tsx's own {loading, error, status, onRetry} prop shape/
// skeleton/danger-alert pattern, and ConflictsPanel.tsx's own toast
// convention — spec-sso.md UX "Admin settings — new 'Single Sign-On' panel",
// plan-sso-delivery.md Phase 3): `SsoSettingsScreen` (sibling file) owns
// fetch/mutation state (loading/error, the save-in-flight/save-error/toast
// triple), this file owns every render decision from plain props alone —
// loading, error+retry, the empty "no SSO configured yet" state, the
// issuer/client-ID/client-secret/allowed-domain form, the "Test connection"
// save action, the "Require SSO for this tenant" switch (inert until R11's
// `hasBeenUsedSuccessfully` guard is satisfiable — Phase 4), the status
// badge, and the success toast. It knows nothing about `fetch`, `apiDeps`,
// `ApiHttpError`, or any of the `/api/accounts/oidc-config` routes — that is
// entirely `SsoSettingsScreen`'s job (sibling file).
//
// Admin-only gating (plan-sso-delivery.md Assumptions: "disable-in-panel
// only, no nav-hiding mechanism... every existing admin-only screen...
// disables controls in-panel only, driven by the session's resolved role,
// and always shows the nav entry"): a `member`-role viewer (granted `read
// OidcConfig` server-side, spec-sso.md R6) sees the current configuration
// and badge, but every mutating control (the three text inputs, the client
// secret input, the "Test connection" button, and the switch) renders
// `disabled` rather than being hidden — R6's server-side CASL gate is the
// actual enforcement boundary; this is defense-in-depth only.
//
// Client secret handling (spec-sso.md "Client secret handling" / UX "Admin
// settings"): the field is masked (`type="password"`), write-only, and
// ALWAYS redisplays empty — even immediately after a successful save — the
// same "shown once, never re-served" convention `ApiKeysScreen`'s issued-key
// modal and `WebhookTokenDto`'s read path already establish, applied here to
// a value the caller supplies rather than one the server generates.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { Alert, Badge, Button, Field, FieldLabel, Heading, Input, Skeleton, Stack, Switch, SwitchThumb, Text, Toast, ToastTitle, Tooltip } from "@knowhow/ui";

import type { OidcConfigDto } from "../../api/client";

type BadgeTone = "neutral" | "success";

/** spec-sso.md UX "Admin settings": "A `ds-badge` (tone: success/neutral)
 * reflecting `status`/`hasBeenUsedSuccessfully` at a glance" — only those
 * two tones are named, so a disabled config renders `neutral` (not
 * `danger`) here, distinct from e.g. Connectors' "Quarantined" danger tone,
 * which flags an operational problem rather than an admin's own deliberate
 * choice to turn SSO off. */
function ssoStatusBadge(config: OidcConfigDto): { tone: BadgeTone; label: string } {
  if (config.status === "disabled") {
    return { tone: "neutral", label: "Disabled" };
  }
  if (config.hasBeenUsedSuccessfully) {
    return { tone: "success", label: "Active" };
  }
  return { tone: "neutral", label: "Configured — pending first sign-in" };
}

/** The form's own draft input — plaintext `clientSecret` in, exactly like
 * `ConfigureOidcRequest`/`UpdateOidcConfigRequest`'s shared shape
 * (contract.ts). `SsoSettingsScreen` decides create vs. update (`POST` vs.
 * `PUT /oidc-config`) from whether `oidcConfig` is currently `null`. */
export interface SsoConfigFormInput {
  issuer: string;
  clientId: string;
  /** Absent from an enforcement toggle: the server keeps the stored secret. */
  clientSecret?: string;
  allowedEmailDomain: string;
  /** R11's enforcement flag, carried on every save (including a plain "Test
   *  connection" resubmit of the other fields) so an ordinary save never
   *  silently reverts a previously-set enforcement value back to whatever
   *  the form's own local draft happened to default to. `SsoEnforcementSwitch`
   *  is the only control that ever changes this to something other than the
   *  server's own current value. */
  ssoEnforced: boolean;
}

export interface SsoSettingsPanelProps {
  /** True while the initial (or a retried) fetch is in flight. */
  loading: boolean;
  /** A user-facing message describing the last failed fetch, or `null`. */
  error: string | null;
  onRetry: () => void;
  /** The tenant's current OIDC configuration, or `null` if never configured
   *  (spec-sso.md UX "Empty/first-use" — not an error). */
  oidcConfig: OidcConfigDto | null;
  /** Whether the logged-in session may mutate this tenant's SSO config —
   *  resolved by `SsoSettingsScreen` from `GET /session`, same mechanism
   *  `MembersScreen`/`ConnectorsScreen` already use. */
  isAdmin: boolean;
  /** True while a "Test connection" save is in flight. */
  saving: boolean;
  /** A user-facing message describing the last failed save, or `null`. */
  saveError: string | null;
  onSave: (input: SsoConfigFormInput) => void;
  /** A success message to show as a toast, or `null`. */
  toast: string | null;
  /** The callback URL to register at the identity provider, when the server knows it. */
  redirectUri?: string;
  /** The wizard (plan-first-run.md Phase 4, Q8) never sets enforcement, so it hides the switch. */
  hideEnforcement?: boolean;
  /** Replaces the page heading (the wizard says "Secure sign-in"). */
  title?: string;
  /** Rendered below the form (the wizard's Skip action). */
  children?: ReactNode;
}

/** Renders the full `/admin/sso` screen body from props alone. */
export function SsoSettingsPanel({ loading, error, onRetry, oidcConfig, isAdmin, saving, saveError, onSave, toast, redirectUri, hideEnforcement, title, children }: SsoSettingsPanelProps) {
  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm" data-touch-targets>
      <Heading size="xl" as="h1">
        {title ?? "Single Sign-On"}
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label="Loading SSO settings">
          <Skeleton className="h-6 w-64" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </Stack>
      ) : null}

      {error ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>{error}</Text>
            <Button intent="secondary" onClick={onRetry}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {!loading && !error ? (
        <SsoSettingsBody
          oidcConfig={oidcConfig}
          isAdmin={isAdmin}
          saving={saving}
          saveError={saveError}
          onSave={onSave}
          redirectUri={redirectUri}
          hideEnforcement={hideEnforcement}
        />
      ) : null}

      {children}

      {toast ? (
        <div aria-live="polite" className="fixed bottom-md right-md">
          <Toast tone="success" role="status">
            <ToastTitle>{toast}</ToastTitle>
          </Toast>
        </div>
      ) : null}
    </Stack>
  );
}

interface SsoSettingsBodyProps {
  oidcConfig: OidcConfigDto | null;
  isAdmin: boolean;
  saving: boolean;
  saveError: string | null;
  onSave: (input: SsoConfigFormInput) => void;
  redirectUri?: string;
  hideEnforcement?: boolean;
}

function SsoSettingsBody({ oidcConfig, isAdmin, saving, saveError, onSave, redirectUri, hideEnforcement }: SsoSettingsBodyProps) {
  // The three non-secret fields re-sync from `oidcConfig` whenever it
  // changes (initial load, or a refresh after a successful save) — the
  // client secret NEVER does, per this file's header comment; it always
  // starts (and stays) blank until the admin explicitly types a new one.
  const [issuer, setIssuer] = useState(oidcConfig?.issuer ?? "");
  const [clientId, setClientId] = useState(oidcConfig?.clientId ?? "");
  const [allowedEmailDomain, setAllowedEmailDomain] = useState(oidcConfig?.allowedEmailDomain ?? "");
  const [clientSecret, setClientSecret] = useState("");
  // Set while the last save was the toggle, so Retry resends that, not the form.
  const lastToggle = useRef<SsoConfigFormInput | null>(null);

  // Depends on the `oidcConfig` object reference itself, NOT its destructured
  // fields (bug fix — a prior version depended on `oidcConfig?.issuer`/
  // `.clientId`/`.allowedEmailDomain`/`.id`): a save that rotates ONLY the
  // client secret leaves every one of those fields byte-for-byte identical
  // to the previous config, so a field-keyed dependency array saw no change
  // and skipped this effect — silently breaking this file's own "ALWAYS
  // redisplays empty, even immediately after a successful save" contract
  // for exactly the realistic case (a secret-only rotation) that contract
  // exists to cover. `SsoSettingsScreen` always calls `setOidcConfig` with a
  // freshly-constructed object from the latest HTTP response (never the same
  // reference twice), so keying on the object itself re-runs this effect on
  // every load and every save, regardless of which fields actually changed.
  useEffect(() => {
    setIssuer(oidcConfig?.issuer ?? "");
    setClientId(oidcConfig?.clientId ?? "");
    setAllowedEmailDomain(oidcConfig?.allowedEmailDomain ?? "");
    setClientSecret("");
  }, [oidcConfig]);

  // R11's guard (spec-sso.md): `ssoEnforced: true` is rejected server-side
  // unless `hasBeenUsedSuccessfully` is already true — `UpdateOidcConfig`
  // has always accepted/written `ssoEnforced` (update-oidc-config.ts), so
  // once a tenant's first successful SSO sign-in flips this flag true, the
  // switch below unlocks (renders enabled) AND is now really wired to
  // `handleToggleEnforce`, not just surfacing the guard's state inertly
  // (bug fix — a stale comment here previously claimed the switch was
  // "always disabled through this phase, ... with no mutation wired to it
  // yet," but `hasBeenUsedSuccessfully` genuinely does flip true in normal
  // production use, at which point the switch WAS enabled while its
  // `onChange` remained a permanent no-op — an admin could click a live-
  // looking control that silently did nothing, with no way to ever enable
  // SSO enforcement for their tenant from this UI).
  const enforceUnlocked = oidcConfig?.hasBeenUsedSuccessfully ?? false;
  // Any update re-enables a disabled config, so the toggle must not send one.
  const switchDisabled = !isAdmin || !enforceUnlocked || saving || oidcConfig?.status === "disabled";
  const badge = oidcConfig ? ssoStatusBadge(oidcConfig) : null;

  // R11's enforcement flag is never edited by this form's own fields — it
  // rides along unchanged from the server's current value on every plain
  // "Test connection"/Retry save (see `SsoConfigFormInput.ssoEnforced`'s own
  // doc comment). Only `handleToggleEnforce` below ever passes a different
  // value.
  const currentSsoEnforced = oidcConfig?.ssoEnforced ?? false;

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!isAdmin || saving) {
      return;
    }
    lastToggle.current = null;
    onSave({ issuer, clientId, clientSecret, allowedEmailDomain, ssoEnforced: currentSsoEnforced });
  }

  // Sends the saved values, not the form's drafts, and no client secret: a
  // mistyped one would otherwise replace the working secret.
  function handleToggleEnforce(checked: boolean): void {
    if (!isAdmin || saving || !oidcConfig) {
      return;
    }
    const { issuer, clientId, allowedEmailDomain } = oidcConfig;
    lastToggle.current = { issuer, clientId, allowedEmailDomain, ssoEnforced: checked };
    onSave(lastToggle.current);
  }

  return (
    <Stack gap="md">
      {oidcConfig === null ? (
        <Text tone="muted">No SSO configured yet. Fill in the form below to connect your identity provider.</Text>
      ) : (
        <Stack gap="xs" align="start">
          <Badge tone={badge?.tone}>{badge?.label}</Badge>
        </Stack>
      )}

      {redirectUri ? (
        <Text size="sm">
          Register this redirect URI at your identity provider: <code>{redirectUri}</code>
        </Text>
      ) : null}

      <form onSubmit={handleSubmit} noValidate>
        <Stack gap="md">
          <Field>
            <FieldLabel id="sso-issuer-label">Issuer</FieldLabel>
            <Input
              id="sso-issuer"
              aria-labelledby="sso-issuer-label"
              type="url"
              required
              disabled={!isAdmin}
              value={issuer}
              onChange={(event) => setIssuer(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel id="sso-client-id-label">Client ID</FieldLabel>
            <Input
              id="sso-client-id"
              aria-labelledby="sso-client-id-label"
              type="text"
              required
              disabled={!isAdmin}
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel id="sso-client-secret-label">Client secret</FieldLabel>
            <Input
              id="sso-client-secret"
              aria-labelledby="sso-client-secret-label"
              type="password"
              autoComplete="off"
              required
              disabled={!isAdmin}
              placeholder={oidcConfig ? "Required — re-enter your client secret to save any change" : undefined}
              value={clientSecret}
              onChange={(event) => setClientSecret(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel id="sso-allowed-domain-label">Allowed email domain</FieldLabel>
            <Input
              id="sso-allowed-domain"
              aria-labelledby="sso-allowed-domain-label"
              type="text"
              required
              disabled={!isAdmin}
              value={allowedEmailDomain}
              onChange={(event) => setAllowedEmailDomain(event.target.value)}
            />
          </Field>

          {saveError ? (
            <Alert tone="danger" role="alert">
              <Stack gap="2xs">
                <Text>{saveError}</Text>
                <Button
                  type="button"
                  intent="secondary"
                  disabled={!isAdmin || saving}
                  onClick={() => onSave(lastToggle.current ?? { issuer, clientId, clientSecret, allowedEmailDomain, ssoEnforced: currentSsoEnforced })}
                >
                  Retry
                </Button>
              </Stack>
            </Alert>
          ) : null}

          <Button type="submit" intent="primary" disabled={!isAdmin || saving}>
            {saving ? "Testing…" : "Test connection"}
          </Button>
        </Stack>
      </form>

      {hideEnforcement ? null : (
        <SsoEnforcementSwitch
          checked={currentSsoEnforced}
          disabled={switchDisabled}
          unlocked={enforceUnlocked}
          onToggle={handleToggleEnforce}
        />
      )}
    </Stack>
  );
}

interface SsoEnforcementSwitchProps {
  checked: boolean;
  disabled: boolean;
  /** Whether R11's `hasBeenUsedSuccessfully` guard is satisfied — drives
   *  which explanation the tooltip shows next to the switch, and (jointly
   *  with `disabled`) whether it's actually interactive. */
  unlocked: boolean;
  /** Fires the real toggle mutation (bug fix — see this component's own
   *  header comment). Never called while `disabled` is true; native
   *  `disabled` inputs don't fire `change` events anyway, but the parent's
   *  `handleToggleEnforce` re-checks regardless, matching every other
   *  mutating handler in this file. */
  onToggle: (checked: boolean) => void;
}

/** "Require SSO for this tenant" (spec-sso.md UX "Admin settings"): a
 * `ds-switch`, disabled with a `ds-tooltip` explaining why until R11's
 * `hasBeenUsedSuccessfully` guard is satisfied — then a REAL toggle, wired to
 * `onToggle` (bug fix: this used to render enabled once unlocked while its
 * `onChange` stayed a permanent no-op, a stale leftover from before
 * `UpdateOidcConfig` accepted `ssoEnforced` at all — see the guard's own
 * comment at this component's call site for the full history). `@knowhow/ui`'s
 * `Tooltip` is a plain styled `<div>` with no show/hide or positioning logic
 * of its own (verified against tooltip.tsx) — rendered here as a persistent,
 * always-visible explanation next to the switch while it's locked, linked via
 * `aria-describedby` rather than a hover-only affordance, so a keyboard/
 * screen-reader user gets the same explanation a sighted mouse user would
 * from a hover tooltip. */
function SsoEnforcementSwitch({ checked, disabled, unlocked, onToggle }: SsoEnforcementSwitchProps) {
  return (
    <Field>
      <FieldLabel id="sso-enforce-label">Require SSO for this tenant</FieldLabel>
      <Stack gap="2xs" align="start">
        <label className="inline-flex items-center gap-xs w-fit">
          <span className="relative inline-flex">
            <Switch
              id="sso-enforce-switch"
              aria-labelledby="sso-enforce-label"
              aria-describedby={!unlocked ? "sso-enforce-hint" : undefined}
              checked={checked}
              state={checked ? "on" : undefined}
              disabled={disabled}
              onChange={(event) => onToggle(event.target.checked)}
            />
            <SwitchThumb state={checked ? "on" : undefined} className="absolute top-2xs left-2xs pointer-events-none" />
          </span>
          <Text>{checked ? "Required" : "Not required"}</Text>
        </label>
        {!unlocked ? (
          <Tooltip id="sso-enforce-hint" role="note">
            Complete at least one successful SSO sign-in before requiring it for this tenant.
          </Tooltip>
        ) : null}
      </Stack>
    </Field>
  );
}
