// The presentational half of the enrichment settings screen split (mirrors
// SsoSettingsPanel.tsx's own {loading, error, onRetry} prop shape/skeleton/
// danger-alert pattern almost exactly, and WikiExportSettingsPanel.tsx's own
// `FieldHint`/pause-switch-with-immediate-mutation convention — docs/plans/
// plan-improve-code-indexing.md Phase 4): `EnrichmentSettingsScreen` (sibling
// file) owns fetch/mutation state (loading/error, the save-in-flight/
// save-error/toast triple), this file owns every render decision from plain
// props alone — loading, error+retry, and the two `source = "code"`
// enrichment-layer switches with their explanatory hints and Default/Custom
// badges.
//
// Admin-only gating (same mechanism `SsoSettingsPanel`/`WikiExportSettingsPanel`
// already use): a `member`-role viewer (granted `read EnrichmentLayerConfig`
// server-side) sees the current configuration, but both switches render
// `disabled` rather than being hidden — `manage EnrichmentLayerConfig`'s
// admin-only server-side CASL gate is the actual enforcement boundary; this
// is defense-in-depth only.
//
// Unlike `SsoSettingsPanel`'s "Require SSO" switch (permanently inert until a
// later phase) or `WikiExportSettingsPanel`'s pause switch (one-way, off
// only), both switches here mirror `WikiExportPauseSwitch`'s "toggling calls
// a mutation directly" shape in both directions — there is no separate form/
// save button, since a boolean toggle IS the whole control; `onToggleLayer2`/
// `onToggleLayer4` fire on every change, on or off.
import { Alert, Badge, Button, Field, FieldHint, FieldLabel, Heading, Skeleton, Stack, Switch, SwitchThumb, Text, Toast, ToastTitle } from "@knowhow/ui";

import type { EnrichmentLayerConfigDto } from "../../api/client";

export interface EnrichmentSettingsPanelProps {
  /** True while the initial (or a retried) fetch is in flight. */
  loading: boolean;
  /** A user-facing message describing the last failed fetch, or `null`. */
  error: string | null;
  onRetry: () => void;
  /** The tenant's current `source = "code"` enrichment-layer configuration —
   *  `null` only until the first successful fetch resolves (unlike
   *  `SsoSettingsPanel`'s `oidcConfig`, `GET /enrichment-config` always
   *  resolves to a real value, falling back to the source-type default when
   *  no override row exists; there is no "never configured" empty state
   *  here). */
  config: EnrichmentLayerConfigDto | null;
  /** Whether the logged-in session may mutate this tenant's enrichment
   *  config — resolved by `EnrichmentSettingsScreen` from `GET /session`,
   *  same mechanism `SsoSettingsScreen`/`WikiExportSettingsScreen` use. */
  isAdmin: boolean;
  /** True while a toggle's mutation is in flight. */
  saving: boolean;
  /** A user-facing message describing the last failed toggle, or `null`. */
  saveError: string | null;
  onToggleLayer2: (checked: boolean) => void;
  onToggleLayer4: (checked: boolean) => void;
  /** A success message to show as a toast, or `null`. */
  toast: string | null;
}

/** Renders the full `/admin/indexing` screen body from props alone. */
export function EnrichmentSettingsPanel({ loading, error, onRetry, config, isAdmin, saving, saveError, onToggleLayer2, onToggleLayer4, toast }: EnrichmentSettingsPanelProps) {
  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Indexing features
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label="Loading enrichment settings">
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

      {!loading && !error && config ? (
        <EnrichmentSettingsBody config={config} isAdmin={isAdmin} saving={saving} saveError={saveError} onToggleLayer2={onToggleLayer2} onToggleLayer4={onToggleLayer4} />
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

interface EnrichmentSettingsBodyProps {
  config: EnrichmentLayerConfigDto;
  isAdmin: boolean;
  saving: boolean;
  saveError: string | null;
  onToggleLayer2: (checked: boolean) => void;
  onToggleLayer4: (checked: boolean) => void;
}

function EnrichmentSettingsBody({ config, isAdmin, saving, saveError, onToggleLayer2, onToggleLayer4 }: EnrichmentSettingsBodyProps) {
  const switchDisabled = !isAdmin || saving;

  return (
    <Stack gap="md">
      {saveError ? (
        <Alert tone="danger" role="alert">
          <Text>{saveError}</Text>
        </Alert>
      ) : null}

      <EnrichmentLayerSwitch
        id="enrichment-layer2"
        label="Extract detailed facts from code (propositions)"
        hint="Breaks each code chunk into individual factual statements for more precise search. Off by default for code — in this system's own measurements, this was the single largest driver of indexing LLM cost, and mostly surfaced string literals and messages rather than useful code facts. Turning it on will noticeably increase LLM usage for every code file indexed."
        checked={config.layer2Enabled}
        isDefault={config.layer2IsDefault}
        disabled={switchDisabled}
        onChange={onToggleLayer2}
      />

      <EnrichmentLayerSwitch
        id="enrichment-layer4"
        label="Build a code entity/relationship graph (GraphRAG)"
        hint="Builds a code entity/relationship graph using real static analysis (parsing, not an LLM) for supported languages — free and deterministic. TypeScript/JavaScript, PHP, Go, and Python also get cross-file call resolution; other supported languages get file-local analysis only. Unsupported languages fall back to the older LLM-based extraction if you turn this on for them. Applies the next time a file is re-indexed — it does not re-process files already in the graph."
        checked={config.layer4Enabled}
        isDefault={config.layer4IsDefault}
        disabled={switchDisabled}
        onChange={onToggleLayer4}
      />
    </Stack>
  );
}

interface EnrichmentLayerSwitchProps {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  /** Drives the "Default" vs. "Custom" badge — true when no per-tenant
   *  override row exists for this layer, so the shown value is the
   *  source-type default (`defaultEnrichmentLayerConfig`, `@knowhow/indexing`),
   *  not a previously-saved admin choice. */
  isDefault: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}

function EnrichmentLayerSwitch({ id, label, hint, checked, isDefault, disabled, onChange }: EnrichmentLayerSwitchProps) {
  const labelId = `${id}-label`;
  const hintId = `${id}-hint`;
  return (
    <Field>
      <Stack gap="2xs" align="start">
        <div className="flex items-center gap-xs">
          <FieldLabel id={labelId}>{label}</FieldLabel>
          <Badge tone={isDefault ? "neutral" : "success"}>{isDefault ? "Default" : "Custom"}</Badge>
        </div>
        <label className="inline-flex items-center gap-xs w-fit">
          <span className="relative inline-flex">
            <Switch
              id={`${id}-switch`}
              aria-labelledby={labelId}
              aria-describedby={hintId}
              checked={checked}
              state={checked ? "on" : undefined}
              disabled={disabled}
              onChange={(event) => onChange(event.target.checked)}
            />
            <SwitchThumb state={checked ? "on" : undefined} className="absolute top-2xs left-2xs pointer-events-none" />
          </span>
          <Text>{checked ? "Enabled" : "Disabled"}</Text>
        </label>
        <FieldHint id={hintId}>{hint}</FieldHint>
      </Stack>
    </Field>
  );
}
