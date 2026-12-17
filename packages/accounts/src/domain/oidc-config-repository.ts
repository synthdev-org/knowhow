// Driven port (architecture rule 3 — owned by domain, implemented by
// adapters/postgres). Sole owner of `accounts.oidc_config` reads/writes
// (architecture rule 11). Mirrors `user-repository.ts`'s split from
// `user.ts` — this file holds only the port + its record-shaped inputs, not
// the `OidcConfig` value object itself.
//
// See `oidc-config.ts`'s header comment for why the insert/update inputs
// below carry `clientSecretCiphertext: Buffer` rather than the spec's
// illustrative plaintext `clientSecret: string` — the app layer (mirroring
// `PasswordHasher`'s existing usage) calls `ClientSecretCipher.encrypt()`
// before ever reaching this port.

import type { OidcConfig } from "./oidc-config.js";

/** Repository-level insert input — `accounts/app`'s `ConfigureOidc` builds
 *  this from its own plaintext `ConfigureOidcInput`. */
export interface NewOidcConfigRecord {
  tenantId: string;
  issuer: string;
  clientId: string;
  clientSecretCiphertext: Buffer;
  allowedEmailDomain: string;
}

/** Repository-level update input — full replacement of every mutable field
 *  this phase exposes (mirrors `WebhookContainerAdmin.update`'s full-
 *  replacement contract, not a partial patch). Deliberately does NOT include
 *  `ssoEnforced` — Phase 4 adds R11's guarded toggle together with the
 *  ability to actually change it; this phase's `UpdateOidcConfig` never
 *  writes it. */
export interface UpdateOidcConfigRecord {
  tenantId: string;
  issuer: string;
  clientId: string;
  /** `null` keeps the stored secret; the update is then refused unless the
   *  stored issuer and client id still equal the ones given. */
  clientSecretCiphertext: Buffer | null;
  allowedEmailDomain: string;
  /**
   * R11 (Phase 4) — omitted (`undefined`) leaves the stored value UNCHANGED
   * (a deliberate exception to this record's otherwise full-replacement
   * contract, so a Phase 2/3-era caller that knows nothing about this field
   * keeps working byte-for-byte); pass explicitly to toggle it. The guard
   * itself (`ssoEnforced: true` requires `hasBeenUsedSuccessfully` already
   * `true`) is rejected typed by `UpdateOidcConfig` (app/); the adapter also
   * enforces it atomically, storing `false` if a concurrent save cleared it.
   */
  ssoEnforced?: boolean;
}

export interface OidcConfigRepository {
  /**
   * Throws {@link OidcConfigAlreadyExistsError} (accounts/domain/errors.ts)
   * or {@link OidcDomainTakenError} when another tenant holds the domain;
   * on the `tenant_id` unique-violation (`accounts.oidc_config.tenant_id` is
   * `UNIQUE` — R3) — the ADAPTER detects the raw Postgres unique-violation
   * and throws this typed error, callers never see a raw pg error
   * (architecture rule 12).
   */
  insert(input: NewOidcConfigRecord): Promise<OidcConfig>;

  /**
   * Full replacement of `issuer`/`clientId`/`clientSecretCiphertext`/
   * `allowedEmailDomain` for the tenant's one row, and re-enables it. A new
   * issuer, client id, secret or domain (compared ignoring case), or a re-enable, clears `hasBeenUsedSuccessfully` and
   * `ssoEnforced`. The secret counts as new unless `clientSecretCiphertext` is
   * byte-identical to the stored one. Throws {@link OidcDomainTakenError} when another tenant
   * holds the domain, and
   * {@link OidcConfigNotFoundError} if the tenant has no config yet (`update`
   * never creates one — that is `insert`'s job, per R3's "update the
   * existing one instead" acceptance criterion).
   */
  update(input: UpdateOidcConfigRecord): Promise<OidcConfig & { wasEnforced: boolean }>;

  /**
   * Sets `status = 'disabled'` for the tenant's row. Throws
   * {@link OidcConfigNotFoundError} if the tenant has no config yet — unlike
   * `WebhookContainerAdmin.disable` (per-id, idempotent across repeat
   * disables of the SAME row), there is exactly one row per tenant here, so
   * "no row to disable" is the one case this method cannot treat as a
   * silent no-op; disabling an already-disabled row still succeeds
   * idempotently (the same `UPDATE` simply reaffirms `status='disabled'`).
   * Returns whether THIS call lifted enforcement, as `update`'s `wasEnforced`
   * reports the state its own write replaced: concurrent saves count once.
   */
  disable(tenantId: string): Promise<boolean>;

  findByTenantId(tenantId: string): Promise<OidcConfig | null>;

  /**
   * R7 — genuinely tenant-context-free bootstrapping resolution (an email's
   * domain is all `ResolveLoginMethod` has before any tenant is known;
   * `accounts.resolve_oidc_config_by_domain`). Returns only an `active` row:
   * at most one tenant holds an active claim on a domain.
   */
  findByAllowedDomain(domain: string): Promise<OidcConfig | null>;

  /**
   * R11's precondition flag — flips `hasBeenUsedSuccessfully` to `true`.
   * Called once, as a side effect of `CompleteOidcLogin`'s FIRST success for
   * a tenant (idempotent: a repeat call on an already-`true` row is a safe
   * no-op). Also a no-op unless the row still holds the issuer, client id,
   * secret ciphertext and domain (any case) in `exchangedWith`.
   */
  markUsedSuccessfully(tenantId: string, exchangedWith: { issuer: string; clientId: string; allowedEmailDomain: string; clientSecretCiphertext: Buffer }): Promise<void>;

  /**
   * The ONE deliberate exception to "no read path ever returns the secret"
   * (R5): `OidcAuthenticationMethod` (Phase 4) needs the ciphertext to
   * decrypt-and-replay it to the token endpoint on every code exchange. This
   * is a narrow, secret-carrying method — never part of the `OidcConfig`
   * value object, never returned by `GetOidcConfig`/`ConfigureOidc`/
   * `UpdateOidcConfig`'s read-DTOs (R5 governs those specifically), consumed
   * ONLY by the login flow's own internal port.
   */
  findClientSecretCiphertext(tenantId: string): Promise<Buffer | null>;
}
