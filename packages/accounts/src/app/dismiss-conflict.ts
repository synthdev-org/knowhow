// accounts/app's thin authorize-then-delegate wrapper around indexing/'s
// ConflictAdmin.dismissConflict port (spec-reconciliation.md decision 7's
// `DismissConflict` management-plane write). Mirrors
// create-webhook-container.ts's exact shape: `assertCan` before touching any
// port, no new validation/authorization logic lives here —
// `indexing/adapters/postgres/pg-conflict-admin.ts`'s `dismissConflict`
// already holds the disposition/status gating (rejects a row that isn't
// `disposition = 'unresolved'`/`status = 'active'`, throwing
// `ConflictAlreadyResolvedError` — mapped to a 409 at the HTTP boundary,
// adapters/http/conflict-handlers.ts).

import type { ConflictAdmin } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface DismissConflictDeps {
  conflictAdmin: ConflictAdmin;
}

export interface DismissConflictInput {
  actingRole: Role;
  tenantId: string;
  conflictId: string;
  note: string;
}

export class DismissConflict {
  constructor(private readonly deps: DismissConflictDeps) {}

  async execute(input: DismissConflictInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "dismiss", "FactConflict");
    return this.deps.conflictAdmin.dismissConflict({
      tenantId: input.tenantId,
      conflictId: input.conflictId,
      note: input.note,
    });
  }
}
