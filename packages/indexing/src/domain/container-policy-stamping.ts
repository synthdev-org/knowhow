// Bounded-batch stamping of `documents.llm_enrichment` after a policy write
// (plan-container-indexing-policy.md Phase 1, A3). The policy row is already
// committed before this runs, so new ingests are protected (ingest-time monotone
// guards) while older rows catch up. This runs SYNCHRONOUSLY in the caller's
// request, not in the background, under a wall-clock budget (review pass 3 #2). Pure orchestration over a narrow store; each `stampBatch` call is
// its own short transaction in the adapter.

export interface DocumentStampStore {
  /** Stamps up to `limit` not-yet-matching documents; returns how many it changed. */
  stampBatch(req: { tenantId: string; source: string; containerKey: string; llmEnrichment: boolean; limit: number }): Promise<number>;
}

export const DEFAULT_STAMP_BATCH_SIZE = 5000;
/** Wall-clock budget for the whole synchronous loop, so a huge tenant cannot time out the HTTP request. */
export const DEFAULT_STAMP_BUDGET_MS = 8000;

export interface StampBudget {
  budgetMs: number;
  /** Injectable clock (tests); defaults to Date.now. */
  now?: () => number;
}

/**
 * Runs `runBatch(limit)` until a batch comes back short (nothing left). A thrown batch, or the
 * wall-clock budget being spent after a full batch, ends the loop with `stampsPending: true` —
 * already-stamped rows stay stamped, and re-running (re-saving the same policy) resumes because each
 * batch is idempotent and only touches rows not yet matching.
 */
export async function runStampBatches(
  runBatch: (limit: number) => Promise<number>,
  batchSize: number = DEFAULT_STAMP_BATCH_SIZE,
  onError: (error: unknown) => void = () => { /* noop */ },
  budget: StampBudget = { budgetMs: DEFAULT_STAMP_BUDGET_MS },
): Promise<{ stampsPending: boolean }> {
  const now = budget.now ?? Date.now;
  const start = now();
  try {
    for (;;) {
      if ((await runBatch(batchSize)) < batchSize) {
        return { stampsPending: false };
      }
      if (now() - start >= budget.budgetMs) {
        return { stampsPending: true };
      }
    }
  } catch (error) {
    onError(error);
    return { stampsPending: true };
  }
}

export function stampDocumentsInBatches(
  store: DocumentStampStore,
  req: { tenantId: string; source: string; containerKey: string; llmEnrichment: boolean },
  batchSize: number = DEFAULT_STAMP_BATCH_SIZE,
  onError: (error: unknown) => void = () => undefined,
  budget?: StampBudget,
): Promise<{ stampsPending: boolean }> {
  return runStampBatches((limit) => store.stampBatch({ ...req, limit }), batchSize, onError, budget);
}
