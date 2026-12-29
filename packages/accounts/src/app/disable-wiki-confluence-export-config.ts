// accounts/app's thin authorize-then-delegate wrapper around wiki/'s
// ConfluenceExportConfigAdmin.disable port. Same pattern as
// create-wiki-confluence-export-config.ts. Idempotent, per
// `ConfluenceExportConfigAdmin.disable`'s own doc comment — this wrapper
// adds no retry/idempotency logic of its own because the port already
// provides it.

import type { ConfluenceExportConfigAdmin } from "@knowhow/wiki";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface DisableWikiConfluenceExportConfigDeps {
  confluenceExportConfigAdmin: ConfluenceExportConfigAdmin;
}

export interface DisableWikiConfluenceExportConfigInput {
  actingRole: Role;
  tenantId: string;
}

export class DisableWikiConfluenceExportConfig {
  constructor(private readonly deps: DisableWikiConfluenceExportConfigDeps) {}

  async execute(input: DisableWikiConfluenceExportConfigInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WikiConfluenceExportConfig");
    return await this.deps.confluenceExportConfigAdmin.disable({ tenantId: input.tenantId });
  }
}
