// Authentication-method seam for human login: a domain-owned port plus the
// password implementation. Plain data only (architecture rule 3/4) — no
// HTTP/DB/framework types, no adapter logic. SSO is not part of this
// repository (enterprise-only plugin; see docs/specs/spec-accounts.md).

import type { PasswordHasher } from "./password-hasher.js";
import type { User } from "./user.js";
import type { UserRepository } from "./user-repository.js";

/** Discriminant for {@link AuthCredential}/{@link AuthenticationMethod}. */
export type AuthMethodKind = "password";

/** The credential union `accounts/app` dispatches on by `.kind`. */
export interface AuthCredential {
  kind: "password";
  email: string;
  password: string;
}

/** The outcome union every {@link AuthenticationMethod} implementation returns. */
export type AuthOutcome = { ok: true; user: User } | { ok: false; reason: "unauthenticated" }; // unknown/suspended/wrong password/null passwordHash

/** Minimal structural counter shape — NOT a direct `@opentelemetry/api`
 *  import, which would be a vendor-SDK reference inside domain/
 *  (architecture rule 2/4). The composition root's real OTel `Counter`
 *  satisfies this structurally. */
export interface MetricCounter {
  add(value: number, attributes?: Record<string, string>): void;
}

/** The one method of an OTel `Histogram` the accounts code records with (same structural-typing reason as `MetricCounter`). */
export interface MetricHistogram {
  record(value: number, attributes?: Record<string, string>): void;
}

/** One port per credential kind; `accounts/app` dispatches by `credential.kind`. */
export interface AuthenticationMethod<K extends AuthMethodKind> {
  readonly kind: K;
  /** `onCandidate` fires once an active, password-bearing user row is found, before the (slow) verify, so callers can overlap other work with it. */
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  authenticate(credential: Extract<AuthCredential, { kind: K }>, onCandidate?: (user: User) => void): Promise<AuthOutcome>;
}

export interface PasswordAuthenticationMethodDeps {
  userRepository: UserRepository;
  passwordHasher: PasswordHasher;
}

const UNAUTHENTICATED: AuthOutcome = { ok: false, reason: "unauthenticated" };

// Fixed input for the timing-equalization dummy hash below. The plaintext's
// value is irrelevant (the verify result is discarded); it only needs to be
// a constant so the cached hash is computed once per instance.
const DUMMY_PASSWORD = "knowhow-login-timing-equalization-dummy";

/**
 * find-user -> dummy-verify-and-reject (missing/suspended, no timing oracle)
 * -> real-verify-and-reject (wrong password) -> ok. Session minting is NOT
 * this class's concern — the use case calls `mintSession` after `{ok: true}`.
 */
export class PasswordAuthenticationMethod implements AuthenticationMethod<"password"> {
  readonly kind = "password" as const;

  /** Lazily computed, cached dummy hash — see {@link burnDummyVerify}. */
  private dummyHash: string | undefined;

  constructor(private readonly deps: PasswordAuthenticationMethodDeps) {}

  /**
   * Pays the same `PasswordHasher.verify` cost the found-active-user path
   * pays, against a cached dummy hash, and discards the result. Without
   * this, a missing/suspended account would reject ~instantly while a wrong
   * password paid a full argon2id verify — a timing oracle leaking account
   * existence (spec-accounts.md's "never leak account existence" contract).
   */
  private async burnDummyVerify(password: string): Promise<void> {
    this.dummyHash ??= await this.deps.passwordHasher.hash(DUMMY_PASSWORD);
    await this.deps.passwordHasher.verify(password, this.dummyHash);
  }

  // eslint-disable-next-line no-unused-vars -- parameter name in a function type
  async authenticate(credential: Extract<AuthCredential, { kind: "password" }>, onCandidate?: (user: User) => void): Promise<AuthOutcome> {
    const user = await this.deps.userRepository.findByEmail(credential.email);
    if (!user || user.status !== "active") {
      await this.burnDummyVerify(credential.password);
      return UNAUTHENTICATED;
    }

    // A user with no password (`passwordHash: null`, a legacy externally
    // provisioned row — the column stays nullable) gets the same
    // `unauthenticated`, paying the same dummy-verify cost so it is no
    // faster than the "user not found" branch.
    if (user.passwordHash === null) {
      await this.burnDummyVerify(credential.password);
      return UNAUTHENTICATED;
    }

    onCandidate?.(user);
    const valid = await this.deps.passwordHasher.verify(credential.password, user.passwordHash);
    if (!valid) {
      return UNAUTHENTICATED;
    }

    return { ok: true, user };
  }
}
