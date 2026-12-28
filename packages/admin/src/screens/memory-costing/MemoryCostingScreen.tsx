// Memory costing screen (plan-agent-memory.md Phase 4, P4-9): fetches the viewer's session (role), the tenant's costing
// settings and the read-only spend figures, and owns save state. Same Screen/Panel split as EnrichmentSettingsScreen; D12 (no
// mutation is ever auto-retried) applies: a failed save surfaces inline and nothing resubmits.
import { useCallback, useEffect, useState } from "react";

import type { SessionResponse } from "@knowhow/accounts/http-contract";

import {
  getMemoryCosting,
  getMemoryCostingSpend,
  getSession,
  updateMemoryCosting,
  type ApiClientDeps,
  type MemoryCostingDto,
  type MemoryCostingSpendResponse,
  type UpdateMemoryCostingRequest,
} from "../../api/client";
import { describeApiError } from "../../lib/describe-api-error.js";
import type { Nullable } from "../../lib/nullable.js";
import { useAutoDismiss } from "../../lib/use-auto-dismiss.js";
import { MemoryCostingPanel } from "./MemoryCostingPanel";

/** Mirrors EnrichmentSettingsScreen's toast duration (tests never wait it out). */
const TOAST_DURATION_MS = 5_000;

export interface MemoryCostingScreenProps {
  apiDeps?: ApiClientDeps;
}

function describeSaveError(cause: unknown): string {
  return describeApiError(cause, {
    describeStatus: (status, body) => {
      if (status !== 400) return undefined;
      if (body?.field === "defaultTtlDays") return "Note expiry is not enabled on this server, so a default note lifetime cannot be set.";
      return body?.field ? `The value for "${body.field}" is not valid.` : undefined;
    },
  });
}

export function MemoryCostingScreen({ apiDeps = {} }: MemoryCostingScreenProps) {
  const [session, setSession] = useState<Nullable<SessionResponse>>(null);
  const [config, setConfig] = useState<Nullable<MemoryCostingDto>>(null);
  const [spend, setSpend] = useState<Nullable<MemoryCostingSpendResponse["spend"]>>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [sessionResponse, configResponse, spendResponse] = await Promise.all([getSession(apiDeps), getMemoryCosting(apiDeps), getMemoryCostingSpend(apiDeps)]);
      setSession(sessionResponse);
      setConfig(configResponse.memoryCosting);
      setSpend(spendResponse.spend);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam, stable for the component's lifetime (same justification as every screen).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useAutoDismiss(toast, setToast, TOAST_DURATION_MS);

  async function handleSave(patch: UpdateMemoryCostingRequest): Promise<void> {
    setSaving(true);
    setSaveError(null);
    try {
      const response = await updateMemoryCosting(patch, apiDeps);
      setConfig(response.memoryCosting);
      setToast("Memory costing settings saved.");
    } catch (cause) {
      setSaveError(describeSaveError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <MemoryCostingPanel
      loading={loading}
      error={loadError}
      onRetry={() => {
        void load();
      }}
      config={config}
      spend={spend}
      isAdmin={session?.role === "admin"}
      saving={saving}
      saveError={saveError}
      onSave={(patch) => {
        void handleSave(patch);
      }}
      toast={toast}
    />
  );
}
