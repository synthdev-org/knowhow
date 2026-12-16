// accounts/app's thin authorize-then-delegate wrapper for disabling a
// tenant's OIDC configuration (spec-sso.md R6, R13). Same authorize-then-
// delegate SHAPE as disable-webhook-container.ts, but delegates to a port
// this module owns directly (`OidcConfigRepository`) rather than another
// module's port — no naming-collision rename needed (unlike
// DisableAccountWebhookContainer/DisableWebhookContainer).

import type { MetricCounter } from "../domain/authentication-method.js";
import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { Role } from "../domain/role.js";

export interface DisableOidcDeps {
  oidcConfigRepository: Pick<OidcConfigRepository, "disable" | "findByTenantId">;
  metrics?: {
    /** `knowhow.accounts.sso.enforcement_disabled{cause:"disabled"}`. */
    enforcementDisabled?: MetricCounter;
  };
}

export interface DisableOidcInput {
  actingRole: Role;
  tenantId: string;
}

export class DisableOidc {
  constructor(private readonly deps: DisableOidcDeps) {}

  async execute(input: DisableOidcInput): Promise<void> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OidcConfig");
    const current = await this.deps.oidcConfigRepository.findByTenantId(input.tenantId);
    await this.deps.oidcConfigRepository.disable(input.tenantId);
    if (current?.status === "active" && current.ssoEnforced) {
      this.deps.metrics?.enforcementDisabled?.add(1, { cause: "disabled" });
    }
  }
}
