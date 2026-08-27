// Shared per-section async-load state machine (code-review finding).
// LlmUsageScreen's five load* callbacks (loadTotalCost, loadSummary,
// loadCallSiteBreakdown, loadProviderModelBreakdown, loadEntries) each
// hand-rolled the same request-id-guard/loading/error skeleton — a request
// generation ref bumped before each fetch, re-checked before committing
// state, so a stale in-flight response (e.g. a slow "Next page" request that
// lost a race to a newer filter/range change, or a Retry click) can never
// overwrite state a newer request already produced. Mirrors
// use-confirm-action.ts's own precedent: extract the state machine, leave
// what each caller DOES with a successful result (which setters to call) to
// the caller via `onSuccess`, since that part is never actually shared.
import { useCallback, useRef, useState, type DependencyList } from "react";

import { describeApiError } from "./describe-api-error.js";

export interface AsyncSection<Args extends unknown[]> {
  loading: boolean;
  error: string | null;
  /** Runs `fetcher(...args)`, committing via `onSuccess` only if no newer
   *  run of this same section has started since (the request-generation
   *  guard) — synchronous throws inside `fetcher` (e.g. a bug in
   *  post-fetch derivation logic) are caught exactly like a fetch failure. */
  run: (...args: Args) => Promise<void>;
}

export function useAsyncSection<Args extends unknown[], T>(
  fetcher: (...args: Args) => Promise<T>,
  onSuccess: (data: T) => void,
  deps: DependencyList,
): AsyncSection<Args> {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const run = useCallback(
    async (...args: Args) => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setError(null);
      try {
        const data = await fetcher(...args);
        if (requestId !== requestIdRef.current) {
          return;
        }
        onSuccess(data);
      } catch (cause) {
        if (requestId !== requestIdRef.current) {
          return;
        }
        setError(describeApiError(cause));
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
      // `fetcher`/`onSuccess` are fresh closures every render (they close
      // over whatever range/filters state the caller currently has) — `run`
      // is deliberately re-memoized only on the caller-supplied `deps`, the
      // same "apiDeps is a stable, render-independent seam" convention every
      // load* callback already used before this extraction (mirrors
      // DashboardScreen's identical justification).
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    deps,
  );

  return { loading, error, run };
}
