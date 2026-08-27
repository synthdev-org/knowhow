// docs/specs/spec-sso.md "Domain model" — plain data only, no HTTP/framework/
// DB types (architecture rule 4). Mirrors `domain/user.ts`'s split: this file
// holds the value object(s), a sibling `oidc-config-repository.ts` holds the
// driven port (same convention as `user.ts` + `user-repository.ts`).
//
// Client secret handling (spec-sso.md "Client secret handling" / Design
// Principle 6): `OidcConfig` below NEVER carries the secret in any form —
// not plaintext, not ciphertext. This is a stronger, structural version of
// requirement R5 ("no read-path DTO can hold the secret"): since the type
// itself has no field capable of holding it, EVERY use case that returns an
// `OidcConfig` (configure/update/disable/read) automatically satisfies R5 by
// construction, not by an implementer remembering to omit a field.
//
// This is a deliberate, flagged translation of the spec's own domain-model
// snippet, not a literal copy: the spec's illustrative `NewOidcConfig`
// interface carries `clientSecret: string` (plaintext) with a comment that
// it is "encrypted by the adapter before storage." This codebase's own
// established pattern for exactly this shape (see `PasswordHasher` +
// `RegisterAccount`/`AcceptInvitation`/`ResetPassword`) is that the APP
// LAYER calls the crypto port and only the already-transformed value
// (`passwordHash`, here `clientSecretCiphertext`) crosses into the
// repository port — the repository itself never touches plaintext or the
// cipher. Following that established convention: the app-layer input types
// (`ConfigureOidcInput`/`UpdateOidcConfigInput` in `accounts/app`) carry the
// spec's plaintext `clientSecret: string` field exactly as specced; the
// REPOSITORY-level input types (`NewOidcConfigRecord`/`UpdateOidcConfigRecord`
// in `oidc-config-repository.ts`) carry `clientSecretCiphertext: Buffer`
// instead — the same translation `NewUser.passwordHash` already makes for
// the password case. No behavior or security property changes; only which
// layer is named as doing the encrypting.

/**
 * A tenant's single active-or-disabled OIDC configuration
 * (`UNIQUE(tenant_id)` — spec-sso.md Design Principle 3, R3). Never carries
 * the client secret in any form — see this file's header comment.
 */
export interface OidcConfig {
  id: string;
  tenantId: string;
  /** OIDC issuer URL; discovery doc at `{issuer}/.well-known/openid-configuration`. */
  issuer: string;
  clientId: string;
  /** JIT-provisioning gate (Design Principle 4) — admin-configured, not inferred. */
  allowedEmailDomain: string;
  /** R11's guarded toggle — Phase 4 adds the guard itself; this phase only
   *  carries the field through reads (Phase 2 never sets it `true`, since no
   *  use case in this phase writes it). */
  ssoEnforced: boolean;
  status: "active" | "disabled";
  /** R11's precondition flag — flips `true` as a side effect of
   *  `CompleteOidcLogin`'s first success (Phase 4). Always `false` through
   *  everything this phase builds. */
  hasBeenUsedSuccessfully: boolean;
  createdAt: string;
  updatedAt: string;
}
