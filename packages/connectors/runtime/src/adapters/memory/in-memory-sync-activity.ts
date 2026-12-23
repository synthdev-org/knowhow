import type {
  SyncActivityEntry,
  SyncActivityReader,
  SyncActivityRecorder,
  SyncRunStart,
} from "../../domain/sync-activity.js";

const DEFAULT_STALE_AFTER_MS = 30 * 60_000;
const MAX_ENTRIES = 2000;

interface Run {
  readonly start: SyncRunStart;
  pages: number;
  documentsDelivered: number;
  documentsFailed: number;
  /** Last sign of life (start, then each delivered page): staleness is measured from here, not from startedAt. */
  lastProgressMs: number;
}

/** Process-local registry (single-instance assumption, spec-activity.md). A leaked run
 *  (end never called) is dropped on read after `staleAfterMs`; the map is capped at 2000,
 *  evicting the oldest insertion. */
export class InMemorySyncActivity implements SyncActivityRecorder, SyncActivityReader {
  private readonly runs = new Map<string, Run>();

  constructor(
    private readonly idGenerator: () => string,
    private readonly staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
    private readonly clock: () => number = Date.now,
  ) {}

  begin(run: SyncRunStart): string {
    const id = this.idGenerator();
    this.runs.set(id, { start: run, pages: 0, documentsDelivered: 0, documentsFailed: 0, lastProgressMs: Date.parse(run.startedAt) });
    if (this.runs.size > MAX_ENTRIES) {
      const oldest = this.runs.keys().next().value;
      if (oldest !== undefined) this.runs.delete(oldest);
    }
    return id;
  }

  pageDelivered(runId: string): void {
    const run = this.runs.get(runId);
    if (run) {
      run.pages += 1;
      run.lastProgressMs = this.clock();
    }
  }

  documentProcessed(runId: string, outcome: "delivered" | "failed"): void {
    const run = this.runs.get(runId);
    if (run) {
      if (outcome === "delivered") run.documentsDelivered += 1;
      else run.documentsFailed += 1;
      run.lastProgressMs = this.clock();
    }
  }

  end(runId: string): void {
    this.runs.delete(runId);
  }

  listInFlight(tenantId: string, now: Date): SyncActivityEntry[] {
    const out: SyncActivityEntry[] = [];
    for (const [id, { start, pages, documentsDelivered, documentsFailed, lastProgressMs }] of this.runs) {
      if (now.getTime() - lastProgressMs > this.staleAfterMs) {
        this.runs.delete(id);
        continue;
      }
      if (start.tenantId !== tenantId) continue;
      out.push({
        connectorInstance: start.connectorInstance,
        containerKey: start.containerKey,
        source: start.source,
        mode: start.mode,
        cadence: start.cadence,
        startedAt: start.startedAt,
        pagesDeliveredThisRun: pages,
        documentsDelivered,
        documentsFailed,
        lastProgressAt: new Date(lastProgressMs).toISOString(),
      });
    }
    return out.sort(
      (a, b) =>
        a.startedAt.localeCompare(b.startedAt) ||
        a.connectorInstance.localeCompare(b.connectorInstance) ||
        a.containerKey.localeCompare(b.containerKey),
    );
  }
}
