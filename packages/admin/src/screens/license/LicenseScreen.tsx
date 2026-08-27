// The license status screen (spec-licensing.md's "UX requirements",
// plan-deliver-licensing.md Phase 4): on mount fetches
// `GET /api/accounts/license` and renders exactly one of `valid` / `warning`
// / `disabled` (§ "one valid/warning/disabled state machine"). Available to
// both admin and member roles — unlike Members/API keys, nothing here is
// gated on `session.role`.
//
// Split per plan §8.6's named seam: this file is the data-fetching piece —
// it owns the `useEffect`/fetch-state wiring only (loading/error/success
// state, `getLicenseStatus`, retry) — and delegates every render decision to
// `LicenseStatusPanel` (sibling file), the presentation piece.
import { useCallback, useEffect, useState } from "react";

import {
  getLicenseStatus,
  type ApiClientDeps,
  type LicenseStatusResponse,
} from "../../api/client";
import { LicenseStatusPanel } from "./LicenseStatusPanel";

import { describeApiError } from "../../lib/describe-api-error.js";

/** Maps a rejected api-client call to the message this screen renders — same
 * §3.6-style status rows the members/api-keys screens establish. */
export interface LicenseScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function LicenseScreen({ apiDeps = {} }: LicenseScreenProps) {
  const [status, setStatus] = useState<LicenseStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await getLicenseStatus(apiDeps);
      setStatus(response);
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

  return <LicenseStatusPanel loading={loading} error={loadError} status={status} onRetry={() => load()} />;
}
