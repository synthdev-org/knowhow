// accounts/app's thin authorize-then-delegate wrapper around indexing/'s
// EnrichmentLayerConfigAdmin port (docs/plans/plan-improve-code-indexing.md
// Phase 3). `manage, "EnrichmentLayerConfig"` is admin-only
// (domain/authorization.ts) — same shape as `manage ApiKey`/`manage
// WebhookContainer`. `tenantId` always comes from the resolved session, never
// a caller-supplied value, exactly like every other accounts/ use case
// (wiki-export-handlers.ts's own header comment: "No route here inspects
// `session.role` itself... no route ever accepts a caller-supplied
// `tenantId`").
//
// Rejects an all-omitted `{layer2Enabled, layer4Enabled}` input with
// {@link ValidationError} BEFORE touching the port — the transport layer's
// own Zod `.refine(...)` (contract.ts's `updateEnrichmentLayerConfigRequestSchema`)
// already rejects an empty PUT body at the wire boundary, but this use case
// enforces the same invariant independently (defense in depth, same
// "minimal domain validation before any port is touched" convention
// register-account.ts's own `validateInput` establishes) so a non-HTTP
// caller of this use case can't silently issue a no-op write either.
import type { EnrichmentLayerConfigAdmin, EnrichmentLayerConfigView } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { ValidationError } from "../domain/errors.js";
import type { Role } from "../domain/role.js";

export interface UpdateEnrichmentLayerConfigDeps {
  enrichmentLayerConfigAdmin: Pick<EnrichmentLayerConfigAdmin, "set">;
}

export interface UpdateEnrichmentLayerConfigInput {
  actingRole: Role;
  tenantId: string;
  source: string;
  layer2Enabled?: boolean;
  layer4Enabled?: boolean;
}

export class UpdateEnrichmentLayerConfig {
  constructor(private readonly deps: UpdateEnrichmentLayerConfigDeps) {}

  async execute(input: UpdateEnrichmentLayerConfigInput): Promise<EnrichmentLayerConfigView> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "EnrichmentLayerConfig");
    if (input.layer2Enabled === undefined && input.layer4Enabled === undefined) {
      throw new ValidationError("layer2Enabled", "at least one of layer2Enabled/layer4Enabled must be provided");
    }
    return this.deps.enrichmentLayerConfigAdmin.set(input.tenantId, input.source, {
      layer2Enabled: input.layer2Enabled,
      layer4Enabled: input.layer4Enabled,
    });
  }
}
