// Driven port (architecture rule 3). Mirrors connectors/runtime's
// `RandomSource` port and its doc-comment reasoning (see
// packages/connectors/runtime/src/app/types.ts): rule-testing rule 6 forbids
// non-deterministic values reachable from a unit test, so token generation
// is injected here rather than called via a bare `crypto.randomBytes()` at
// the use-case call site. Production wiring (a later phase, adapters/crypto/)
// wraps `crypto.randomBytes`; every unit test injects a fixed/controllable
// fake instead.
//
// Unlike `identity/`, which inlines `randomBytes` directly in its adapter
// (no such port exists there), this IS a proper domain-owned port for
// accounts/ — spec-accounts.md's Domain model section declares it explicitly
// as a driven port, since session/invitation/password-reset token minting all
// need the same injectable-randomness seam identity/ never needed a
// reusable port for.

export interface SecureTokenGenerator {
  /** A high-entropy opaque token; production wraps `crypto.randomBytes`. */
  next(): string;
}
