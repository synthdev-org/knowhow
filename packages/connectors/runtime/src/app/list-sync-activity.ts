import type { SyncActivityEntry, SyncActivityReader } from "../domain/sync-activity.js";

/** Read use case over the in-flight sync registry; tenant comes from the caller's session. */
export class ListSyncActivity {
  constructor(private readonly reader: SyncActivityReader) {}

  execute(tenantId: string, now: Date): SyncActivityEntry[] {
    return this.reader.listInFlight(tenantId, now);
  }
}
