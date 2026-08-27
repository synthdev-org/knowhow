// accounts/app's thin authorize-then-delegate wrapper around indexing/'s
// ConflictAdmin.listConflicts port (spec-reconciliation.md decision 7's
// `ListConflicts` management-plane read). Mirrors get-license-status.ts's
// exact shape: `actingRole`/`tenantId` input, `assertCan` before touching
// any port. `read FactConflict` is granted to BOTH roles unconditionally
// (domain/authorization.ts) — visibility, not a management action, same
// openness as `GetLicenseStatus`.

import type { ConflictAdmin, ConflictDisposition, ConflictStatus, ConflictSummary } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface ListConflictsDeps {
  conflictAdmin: ConflictAdmin;
}

export interface ListConflictsInput {
  actingRole: Role;
  tenantId: string;
  disposition?: ConflictDisposition;
  status?: ConflictStatus;
  limit: number;
  cursor?: string;
}

export interface ListConflictsResult {
  items: ConflictSummary[];
  nextCursor?: string;
}

export class ListConflicts {
  constructor(private readonly deps: ListConflictsDeps) {}

  async execute(input: ListConflictsInput): Promise<ListConflictsResult> {
    assertCan(defineAbilityFor(input.actingRole), "read", "FactConflict");
    return this.deps.conflictAdmin.listConflicts({
      tenantId: input.tenantId,
      disposition: input.disposition,
      status: input.status,
      limit: input.limit,
      cursor: input.cursor,
    });
  }
}
