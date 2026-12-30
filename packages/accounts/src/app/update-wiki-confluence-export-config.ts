// accounts/app's thin authorize-then-delegate wrapper around wiki/'s
// ConfluenceExportConfigAdmin.update port. Same pattern as
// create-wiki-confluence-export-config.ts. `ConfluenceExportConfigAdmin
// .update` takes a full replacement of baseUrl/spaceKey/rootPageId — this
// wrapper passes the caller's input straight through without merging
// against the current row (mirrors update-webhook-container.ts's identical
// "a future transport layer is responsible for reading-then-patching if it
// wants PATCH semantics" note).

import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigAdmin,
} from "@knowhow/wiki";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface UpdateWikiConfluenceExportConfigDeps {
  confluenceExportConfigAdmin: ConfluenceExportConfigAdmin;
}

export interface UpdateWikiConfluenceExportConfigInput {
  actingRole: Role;
  tenantId: string;
  baseUrl: string;
  spaceKey: string;
  rootPageId: string;
  /** Same omitted-means-unchanged / `clearApiToken`-means-clear-and-disable
   *  / explicit-value-means-rotate convention as `ConfluenceExportConfigAdmin
   *  .update`'s own `UpdateConfluenceExportConfigInput` (`@knowhow/wiki`) —
   *  see that port's own doc comment for the full three-way reasoning. */
  apiToken?: string;
  clearApiToken?: boolean;
}

export class UpdateWikiConfluenceExportConfig {
  constructor(private readonly deps: UpdateWikiConfluenceExportConfigDeps) {}

  async execute(input: UpdateWikiConfluenceExportConfigInput): Promise<ConfluenceExportConfig> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "WikiConfluenceExportConfig");
    return await this.deps.confluenceExportConfigAdmin.update({
      tenantId: input.tenantId,
      baseUrl: input.baseUrl,
      spaceKey: input.spaceKey,
      rootPageId: input.rootPageId,
      apiToken: input.apiToken,
      clearApiToken: input.clearApiToken,
    });
  }
}
