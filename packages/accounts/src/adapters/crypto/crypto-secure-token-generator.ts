// Production `SecureTokenGenerator` (architecture rule 3). Mirrors
// identity/'s `PgApiKeyIssuer` inline token-generation shape exactly (see
// packages/identity/src/adapters/postgres/pg-api-key-issuer.ts) — 32 random
// bytes, base64url-encoded — just pulled out as its own class here since
// accounts/ has a real port for it (session/invitation/password-reset tokens
// all need the same seam; see domain/secure-token-generator.ts's doc-comment
// on why accounts/ has a proper port where identity/ didn't need one).

import { randomBytes } from "node:crypto";

import type { SecureTokenGenerator } from "../../domain/secure-token-generator.js";

/** 32 random bytes, base64url-encoded — ample entropy for a bearer credential. */
const RAW_TOKEN_BYTES = 32;

export class CryptoSecureTokenGenerator implements SecureTokenGenerator {
  next(): string {
    return randomBytes(RAW_TOKEN_BYTES).toString("base64url");
  }
}
