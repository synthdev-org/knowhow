// accounts/app's thin authorize-then-delegate wrapper around indexing/'s
// ConflictAdmin.revertResolution port (spec-reconciliation.md decision 7's
// `RevertResolution` management-plane write). Mirrors
// create-webhook-container.ts's exact shape: `assertCan` before touching any
// port, no new validation/authorization logic lives here —
// `indexing/adapters/postgres/pg-conflict-admin.ts`'s `revertResolution`
// already holds the disposition/status gating (rejects a row that isn't
// `disposition IN ('supersede', 'split_scope')`/`status = 'active'`,
// throwing `ConflictAlreadyResolvedError` — mapped to a 409 at the HTTP
// boundary, adapters/http/conflict-handlers.ts).

import type { ConflictAdmin } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RevertResolutionDeps {
  conflictAdmin: ConflictAdmin;
}

export interface RevertResolutionInput {
  actingRole: Role;
  tenantId: string;
  conflictId: string;
  note: string;
}

export class RevertResolution {
  constructor(private readonly deps: RevertResolutionDeps) {}

  async execute(input: RevertResolutionInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "revert", "FactConflict");
    return await this.deps.conflictAdmin.revertResolution({
      tenantId: input.tenantId,
      conflictId: input.conflictId,
      note: input.note,
    });
  }
}
