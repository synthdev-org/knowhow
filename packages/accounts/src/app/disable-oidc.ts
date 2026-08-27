// accounts/app's thin authorize-then-delegate wrapper for disabling a
// tenant's OIDC configuration (spec-sso.md R6, R13). Same authorize-then-
// delegate SHAPE as disable-webhook-container.ts, but delegates to a port
// this module owns directly (`OidcConfigRepository`) rather than another
// module's port — no naming-collision rename needed (unlike
// DisableAccountWebhookContainer/DisableWebhookContainer).

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { Role } from "../domain/role.js";

export interface DisableOidcDeps {
  oidcConfigRepository: Pick<OidcConfigRepository, "disable">;
}

export interface DisableOidcInput {
  actingRole: Role;
  tenantId: string;
}

export class DisableOidc {
  constructor(private readonly deps: DisableOidcDeps) {}

  async execute(input: DisableOidcInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OidcConfig");
    return this.deps.oidcConfigRepository.disable(input.tenantId);
  }
}
