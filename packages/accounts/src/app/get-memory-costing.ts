// Authorize-then-delegate read of the tenant's shared-memory costing settings (plan-agent-memory.md Phase 4,
// spec-shared-memory.md P4-D1). `read MemoryCosting` is granted to both roles; tenantId comes from the session only.
import type { MemoryCostingAdmin, MemoryCostingView } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetMemoryCostingInput {
  actingRole: Role;
  tenantId: string;
}

export class GetMemoryCosting {
  constructor(private readonly deps: { memoryCostingAdmin: Pick<MemoryCostingAdmin, "get"> }) {}

  async execute(input: GetMemoryCostingInput): Promise<MemoryCostingView> {
    assertCan(defineAbilityFor(input.actingRole), "read", "MemoryCosting");
    return await this.deps.memoryCostingAdmin.get(input.tenantId);
  }
}
