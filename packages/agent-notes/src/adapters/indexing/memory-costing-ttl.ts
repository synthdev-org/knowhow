// Bridges indexing's MemoryCostingResolver to the agent-notes TenantNoteSettings port (plan-agent-memory.md P4-7).
import type { MemoryCostingResolver } from "@knowhow/indexing";

import type { TenantNoteSettings } from "../../domain/ports.js";

export class MemoryCostingTtl implements TenantNoteSettings {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  constructor(private readonly resolver: Pick<MemoryCostingResolver, "resolve">) {}

  async defaultTtlDays(tenantId: string): Promise<number | undefined> {
    return (await this.resolver.resolve(tenantId)).defaultTtlDays ?? undefined;
  }

  async captureAllowed(tenantId: string): Promise<boolean> {
    try {
      return (await this.resolver.resolve(tenantId)).captureAllowed;
    } catch {
      return false;
    }
  }
}
