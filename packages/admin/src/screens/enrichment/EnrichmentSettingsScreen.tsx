// The enrichment settings screen (docs/plans/plan-improve-code-indexing.md
// Phase 4): on mount fetches `GET /session` (to learn the viewer's own role
// — the admin-only switches render disabled for a `member`-role viewer, same
// mechanism `SsoSettingsScreen`/`WikiExportSettingsScreen` already use) and
// `GET /enrichment-config?source=code` (the tenant's current `code`
// enrichment-layer configuration — unlike `oidcConfig`/wiki's `config`, this
// always resolves to a real value, falling back to the source-type default
// when no override row exists yet; see `EnrichmentSettingsPanel`'s own header
// comment). Toggling either switch calls `PUT /enrichment-config` with only
// that layer's field (Phase 3's partial-update contract) and, on success,
// refreshes the panel's switch/badge state in place from the response, no
// full reload.
//
// Split per `SsoSettingsScreen`/`SsoSettingsPanel`'s own precedent: this file
// owns `useEffect`/fetch/mutation state (loading/error, save-in-flight/
// save-error, the success toast) and delegates every render decision to
// `EnrichmentSettingsPanel` (sibling file), the presentation piece.
//
// D12 (no mutation is ever auto-retried, mirrors SsoSettingsScreen/
// WikiExportSettingsScreen's own header comment) applies here too: a failed
// toggle surfaces inline via `saveError`; nothing resubmits on its own.
import { useCallback, useEffect, useState } from "react";

import type { SessionResponse } from "@knowhow/accounts/http-contract";

import { getEnrichmentLayerConfig, getSession, updateEnrichmentLayerConfig, type ApiClientDeps, type EnrichmentLayerConfigDto } from "../../api/client";
import { EnrichmentSettingsPanel } from "./EnrichmentSettingsPanel";

import { describeApiError } from "../../lib/describe-api-error.js";

/** How long a success toast stays visible before auto-dismissing — mirrors
 * SsoSettingsScreen/WikiExportSettingsScreen's own `TOAST_DURATION_MS`
 * (rule-testing.md: no sleep-based waits — tests only assert the toast
 * appears, never wait for it to disappear). */
const TOAST_DURATION_MS = 5_000;

/** This plan only ships a UI control for `code` (docs/plans/plan-improve-
 * code-indexing.md Scope: "A toggle UI for sources other than `code`" is
 * explicitly out of scope) — the schema/port support any `source` value,
 * but this screen is hardcoded to it. */
const SOURCE = "code";

export interface EnrichmentSettingsScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function EnrichmentSettingsScreen({ apiDeps = {} }: EnrichmentSettingsScreenProps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [config, setConfig] = useState<EnrichmentLayerConfigDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [sessionResponse, configResponse] = await Promise.all([getSession(apiDeps), getEnrichmentLayerConfig(SOURCE, apiDeps)]);
      setSession(sessionResponse);
      setConfig(configResponse.enrichmentLayerConfig);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see SsoSettingsScreen's identical
    // justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (toast === null) {
      return;
    }
    const timer = setTimeout(() => { setToast(null); }, TOAST_DURATION_MS);
    return () => { clearTimeout(timer); };
  }, [toast]);

  const isAdmin = session?.role === "admin";

  async function handleToggle(field: "layer2Enabled" | "layer4Enabled", checked: boolean): Promise<void> {
    setSaving(true);
    setSaveError(null);
    try {
      const response = await updateEnrichmentLayerConfig({ source: SOURCE, [field]: checked }, apiDeps);
      setConfig(response.enrichmentLayerConfig);
      setToast("Indexing settings saved.");
    } catch (cause) {
      setSaveError(describeApiError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <EnrichmentSettingsPanel
      loading={loading}
      error={loadError}
      onRetry={() => { void load(); }}
      config={config}
      isAdmin={isAdmin}
      saving={saving}
      saveError={saveError}
      onToggleLayer2={(checked) => { void handleToggle("layer2Enabled", checked); }}
      onToggleLayer4={(checked) => { void handleToggle("layer4Enabled", checked); }}
      toast={toast}
    />
  );
}
