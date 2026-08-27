// Pure hashing of a presented opaque token, shared by session, invitation,
// and password-reset tokens alike (spec-accounts.md design principle 4 —
// "high-entropy opaque token, hashed at rest"; mirrors
// packages/identity/src/domain/hash-token.ts's `hashApiKeyToken` exactly).
//
// Judgment call (same one identity/'s hash-token.ts makes): this is a
// deterministic, side-effect-free value transformation with no external I/O,
// DB, HTTP, queue, or vendor-SDK dependency — `node:crypto`'s `createHash` is
// a language/runtime primitive, not the kind of "infrastructure" architecture
// rule 2 lists (DB, HTTP, queue, filesystem, vendor SDKs). Keeping it in
// domain/ lets accounts/app hash a token without depending on any adapter,
// and lets it be unit-tested with zero fakes.
//
// A fast cryptographic hash (SHA-256), not a slow password hash (argon2id,
// via `PasswordHasher`), is the correct primitive here: session/invitation/
// password-reset tokens are already high-entropy random values minted by
// `SecureTokenGenerator`, not low-entropy human-chosen secrets — there is no
// brute-force/dictionary-guessing risk to slow down, only a need for a
// collision-resistant, fast equality-lookup key (`WHERE token_hash = $1`).
// Applying a slow hash here would only cost latency on every session/
// invitation/reset lookup for no security benefit.

import { createHash } from "node:crypto";

/**
 * SHA-256 of the UTF-8 token bytes. Reused for session tokens, invitation
 * tokens, and password-reset tokens alike — this ONE function backs all
 * three "opaque token, hashed at rest" schemes (spec-accounts.md design
 * principle 4).
 */
export function hashOpaqueToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}
