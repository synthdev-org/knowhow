// The per-container indexing policy screen (docs/plans/plan-container-indexing-
// policy.md Phase 4). Owns fetch/mutation state; `IndexingPolicyPanel` (sibling)
// owns every render decision. Same split and D12 convention as
// `EnrichmentSettingsScreen`: a failed mutation surfaces inline and is NEVER
// auto-retried; the user re-issues it. The connector-health fetch only feeds
// key suggestions, so its failure degrades to "no suggestions", not an error.
import { useCallback, useEffect, useState } from "react";

import type { SessionResponse } from "@knowhow/accounts/http-contract";

import {
  deleteIndexingPolicy,
  getConnectorHealth,
  getIndexingDefault,
  getIndexingPolicies,
  getSession,
  setIndexingDefault,
  setIndexingPolicy,
  type ApiClientDeps,
  type IndexingPolicyDto,
  type StampedContainerDto,
} from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error.js";
import { IndexingPolicyPanel, type PolicyPatch } from "./IndexingPolicyPanel";

/** Mirrors EnrichmentSettingsScreen's toast duration (tests never wait on it). */
const TOAST_DURATION_MS = 5_000;

export interface IndexingPolicyScreenProps {
  apiDeps?: ApiClientDeps;
}

export function IndexingPolicyScreen({ apiDeps = {} }: IndexingPolicyScreenProps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [policies, setPolicies] = useState<IndexingPolicyDto[]>([]);
  const [stamped, setStamped] = useState<StampedContainerDto[]>([]);
  const [stampedTruncated, setStampedTruncated] = useState(false);
  const [unstamped, setUnstamped] = useState<Record<string, number>>({});
  const [defaultOn, setDefaultOn] = useState(true);
  const [healthKeys, setHealthKeys] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // Re-stamping runs inside the request under a time budget; true = the last write did not finish it.
  const [stampsIncomplete, setStampsIncomplete] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [sessionResponse, policyResponse, defaultResponse, healthKeyList] = await Promise.all([
        getSession(apiDeps),
        getIndexingPolicies(apiDeps),
        getIndexingDefault(apiDeps),
        getConnectorHealth(apiDeps).then(
          (r) => r.connectorHealth.map((h) => h.containerKey),
          () => [] as string[],
        ),
      ]);
      setSession(sessionResponse);
      setPolicies(policyResponse.policies);
      setStamped(policyResponse.stampedContainers);
      setStampedTruncated(policyResponse.stampedContainersTruncated === true);
      setUnstamped(policyResponse.unstampedDocumentCounts);
      setDefaultOn(defaultResponse.llmEnrichmentDefault);
      setHealthKeys(healthKeyList);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a stable test-only seam (see EnrichmentSettingsScreen).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /**
   * Re-reads policies + counts after a successful write so matchedDocumentCount, stampedContainers,
   * unstamped counts and the no-match warning never go stale. Silent (no skeleton); a failed refresh keeps
   * the locally patched list. Only the read is retried-by-refresh, never a mutation (D12).
   */
  const refresh = useCallback(async () => {
    try {
      const r = await getIndexingPolicies(apiDeps);
      setPolicies(r.policies);
      setStamped(r.stampedContainers);
      setStampedTruncated(r.stampedContainersTruncated === true);
      setUnstamped(r.unstampedDocumentCounts);
    } catch {
      // keep what we have
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), TOAST_DURATION_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  async function run(action: () => Promise<string>): Promise<void> {
    setSaving(true);
    setSaveError(null);
    try {
      setToast(await action());
    } catch (cause) {
      setSaveError(describeApiError(cause));
    } finally {
      setSaving(false);
    }
  }

  const savedMessage = (what: string, stampsPending: boolean) => {
    setStampsIncomplete(stampsPending);
    return stampsPending ? `${what} saved. Re-stamping is incomplete: save again to continue.` : `${what} saved.`;
  };

  /**
   * Upserts one row (add, or any toggle). `patch` carries ONLY the field(s) the user changed: the
   * server merges, so an omitted field keeps its stored value (sending a stale copy of the others
   * could overwrite a concurrent edit).
   */
  const handleSave = (source: string, containerKey: string, patch: PolicyPatch) =>
    run(async () => {
      const response = await setIndexingPolicy({ source, containerKey, ...patch }, apiDeps);
      setPolicies((prev) => {
        const rest = prev.filter((p) => !(p.source === source && p.containerKey === (response.policy?.containerKey ?? containerKey.trim())));
        return (response.policy ? [...rest, response.policy] : rest).sort(byKey);
      });
      await refresh();
      return savedMessage("Policy", response.stampsPending);
    });

  const handleRemove = (source: string, containerKey: string) =>
    run(async () => {
      const response = await deleteIndexingPolicy(source, containerKey, apiDeps);
      setPolicies((prev) => prev.filter((p) => !(p.source === source && p.containerKey === containerKey)));
      setStampsIncomplete(response.stampsPending);
      await refresh();
      return response.stampsPending ? "Policy removed. Re-stamping is incomplete: remove or save again to continue." : "Policy removed.";
    });

  const handleDefault = (checked: boolean) =>
    run(async () => {
      const response = await setIndexingDefault(checked, apiDeps);
      setDefaultOn(response.llmEnrichmentDefault);
      await refresh();
      return savedMessage("Default", response.stampsPending === true);
    });

  return (
    <IndexingPolicyPanel
      loading={loading}
      error={loadError}
      onRetry={() => load()}
      isAdmin={session?.role === "admin"}
      policies={policies}
      stampedContainers={stamped}
      stampedTruncated={stampedTruncated}
      unstampedDocumentCounts={unstamped}
      healthContainerKeys={healthKeys}
      tenantDefaultOn={defaultOn}
      saving={saving}
      saveError={saveError}
      stampsIncomplete={stampsIncomplete}
      toast={toast}
      onSave={handleSave}
      onRemove={handleRemove}
      onToggleDefault={handleDefault}
    />
  );
}

function byKey(a: IndexingPolicyDto, b: IndexingPolicyDto): number {
  return a.source === b.source ? a.containerKey.localeCompare(b.containerKey) : a.source.localeCompare(b.source);
}
