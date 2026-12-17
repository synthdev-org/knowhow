// accounts/app's authorize -> validate-via-discovery -> delegate use case for
// creating a tenant's OIDC configuration (spec-sso.md R3/R4/R6). Same
// authorize-then-delegate SHAPE as create-webhook-container.ts, but unlike
// that file (a thin wrapper with zero logic of its own, delegating entirely
// to connectors/webhook's WebhookContainerAdmin), this use case owns real
// logic: R4's discovery-validation call happens here, since accounts/ is the
// one module that owns both `accounts.oidc_config` and the `OidcClient` port
// — there is no separate module to delegate to (plan-sso-delivery.md Phase 2
// "Why first" note: "no functional dependency" on any other module).

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { ClientSecretCipher } from "../domain/client-secret-cipher.js";
import { claimableEmailDomain } from "../domain/email-domain.js";
import { OidcDiscoveryError } from "../domain/errors.js";
import type { OidcClient } from "../domain/oidc-client.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { Role } from "../domain/role.js";

export interface ConfigureOidcDeps {
  oidcConfigRepository: Pick<OidcConfigRepository, "insert">;
  oidcClient: Pick<OidcClient, "discover">;
  clientSecretCipher: Pick<ClientSecretCipher, "encrypt">;
}

/** Mirrors spec-sso.md's own `NewOidcConfig` shape at the app-layer boundary
 *  (plaintext `clientSecret` in) — see `domain/oidc-config.ts`'s header
 *  comment for why the REPOSITORY-level type differs. */
export interface ConfigureOidcInput {
  actingRole: Role;
  tenantId: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedEmailDomain: string;
}

export class ConfigureOidc {
  constructor(private readonly deps: ConfigureOidcDeps) {}

  async execute(input: ConfigureOidcInput): Promise<OidcConfig> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OidcConfig");
    const allowedEmailDomain = claimableEmailDomain(input.allowedEmailDomain);

    // R4 — validate BEFORE writing anything; a discovery failure must never
    // silently save a broken/unreachable issuer.
    const discovery = await this.deps.oidcClient.discover(input.issuer);
    if (!discovery.ok) {
      throw new OidcDiscoveryError(input.issuer, discovery.reason);
    }

    return this.deps.oidcConfigRepository.insert({
      tenantId: input.tenantId,
      issuer: input.issuer,
      clientId: input.clientId,
      // Client secret handling (spec-sso.md Design Principle 6) — encrypted
      // HERE, in the app layer, mirroring how PasswordHasher.hash() is
      // always called from app/ (RegisterAccount/AcceptInvitation/
      // ResetPassword), never inside a repository adapter. The repository
      // never sees plaintext.
      clientSecretCiphertext: this.deps.clientSecretCipher.encrypt(input.clientSecret),
      allowedEmailDomain,
    });
  }
}
