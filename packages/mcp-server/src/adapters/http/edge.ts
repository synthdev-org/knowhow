// The request-edge identity resolution (docs/plans/plan-phase-4.md "The
// access-control boundary" edge-flow diagram) — mcp-server's ONE piece of
// real infrastructure logic. Normalizes a raw HTTP request's `Authorization`
// header into `identity/`'s `Credential` DTO (architecture rule 4 — no
// framework type crosses the port; only the plain `Credential` shape does),
// then resolves it via the injected `IdentityResolver`. An unauthenticated
// or tenant-unusable caller throws `McpAuthError` here, BEFORE any
// `search/app` call is even constructed — the http layer that calls this
// must map that thrown error straight to a 401/403 response and never
// proceed to route the request into the MCP transport.
import { AGENT_KEY_PREFIX, type Credential, type IdentityResolver, type Principal } from "@knowhow/identity";

import { McpAuthError, resolvePrincipal } from "../../domain/auth-error.js";

export interface RequestHeaders {
  authorization?: string | string[];
}

// `\S` at the start of the capture (rather than `.+`, which overlaps with
// the preceding `\s+` on every whitespace character) removes the ambiguity
// that causes super-linear backtracking — there is now exactly one way to
// split "whitespace run" from "token", so a failed match backtracks
// linearly instead of re-trying every possible boundary between the two
// quantifiers.
const BEARER_PATTERN = /^Bearer\s+(\S.*)$/i;

/**
 * Classifies a bearer token's shape as JWT-shaped: exactly 3 non-empty,
 * `.`-separated segments. Existing `api_key` tokens are
 * `randomBytes(...).toString("base64url")` (`pg-api-key-issuer.ts:44`),
 * which cannot contain `.` at all — so this is a safe, unambiguous
 * discriminator between the two credential kinds, not a heuristic guess
 * (spec-oidc-machine-credentials.md Decision 7).
 */
export function isJwtShaped(token: string): boolean {
  const segments = token.split(".");
  return segments.length === 3 && segments.every((segment) => segment.length > 0);
}

/**
 * Normalizes an `Authorization: Bearer <token>` header into a `Credential`
 * — `agent_note_key` for a `knk_` token, `oauth` when JWT-shaped
 * (see `isJwtShaped`), `api_key` otherwise. Returns `undefined` for a missing/malformed header — never
 * guesses.
 */
export function extractCredential(headers: RequestHeaders): Credential | undefined {
  const raw = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  if (raw === undefined) {
    return undefined;
  }
  const match = BEARER_PATTERN.exec(raw);
  if (match === null) {
    return undefined;
  }
  const token = match[1];
  if (token === undefined || token.length === 0) {
    return undefined;
  }
  // `knk_` member keys carry no dots, so the JWT discriminator is unaffected; without a registered
  // agent_note_key resolver the dispatcher still answers 401.
  if (token.startsWith(AGENT_KEY_PREFIX)) {
    return { kind: "agent_note_key", token };
  }
  return isJwtShaped(token) ? { kind: "oauth", token } : { kind: "api_key", token };
}

/**
 * The full request-edge flow: raw headers -> `Credential` -> resolved
 * `Principal`, or a thrown `McpAuthError`. A missing/malformed
 * `Authorization` header is treated the same as an unresolvable credential
 * (`unauthenticated`) — never silently proceeding without one.
 */
export async function authenticateRequest(headers: RequestHeaders, identityResolver: IdentityResolver): Promise<Principal> {
  const credential = extractCredential(headers);
  if (credential === undefined) {
    throw new McpAuthError("unauthenticated");
  }
  return resolvePrincipal(identityResolver, credential);
}
