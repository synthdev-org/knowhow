// accounts/app's thin authorize-then-delegate wrapper around indexing/'s
// EnrichmentLayerConfigAdmin port (docs/plans/plan-improve-code-indexing.md
// Phase 3). Mirrors get-connector-health.ts's exact shape: `read,
// "EnrichmentLayerConfig"` is granted to BOTH roles unconditionally
// (domain/authorization.ts) — an admin's Layer 2/4 toggle choice is
// visibility, not a mutation, same openness as `read ConnectorHealth`/`read
// TenantSettings`. `tenantId` always comes from the resolved session, never a
// caller-supplied value (this module's own convention — see
// update-enrichment-layer-config.ts's identical note).

import type { EnrichmentLayerConfigAdmin, EnrichmentLayerConfigView } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetEnrichmentLayerConfigDeps {
  enrichmentLayerConfigAdmin: Pick<EnrichmentLayerConfigAdmin, "get">;
}

export interface GetEnrichmentLayerConfigInput {
  actingRole: Role;
  tenantId: string;
  source: string;
}

export class GetEnrichmentLayerConfig {
  constructor(private readonly deps: GetEnrichmentLayerConfigDeps) {}

  async execute(input: GetEnrichmentLayerConfigInput): Promise<EnrichmentLayerConfigView> {
    assertCan(defineAbilityFor(input.actingRole), "read", "EnrichmentLayerConfig");
    return this.deps.enrichmentLayerConfigAdmin.get(input.tenantId, input.source);
  }
}
