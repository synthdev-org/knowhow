// Secret protection ports (plan-project-onboarding.md Phase 7A), owned here (rule 3). Plain data only (rule 10) and async,
// so a network-backed key vault can replace the env-key adapters without changing a caller. Secrets are write-only:
// nothing in this module returns one to a transport.

export type SecretKind =
  | "github_app_private_key"
  | "github_app_client_secret"
  | "github_pat"
  | "confluence_api_token"
  | "slack_bot_token"
  | "github_issues_token";

/**
 * The kind a source type's per-source credential is sealed under (the AAD binds it). `project_source_secret` has no kind
 * column, so the kind of a stored row is always derived from `project_source.source` through this map.
 */
export const SOURCE_SECRET_KIND: Readonly<Record<string, SecretKind>> = {
  code: "github_pat",
  confluence: "confluence_api_token",
  slack: "slack_bot_token",
  github: "github_issues_token",
};

/** What a sealed value is bound to: opening it under any other context fails. */
export interface SecretContext {
  readonly tenantId: string;
  readonly recordId: string;
  readonly kind: SecretKind;
}

/** `keyId` names the key that sealed it, so rotation and a later move into a vault choose the opener per row. */
export interface SealedSecret {
  readonly keyId: string;
  /** base64 */
  readonly ciphertext: string;
}

export interface SecretProtector {
  seal(plaintext: string, context: SecretContext): Promise<SealedSecret>;
  /** Throws on a wrong context, an unknown `keyId` or a tampered value (fails closed). */
  open(sealed: SealedSecret, context: SecretContext): Promise<string>;
  /** The key `seal` uses now. */
  currentKeyId(): string;
}

/** The GitHub App credential a JWT is signed for. A vault can hold the key sign-only, so the key is never asked for. */
export interface AppKeyRef {
  readonly tenantId: string;
  readonly connectionId: string;
}

export interface AppJwtSigner {
  /** RS256 JWT over `claims`, signed with the private key of the app `ref` names. */
  sign(ref: AppKeyRef, claims: Readonly<Record<string, unknown>>): Promise<string>;
}

export interface SecretMetrics {
  /** A sealed secret could not be opened (bad key, wrong context, tampering); counted per kind, never with its content. */
  secretOpenFailed(kind: SecretKind): void;
}

export const NOOP_SECRET_METRICS: SecretMetrics = { secretOpenFailed: () => undefined };

/** Raised when a secret cannot be opened. Carries no secret and no ciphertext. */
export class SecretOpenError extends Error {
  constructor(readonly kind: SecretKind) {
    super(`a ${kind} secret could not be opened`);
    this.name = "SecretOpenError";
  }
}

/** One sealed value somewhere in this module's tables, addressed for `RewrapSecrets`. */
export interface SealedSecretRef {
  readonly kind: SecretKind;
  readonly recordId: string;
  readonly sealed: SealedSecret;
}

/** Driven port of `RewrapSecrets`: lists and replaces sealed values (one module, one data owner: implemented by this module's store). */
export interface SealedSecretStore {
  list(tenantId: string): Promise<readonly SealedSecretRef[]>;
  /** Replace only if the row still holds `previous` (a concurrent rewrite wins); returns whether it replaced. */
  replace(tenantId: string, ref: { kind: SecretKind; recordId: string }, previous: SealedSecret, next: SealedSecret): Promise<boolean>;
}
