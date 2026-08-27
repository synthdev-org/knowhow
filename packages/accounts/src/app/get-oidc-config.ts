// accounts/app's thin authorize-then-delegate read use case for a tenant's
// OIDC configuration (spec-sso.md R5, R6). `read OidcConfig` is granted to
// any active member (authorization.ts), not just admins — same visibility-
// tier split as `read TenantSettings`/`read ConnectorHealth`.
//
// R5 ("the client secret is never returned by any read path") holds here
// structurally, not by convention: `OidcConfig` (domain/oidc-config.ts) has
// no field capable of holding the secret in any form — see that file's
// header comment.

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { Role } from "../domain/role.js";

export interface GetOidcConfigDeps {
  oidcConfigRepository: Pick<OidcConfigRepository, "findByTenantId">;
}

export interface GetOidcConfigInput {
  actingRole: Role;
  tenantId: string;
}

export class GetOidcConfig {
  constructor(private readonly deps: GetOidcConfigDeps) {}

  /** `null` when the tenant has never configured OIDC (spec-sso.md UX
   *  "Empty/first-use" — not an error). */
  async execute(input: GetOidcConfigInput): Promise<OidcConfig | null> {
    assertCan(defineAbilityFor(input.actingRole), "read", "OidcConfig");
    return this.deps.oidcConfigRepository.findByTenantId(input.tenantId);
  }
}
