// GetIndexingActivity use case (spec-activity.md): tenant usability check + IndexingActivityReader.

import type { TenantResolver } from "@knowhow/tenancy";

import type { IndexingActivityCounts, IndexingActivityReader } from "../domain/ports.js";
import { assertTenantUsable } from "./tenant-usability.js";

export interface GetIndexingActivityDeps {
  tenantResolver: TenantResolver;
  reader: IndexingActivityReader;
}

export class GetIndexingActivity {
  constructor(private readonly deps: GetIndexingActivityDeps) {}

  async execute(tenantId: string, now: Date): Promise<IndexingActivityCounts> {
    await assertTenantUsable(this.deps.tenantResolver, tenantId, "get indexing activity");
    return this.deps.reader.countRecentChunks(tenantId, now);
  }
}
