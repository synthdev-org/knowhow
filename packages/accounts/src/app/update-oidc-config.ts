// accounts/app's authorize -> validate-via-discovery -> delegate use case for
// UPDATING a tenant's existing OIDC configuration (spec-sso.md R3/R4/R6) —
// full replacement of every mutable field this phase exposes, same
// full-replacement contract update-webhook-container.ts's own header comment
// documents for `WebhookContainerAdmin.update` ("this wrapper passes the
// caller's input straight through without merging against the current
// row"). See configure-oidc.ts's header comment for why this use case (not
// a thin wrapper) owns the R4 discovery-validation call directly.
//
// Phase 4 (plan-sso-delivery.md) adds R11's actual guard: `ssoEnforced: true`
// is rejected typed unless `hasBeenUsedSuccessfully` is already `true` for
// that tenant's config. `ssoEnforced` on the input is OPTIONAL — omitted
// leaves the stored value unchanged (see `UpdateOidcConfigRecord.ssoEnforced`'s
// own doc comment), so a Phase 2/3-era caller that sends only the four
// original fields keeps working byte-for-byte; a caller that wants to toggle
// enforcement passes it explicitly.

import { canonicalizeIssuer } from "@knowhow/net-guards";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { ClientSecretCipher } from "../domain/client-secret-cipher.js";
import { claimableEmailDomain } from "../domain/email-domain.js";
import { OidcConfigNotFoundError, OidcDiscoveryError, SsoEnforcementNotAllowedError, ValidationError } from "../domain/errors.js";
import type { OidcClient } from "../domain/oidc-client.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { Role } from "../domain/role.js";

export interface UpdateOidcConfigDeps {
  oidcConfigRepository: Pick<OidcConfigRepository, "update" | "findByTenantId" | "findClientSecretCiphertext">;
  oidcClient: Pick<OidcClient, "discover">;
  clientSecretCipher: Pick<ClientSecretCipher, "encrypt" | "decrypt">;
}

export interface UpdateOidcConfigInput {
  actingRole: Role;
  tenantId: string;
  issuer: string;
  clientId: string;
  /** Omit to keep the stored secret; refused if the issuer or client id changes. */
  clientSecret?: string;
  allowedEmailDomain: string;
  /** R11 — omit to leave the stored value unchanged; pass `true` to enable
   *  enforcement (rejected unless `hasBeenUsedSuccessfully` is already
   *  `true`) or `false` to disable it (always allowed). */
  ssoEnforced?: boolean;
}

function sameIssuer(a: string, b: string): boolean {
  return canonicalizeIssuer(a) === canonicalizeIssuer(b);
}

export class UpdateOidcConfig {
  constructor(private readonly deps: UpdateOidcConfigDeps) {}

  async execute(input: UpdateOidcConfigInput): Promise<OidcConfig> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OidcConfig");
    const allowedEmailDomain = claimableEmailDomain(input.allowedEmailDomain);

    // R11 — checked BEFORE the discovery call (and before any write), so a
    // rejected enforcement attempt never triggers an unnecessary outbound
    // request or a partial write.
    if (input.ssoEnforced === true) {
      const current = await this.deps.oidcConfigRepository.findByTenantId(input.tenantId);
      if (!current || !current.hasBeenUsedSuccessfully) {
        throw new SsoEnforcementNotAllowedError(input.tenantId);
      }
    }

    // Checked before discovery and any write. A kept secret is only ever sent
    // to the provider and client it was typed for.
    const kept = input.clientSecret === undefined ? await this.keptCiphertext(input) : undefined;

    // R4 — re-validated on every update, not just at initial configuration:
    // an admin may be pointing the tenant at a different issuer entirely.
    const discovery = await this.deps.oidcClient.discover(input.issuer);
    if (!discovery.ok) {
      throw new OidcDiscoveryError(input.issuer, discovery.reason);
    }

    // Linked identities match the stored issuer string exactly, so another
    // spelling of the same provider keeps the old one.
    const current = await this.deps.oidcConfigRepository.findByTenantId(input.tenantId);
    const issuer = current && sameIssuer(current.issuer, input.issuer) ? current.issuer : input.issuer;

    return this.deps.oidcConfigRepository.update({
      tenantId: input.tenantId,
      issuer,
      clientId: input.clientId,
      clientSecretCiphertext: kept ?? (await this.secretCiphertext(input.tenantId, input.clientSecret!)),
      allowedEmailDomain,
      ssoEnforced: input.ssoEnforced,
    });
  }

  private async keptCiphertext(input: UpdateOidcConfigInput): Promise<Buffer> {
    // Ciphertext first: a save landing between the two reads then shows up in
    // `current`, instead of pairing the new secret with the old provider.
    const stored = await this.deps.oidcConfigRepository.findClientSecretCiphertext(input.tenantId);
    const current = await this.deps.oidcConfigRepository.findByTenantId(input.tenantId);
    if (!current) {
      throw new OidcConfigNotFoundError(input.tenantId);
    }
    if (!stored || !sameIssuer(current.issuer, input.issuer) || current.clientId !== input.clientId) {
      throw new ValidationError("clientSecret", "required when the issuer or client id changes");
    }
    return stored;
  }

  /** The stored ciphertext if the secret is unchanged (the repository then keeps
   *  "tested" and enforcement), else a new encryption. */
  private async secretCiphertext(tenantId: string, secret: string): Promise<Buffer> {
    const stored = await this.deps.oidcConfigRepository.findClientSecretCiphertext(tenantId);
    if (stored) {
      try {
        if (this.deps.clientSecretCipher.decrypt(stored) === secret) return stored;
      } catch {
        // Unreadable (e.g. a replaced key): saving must still repair it, as a new secret.
      }
    }
    return this.deps.clientSecretCipher.encrypt(secret);
  }
}
