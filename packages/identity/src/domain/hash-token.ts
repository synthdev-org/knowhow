// Pure hashing of a presented API-key token, shared by `ApiKeyResolver`
// (resolve-time) and, later, any credential-issuance use case (mirrors
// docs/plans/plan-phase-1.md "identity.api_key" — "a strong hash, e.g.
// SHA-256, of the token — NEVER the plaintext token").
//
// Judgment call (no explicit spec/plan text pins this to domain/ vs.
// adapters/): this is a deterministic, side-effect-free value
// transformation with no external I/O, DB, HTTP, queue, or vendor-SDK
// dependency — `node:crypto`'s `createHash` is a language/runtime primitive,
// not the kind of "infrastructure" architecture rule 2 lists (DB, HTTP,
// queue, filesystem, vendor SDKs). Keeping it in `domain/` lets
// `ApiKeyResolver` (app/) hash a token without depending on any adapter, and
// lets it be unit-tested with zero fakes, same as any other pure domain
// function.

import { createHash } from "node:crypto";

/**
 * SHA-256 of the UTF-8 token bytes. This is the exact function whose output
 * is compared against `identity.api_key.key_hash` (equality via a unique
 * index — no manual byte-by-byte comparison, so no separate constant-time
 * compare is needed; the hash lookup itself is the constant-time-safe path
 * per spec-identity.md "(a) API-key adapter").
 */
export function hashApiKeyToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * SHA-256 of a presented wiki shared-secret's UTF-8 bytes — the same
 * primitive as `hashApiKeyToken`, but consumed differently:
 * `WikiRequestResolver` looks a `identity.wiki_ingress` row up by
 * `ingress_key` first (a public routing identifier, not a secret), so unlike
 * the API-key path the presented-secret-vs-stored-hash comparison happens in
 * application code, not as a SQL `WHERE key_hash = $1` equality — so it
 * requires an explicit constant-time compare (`node:crypto`'s
 * `timingSafeEqual`, in `WikiRequestResolver`) to avoid a timing side-channel
 * on the shared secret, mirroring the discipline `hashApiKeyToken`'s own
 * comment credits to the API-key path's equality-index lookup.
 */
export function hashWikiSharedSecret(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

/**
 * SHA-256 of a presented webhook token's UTF-8 bytes — the same primitive as
 * `hashApiKeyToken`, named separately per this file's established
 * one-named-function-per-credential-kind convention. Like the API-key path
 * (and unlike the wiki shared-secret path), `identity.webhook_token.key_hash`
 * is looked up via SQL equality (`WHERE key_hash = hash` inside
 * `identity.resolve_webhook_token`, migrations/0003_webhook_token.sql), so no
 * separate constant-time compare is needed here either
 * (spec-webhook-connector.md "Auth" — decision 1).
 */
export function hashWebhookToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * SHA-256 of a presented agent note key's UTF-8 bytes (`knk_...`) — same
 * primitive and SQL-equality lookup as `hashWebhookToken`
 * (identity.resolve_agent_key), named per this file's one-function-per-kind
 * convention.
 */
export function hashAgentKey(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}
