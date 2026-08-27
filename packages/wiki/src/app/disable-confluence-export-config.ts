// DisableConfluenceExportConfig — implements `ConfluenceExportConfigAdmin
// .disable`. No field validation (there is nothing to validate — the input
// is just a tenantId); the only domain rule is the
// `ConfluenceExportConfigNotFoundError` mapping for a tenant with no config
// row, which `ConfluenceExportConfigStore.disable` itself throws (that
// port's own doc comment) — this class adds no logic of its own beyond
// delegating.

import type { ConfluenceExportConfigStore, DisableConfluenceExportConfigInput } from "../domain/confluence-export-config.js";

export interface DisableConfluenceExportConfigDeps {
  confluenceExportConfigStore: Pick<ConfluenceExportConfigStore, "disable">;
}

export class DisableConfluenceExportConfig {
  constructor(private readonly deps: DisableConfluenceExportConfigDeps) {}

  async execute(input: DisableConfluenceExportConfigInput): Promise<void> {
    await this.deps.confluenceExportConfigStore.disable(input.tenantId);
  }
}
