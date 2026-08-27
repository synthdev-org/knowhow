// accounts/app's thin authorize-then-delegate wrapper around wiki/'s
// ConfluenceExportConfigAdmin.create port (docs/plans/plan-complete-wiki.md
// Phase 4; spec-accounts.md's amendment, Decision log #26). Mirrors
// create-webhook-container.ts's identical shape exactly — no new
// authorization or validation logic lives here, wiki/'s own
// CreateConfluenceExportConfig already holds all write-time validation, per
// that class's own header comment.

import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigAdmin,
} from "@knowhow/wiki";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface CreateWikiConfluenceExportConfigDeps {
  confluenceExportConfigAdmin: ConfluenceExportConfigAdmin;
}

export interface CreateWikiConfluenceExportConfigInput {
  actingRole: Role;
  tenantId: string;
  baseUrl: string;
  spaceKey: string;
  rootPageId: string;
  /** Plaintext, passed straight through (wiki/'s own port owns encryption —
   *  see `ConfluenceExportConfigAdmin.create`'s own doc comment). */
  apiToken: string;
}

export class CreateWikiConfluenceExportConfig {
  constructor(private readonly deps: CreateWikiConfluenceExportConfigDeps) {}

  async execute(input: CreateWikiConfluenceExportConfigInput): Promise<ConfluenceExportConfig> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WikiConfluenceExportConfig");
    return this.deps.confluenceExportConfigAdmin.create({
      tenantId: input.tenantId,
      baseUrl: input.baseUrl,
      spaceKey: input.spaceKey,
      rootPageId: input.rootPageId,
      apiToken: input.apiToken,
    });
  }
}
