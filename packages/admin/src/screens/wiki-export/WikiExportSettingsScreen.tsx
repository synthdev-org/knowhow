// The wiki Confluence export settings screen (docs/plans/plan-complete-
// wiki.md Phase 4, "closest existing UI precedent is packages/admin's SSO
// settings panel"): on mount fetches `GET /session` only (to learn the
// viewer's own role — the admin-only form/switch controls render disabled
// for a `member`-role viewer, same mechanism `SsoSettingsScreen`/
// `MembersScreen`/`ConnectorsScreen` already use). A save creates (`POST
// /wiki/confluence-export-config`) or replaces (`PUT
// /wiki/confluence-export-config`) the tenant's configuration depending on
// whether this screen already knows about one — and on success refreshes
// the panel's status/last-export display in place from the response, no
// full reload.
//
// Unlike `SsoSettingsScreen`, there is NO `GET /wiki/confluence-export-config`
// route in Phase 4's landed backend (`packages/accounts/src/adapters/http/
// wiki-export-handlers.ts` only exposes create/update/disable — see that
// file and `docs/plans/plan-complete-wiki.md` Phase 4's own file list). So
// `config` below starts `null` on every mount, even when the tenant already
// has one configured from an earlier session — it becomes non-null only
// once THIS session successfully creates or updates it. A save while
// `config` is still `null` is always a create; every save after that is an
// update. This is a real, intentional consequence of Phase 4's backend
// scope, not an oversight in this screen — the closest parallel is `Sso
// SettingsScreen`'s own `oidcConfig === null ? create : update` branch,
// except SSO's `null` also means "fetched and confirmed nothing exists,"
// while this screen's `null` only ever means "not created THIS session yet."
//
// Split per `SsoSettingsScreen`/`SsoSettingsPanel`'s own precedent: this
// file owns `useEffect`/fetch/mutation state (loading/error, save-in-flight/
// save-error, the success toast) and delegates every render decision to
// `WikiExportSettingsPanel` (sibling file), the presentation piece.
//
// D12 (no mutation is ever auto-retried, mirrors SsoSettingsScreen's own
// header comment) applies here too: a failed save/disable surfaces inline
// with an explicit "Retry" action that re-issues the same request — nothing
// resubmits on its own.
import { useCallback, useEffect, useState } from "react";

import type { SessionResponse } from "@knowhow/accounts/http-contract";

import {
  createWikiConfluenceExportConfig,
  disableWikiConfluenceExportConfig,
  getSession,
  updateWikiConfluenceExportConfig,
  type ApiClientDeps,
  type ConfluenceExportConfigDto,
} from "../../api/client";
import { WikiExportSettingsPanel, type WikiExportConfigFormInput } from "./WikiExportSettingsPanel";

import { describeApiError as describeApiErrorDefault } from "../../lib/describe-api-error.js";

/** How long a success toast stays visible before auto-dismissing — mirrors
 * SsoSettingsScreen/ConflictsScreen/ConnectorsScreen's own `TOAST_DURATION_MS`
 * (rule-testing.md: no sleep-based waits — tests only assert the toast
 * appears, never wait for it to disappear). */
const TOAST_DURATION_MS = 5_000;

/** This screen's own status-code copy layered on the shared
 * `describeApiError`, same pattern `SsoSettingsScreen`'s own 400/409
 * overrides use. */
const STATUS_MESSAGES = new Map<string, string>([
  ["404:not_found", "No Confluence export configuration exists for this tenant yet."],
  ["409:already_exists", "This tenant already has a Confluence export configuration. Reload the page to see the latest version."],
]);

function describeApiError(cause: unknown): string {
  return describeApiErrorDefault(cause, {
    describeStatus: (status, body) => {
      const key = `${status}:${body?.error ?? ""}`;
      if (key === "400:validation_failed") {
        return body?.field ? `Check the "${body.field}" field and try again.` : "Check the form for errors and try again.";
      }
      return STATUS_MESSAGES.get(key);
    },
  });
}

export interface WikiExportSettingsScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function WikiExportSettingsScreen({ apiDeps = {} }: WikiExportSettingsScreenProps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [config, setConfig] = useState<ConfluenceExportConfigDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Kept separate from `saveError` (bug fix): `handleSave` and `handleDisable`
  // are two different mutations against two different endpoints, so a failed
  // disable must never surface in the same alert as a failed save — that
  // alert's own "Retry" button (WikiExportSettingsPanel) re-issues `onSave`,
  // which would silently fire an unrelated (and, with a blank apiToken, no-op)
  // update instead of retrying the disable the admin actually asked for.
  const [disableError, setDisableError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const sessionResponse = await getSession(apiDeps);
      setSession(sessionResponse);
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

  async function handleSave(input: WikiExportConfigFormInput): Promise<void> {
    setSaving(true);
    setSaveError(null);
    try {
      // No config known yet this session -> create; one is already known ->
      // a full replacement (contract.ts: PUT carries every field; a blank
      // `apiToken` means "leave unchanged" — see updateWikiConfluenceExportConfig's
      // own doc comment).
      const response =
        config === null
          ? await createWikiConfluenceExportConfig({ baseUrl: input.baseUrl, spaceKey: input.spaceKey, rootPageId: input.rootPageId, apiToken: input.apiToken }, apiDeps)
          : await updateWikiConfluenceExportConfig(
              {
                baseUrl: input.baseUrl,
                spaceKey: input.spaceKey,
                rootPageId: input.rootPageId,
                apiToken: input.apiToken === "" ? undefined : input.apiToken,
              },
              apiDeps,
            );
      setConfig(response.confluenceExportConfig);
      setToast("Confluence export settings saved.");
    } catch (cause) {
      setSaveError(describeApiError(cause));
    } finally {
      setSaving(false);
    }
  }

  async function handleDisable(): Promise<void> {
    setSaving(true);
    setDisableError(null);
    try {
      await disableWikiConfluenceExportConfig(apiDeps);
      // `disable` returns no body (204) — reflect the pause locally rather
      // than refetching (there is nothing to refetch from; see this file's
      // header comment).
      setConfig((current) => (current === null ? current : { ...current, status: "disabled" }));
      setToast("Confluence export disabled.");
    } catch (cause) {
      setDisableError(describeApiError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <WikiExportSettingsPanel
      loading={loading}
      error={loadError}
      onRetry={() => { void load(); }}
      config={config}
      isAdmin={isAdmin}
      saving={saving}
      saveError={saveError}
      onSave={(i) => { void handleSave(i); }}
      disableError={disableError}
      onDisable={() => { void handleDisable(); }}
      toast={toast}
    />
  );
}
