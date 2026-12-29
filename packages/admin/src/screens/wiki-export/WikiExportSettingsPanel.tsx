// The presentational half of the wiki Confluence-export settings screen
// split (mirrors SsoSettingsPanel.tsx's own {loading, error, onRetry} prop
// shape/skeleton/danger-alert pattern almost exactly — docs/plans/
// plan-complete-wiki.md Phase 4, "closest existing UI precedent is
// packages/admin's SSO settings panel"): `WikiExportSettingsScreen` (sibling
// file) owns fetch/mutation state (loading/error, the save-in-flight/
// save-error/toast triple), this file owns every render decision from plain
// props alone — loading, error+retry, the empty "no export configured yet"
// state, the baseUrl/spaceKey/rootPageId/apiToken form, the save action, the
// status ("pause") switch, and the read-only lastExportAt/lastExportError
// display.
//
// Admin-only gating (same mechanism `SsoSettingsPanel`/`MembersScreen`/
// `ConnectorsScreen` already use): a `member`-role viewer sees the current
// configuration but every mutating control (the four text inputs, the save
// button, and the status switch) renders `disabled` — the server's CASL gate
// (`accounts/domain`'s `WikiConfluenceExportConfig` ability, admin-only) is
// the actual enforcement boundary; this is defense-in-depth only.
//
// API token handling (mirrors SsoSettingsPanel's client-secret handling
// exactly, applied here to `ConfluenceExportConfigDto.hasApiToken` instead
// of an issuer/client-ID pair): the field is masked (`type="password"`),
// write-only, and ALWAYS redisplays empty — even immediately after a
// successful save. `@knowhow/wiki`'s `ConfluenceExportConfig` never crosses
// the HTTP boundary with a token/ciphertext at all (`wiki-export-handlers.ts`'s
// own `toConfluenceExportConfigDto` — only `hasApiToken: boolean`), so there
// is nothing to round-trip even if this panel wanted to.
//
// No fetch-on-mount for the config itself (unlike SsoSettingsPanel, which
// renders an already-fetched `oidcConfig`): Phase 4's landed backend has no
// `GET` route for this singleton-per-tenant row (see WikiExportSettingsScreen's
// own header comment). `config` is `null` until the first successful
// create/update response arrives, exactly like `oidcConfig` starts `null`
// before SSO's own first save.
import { useEffect, useState, type FormEvent } from "react";

import { Alert, Badge, Button, Field, FieldHint, FieldLabel, Heading, Input, Skeleton, Stack, Switch, SwitchThumb, Text, Toast, ToastTitle } from "@knowhow/ui";

import type { ConfluenceExportConfigDto } from "../../api/client";
import { formatDateTime } from "../../lib/format-date.js";
import { confluenceExportNeedsAttention } from "./wiki-export-health-rules";

/** The form's own draft input — plaintext `apiToken` in (mirrors
 *  `SsoConfigFormInput.clientSecret`'s identical role). An empty string
 *  means "the admin didn't type anything" — `WikiExportSettingsScreen`
 *  decides whether that means "required, reject" (create) or "leave
 *  unchanged" (update) from whether `config` is currently `null`. */
export interface WikiExportConfigFormInput {
  baseUrl: string;
  spaceKey: string;
  rootPageId: string;
  apiToken: string;
}

export interface WikiExportSettingsPanelProps {
  /** True while the initial (or a retried) session fetch is in flight. */
  loading: boolean;
  /** A user-facing message describing the last failed fetch, or `null`. */
  error: string | null;
  onRetry: () => void;
  /** The tenant's current Confluence export configuration, or `null` if
   *  never configured this session (see this file's header comment for why
   *  there is no fetch-on-mount to populate this from an earlier session). */
  config: ConfluenceExportConfigDto | null;
  /** Whether the logged-in session may mutate this tenant's export config —
   *  resolved by `WikiExportSettingsScreen` from `GET /session`, same
   *  mechanism `SsoSettingsScreen`/`MembersScreen`/`ConnectorsScreen` use. */
  isAdmin: boolean;
  /** True while a save or disable is in flight. */
  saving: boolean;
  /** A user-facing message describing the last failed save, or `null`. */
  saveError: string | null;
  onSave: (input: WikiExportConfigFormInput) => void;
  /** A user-facing message describing the last failed disable, or `null` —
   *  kept separate from `saveError` so its own "Retry" retries the disable,
   *  not an unrelated save (bug fix). */
  disableError: string | null;
  onDisable: () => void;
  /** A success message to show as a toast, or `null`. */
  toast: string | null;
}

/** Renders the full `/admin/wiki-export` screen body from props alone. */
export function WikiExportSettingsPanel({ loading, error, onRetry, config, isAdmin, saving, saveError, onSave, disableError, onDisable, toast }: WikiExportSettingsPanelProps) {
  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Confluence export
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label="Loading Confluence export settings">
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
        <WikiExportSettingsBody
          config={config}
          isAdmin={isAdmin}
          saving={saving}
          saveError={saveError}
          onSave={onSave}
          disableError={disableError}
          onDisable={onDisable}
        />
      ) : null}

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

interface WikiExportSettingsBodyProps {
  config: ConfluenceExportConfigDto | null;
  isAdmin: boolean;
  saving: boolean;
  saveError: string | null;
  onSave: (input: WikiExportConfigFormInput) => void;
  disableError: string | null;
  onDisable: () => void;
}

function WikiExportSettingsBody({ config, isAdmin, saving, saveError, onSave, disableError, onDisable }: WikiExportSettingsBodyProps) {
  // The three non-secret fields re-sync from `config` whenever it changes
  // (a successful create/update response) — `apiToken` NEVER does, per this
  // file's header comment; it always starts (and stays) blank until the
  // admin explicitly types a new one.
  const [baseUrl, setBaseUrl] = useState(config?.baseUrl ?? "");
  const [spaceKey, setSpaceKey] = useState(config?.spaceKey ?? "");
  const [rootPageId, setRootPageId] = useState(config?.rootPageId ?? "");
  const [apiToken, setApiToken] = useState("");

  // Depends on the `config` object reference itself, NOT its destructured
  // fields (bug fix — a prior version depended on `config?.baseUrl`/
  // `.spaceKey`/`.rootPageId`/`.status`): a save that rotates ONLY the API
  // token leaves every one of those fields byte-for-byte identical to the
  // previous config, so a field-keyed dependency array saw no change and
  // skipped this effect — silently breaking this file's own "ALWAYS
  // redisplays empty, even immediately after a successful save" contract for
  // exactly the realistic case (a token-only rotation) that contract exists
  // to cover. `WikiExportSettingsScreen` always calls `setConfig` with a
  // freshly-constructed object from the latest HTTP response (never the same
  // reference twice), so keying on the object itself re-runs this effect on
  // every save, regardless of which fields actually changed.
  useEffect(() => {
    setBaseUrl(config?.baseUrl ?? "");
    setSpaceKey(config?.spaceKey ?? "");
    setRootPageId(config?.rootPageId ?? "");
    setApiToken("");
  }, [config]);

  const isActive = config?.status === "active";
  // Turning the switch OFF calls `onDisable` directly (the pause switch —
  // see this file's header comment / WikiExportSettingsScreen's own doc
  // comment on `disableWikiConfluenceExportConfig`). There is no way back ON
  // from here: the only path to `status: 'active'` again is submitting the
  // form with a fresh `apiToken` (a rotate, per `UpdateConfluenceExportConfig`'s
  // own "rotating" branch) — so the switch renders disabled whenever the
  // config is already disabled, with a hint explaining why, the same
  // disabled-with-tooltip pattern `SsoEnforcementSwitch` uses for its own
  // still-locked case.
  const switchDisabled = !isAdmin || saving || config === null || !isActive;

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!isAdmin || saving) {
      return;
    }
    onSave({ baseUrl, spaceKey, rootPageId, apiToken });
  }

  return (
    <Stack gap="md">
      {config === null ? (
        <Text tone="muted">No Confluence export configured yet. Fill in the form below to connect a destination space.</Text>
      ) : (
        <WikiExportStatus config={config} />
      )}

      <form onSubmit={(e) => { void handleSubmit(e); }} noValidate>
        <Stack gap="md">
          <Field>
            <FieldLabel id="wiki-export-base-url-label">Base URL</FieldLabel>
            <Input
              id="wiki-export-base-url"
              aria-labelledby="wiki-export-base-url-label"
              type="url"
              required
              disabled={!isAdmin}
              value={baseUrl}
              onChange={(event) => { setBaseUrl(event.target.value); }}
            />
          </Field>
          <Field>
            <FieldLabel id="wiki-export-space-key-label">Space key</FieldLabel>
            <Input
              id="wiki-export-space-key"
              aria-labelledby="wiki-export-space-key-label"
              type="text"
              required
              disabled={!isAdmin}
              value={spaceKey}
              onChange={(event) => { setSpaceKey(event.target.value); }}
            />
          </Field>
          <Field>
            <FieldLabel id="wiki-export-root-page-id-label">Root page ID</FieldLabel>
            <Input
              id="wiki-export-root-page-id"
              aria-labelledby="wiki-export-root-page-id-label"
              type="text"
              required
              disabled={!isAdmin}
              value={rootPageId}
              onChange={(event) => { setRootPageId(event.target.value); }}
            />
          </Field>
          <Field>
            <FieldLabel id="wiki-export-api-token-label">API token</FieldLabel>
            <Input
              id="wiki-export-api-token"
              aria-labelledby="wiki-export-api-token-label"
              type="password"
              autoComplete="off"
              required={config === null}
              disabled={!isAdmin}
              placeholder={config ? "•••••••• (unchanged unless you enter a new one)" : undefined}
              value={apiToken}
              onChange={(event) => { setApiToken(event.target.value); }}
            />
          </Field>

          {saveError ? (
            <Alert tone="danger" role="alert">
              <Stack gap="2xs">
                <Text>{saveError}</Text>
                <Button type="button" intent="secondary" disabled={!isAdmin || saving} onClick={() => { onSave({ baseUrl, spaceKey, rootPageId, apiToken }); }}>
                  Retry
                </Button>
              </Stack>
            </Alert>
          ) : null}

          <Button type="submit" intent="primary" disabled={!isAdmin || saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </Stack>
      </form>

      {config !== null ? (
        <WikiExportPauseSwitch checked={isActive} disabled={switchDisabled} unlocked={isActive} disableError={disableError} onDisable={onDisable} />
      ) : null}
    </Stack>
  );
}

interface WikiExportStatusProps {
  config: ConfluenceExportConfigDto;
}

function WikiExportStatus({ config }: WikiExportStatusProps) {
  // Phase 6's own staleness badge (docs/plans/plan-complete-wiki.md) — the
  // SAME predicate the scheduler's own heartbeat/alerting story is
  // complementary to (see that phase's "Observability & rollback"): a
  // same-screen, pull-only signal, not a replacement for the push-side OTel
  // alerts.
  const needsAttention = confluenceExportNeedsAttention(config);

  return (
    <Stack gap="xs">
      {needsAttention ? (
        <Badge tone="danger" aria-label="Confluence export needs attention">
          Needs attention — export appears stalled
        </Badge>
      ) : null}
      <Field>
        <FieldLabel id="wiki-export-last-export-at-label">Last export</FieldLabel>
        <Text id="wiki-export-last-export-at" aria-labelledby="wiki-export-last-export-at-label">
          {config.lastExportAt === null ? "Never" : formatDateTime(config.lastExportAt)}
        </Text>
      </Field>
      <Field>
        <FieldLabel id="wiki-export-last-export-error-label">Last export error</FieldLabel>
        {config.lastExportError ? (
          <Alert tone="danger" role="note">
            <Text>{config.lastExportError}</Text>
          </Alert>
        ) : (
          <Text tone="muted" id="wiki-export-last-export-error" aria-labelledby="wiki-export-last-export-error-label">
            None
          </Text>
        )}
      </Field>
    </Stack>
  );
}

interface WikiExportPauseSwitchProps {
  checked: boolean;
  disabled: boolean;
  /** Whether the config is currently active — drives which explanation the
   *  hint shows next to the switch once it's locked (disabled again). */
  unlocked: boolean;
  /** A user-facing message describing the last failed disable, or `null` —
   *  scoped to this switch (not the save form's `saveError`) so its own
   *  "Retry" re-issues `onDisable`, never an unrelated save (bug fix). */
  disableError: string | null;
  onDisable: () => void;
}

/** "Export enabled" — a `ds-switch` mirroring `SsoEnforcementSwitch`'s own
 * shape/structure, but — unlike SSO's enforcement toggle, which flips freely
 * both ways — turning THIS switch off is destructive and hard to reverse:
 * `switchDisabled`'s own comment notes the only way back on is submitting
 * the form with a brand-new API token. Every other destructive admin action
 * in this package (e.g. ConnectorsPanel's "Clear quarantine") requires an
 * explicit confirm step before it mutates anything; this switch used to be
 * the one exception, calling `disableWikiConfluenceExportConfig` straight
 * from `onChange` with no confirmation at all (bug fix). The first click now
 * only arms a local, mutation-free confirm step (`armed`) — the switch's own
 * `checked` stays driven by `config.status`, so it does not visually flip
 * until `onDisable` actually succeeds — and only the "Confirm disable"
 * button below calls `onDisable`. Cancelling before that point never
 * touches the server, so there is no in-flight-mutation race here (contrast
 * `use-confirm-action.ts`'s `cancel`, which has to guard exactly that case
 * because its own confirm step already ran the mutation by the time Cancel
 * is reachable). */
function WikiExportPauseSwitch({ checked, disabled, unlocked, disableError, onDisable }: WikiExportPauseSwitchProps) {
  const [armed, setArmed] = useState(false);
  // `disabled` already folds in `saving` (see `switchDisabled` in
  // `WikiExportSettingsBody`), so once armed it doubles as "a disable
  // request for this config is in flight" — reused here to disable the
  // confirm/cancel pair and swap the button label while `onDisable` runs.
  const confirmDisabled = disabled;

  return (
    <Field>
      <FieldLabel id="wiki-export-enabled-label">Export enabled</FieldLabel>
      <Stack gap="2xs" align="start">
        <label className="inline-flex items-center gap-xs w-fit">
          <span className="relative inline-flex">
            <Switch
              id="wiki-export-enabled-switch"
              aria-labelledby="wiki-export-enabled-label"
              aria-describedby={!unlocked ? "wiki-export-enabled-hint" : undefined}
              checked={checked}
              state={checked ? "on" : undefined}
              disabled={disabled}
              onChange={() => {
                // Only reachable while `checked` is true (see this
                // component's header comment) — the switch renders
                // `disabled` in every other state, and disabled inputs never
                // fire a change event. Arms the confirm step below instead
                // of disabling immediately.
                setArmed(true);
              }}
            />
            <SwitchThumb state={checked ? "on" : undefined} className="absolute top-2xs left-2xs pointer-events-none" />
          </span>
          <Text>{checked ? "Enabled" : "Disabled"}</Text>
        </label>
        {armed && checked ? (
          <Stack gap="2xs" align="start">
            <Text tone="muted" role="alert">
              Disable Confluence export? You&rsquo;ll need to enter a new API token and save to re-enable it.
            </Text>
            <Stack gap="2xs" className="flex-row">
              <Button type="button" intent="primary" disabled={confirmDisabled} onClick={onDisable}>
                {confirmDisabled ? "Disabling…" : "Confirm disable"}
              </Button>
              <Button type="button" intent="ghost" disabled={confirmDisabled} onClick={() => { setArmed(false); }}>
                Cancel
              </Button>
            </Stack>
            {disableError ? (
              <Alert tone="danger" role="alert">
                <Stack gap="2xs">
                  <Text>{disableError}</Text>
                  <Button type="button" intent="secondary" disabled={confirmDisabled} onClick={onDisable}>
                    Retry
                  </Button>
                </Stack>
              </Alert>
            ) : null}
          </Stack>
        ) : null}
        {!unlocked ? (
          <FieldHint id="wiki-export-enabled-hint">Enter a new API token and save to re-enable exports.</FieldHint>
        ) : null}
      </Stack>
    </Field>
  );
}
