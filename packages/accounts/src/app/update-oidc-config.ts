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
import type { MetricCounter } from "../domain/authentication-method.js";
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
  metrics?: {
    /** `knowhow.accounts.sso.enforcement_disabled{cause:"requested"|"config_changed"}`
     *  — `DisableOidc` adds `cause:"disabled"`. */
    enforcementDisabled?: MetricCounter;
  };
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
    if (input.clientSecret === undefined) await this.assertSecretCanBeKept(input);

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

    const saved = await this.deps.oidcConfigRepository.update({
      tenantId: input.tenantId,
      issuer,
      clientId: input.clientId,
      // null: the repository keeps whatever is stored when it writes, so this
      // save can never overwrite a secret.
      clientSecretCiphertext: input.clientSecret === undefined ? null : await this.secretCiphertext(input.tenantId, input.clientSecret),
      allowedEmailDomain,
      ssoEnforced: input.ssoEnforced,
    });
    // Password sign-in just opened again. A disabled row keeps its flag, so
    // only an active one was still enforcing.
    if (current?.status === "active" && current.ssoEnforced && !saved.ssoEnforced) {
      this.deps.metrics?.enforcementDisabled?.add(1, { cause: input.ssoEnforced === false ? "requested" : "config_changed" });
    }
    return saved;
  }

  private async assertSecretCanBeKept(input: UpdateOidcConfigInput): Promise<void> {
    const current = await this.deps.oidcConfigRepository.findByTenantId(input.tenantId);
    if (!current) {
      throw new OidcConfigNotFoundError(input.tenantId);
    }
    if (!sameIssuer(current.issuer, input.issuer) || current.clientId !== input.clientId) {
      throw new ValidationError("clientSecret", "required when the issuer or client id changes");
    }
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
        // eslint-disable-next-line no-console
        console.warn("accounts: stored OIDC client secret is unreadable, replacing it", { tenantId });
      }
    }
    return this.deps.clientSecretCipher.encrypt(secret);
  }
}
