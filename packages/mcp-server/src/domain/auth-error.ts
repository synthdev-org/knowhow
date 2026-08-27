// The AUTHENTICATION axis (docs/plans/plan-phase-4.md "The access-control
// boundary") — deliberately a DIFFERENT axis from domain/errors.ts's
// NOT_FOUND conflation. That one hides RESULT existence from an
// already-authenticated caller; this one is about auth itself: an
// unauthenticated/tenant-unusable caller must never reach search/app at
// all, and gets a transport 401/403-equivalent instead of any MCP tool
// result (structured or otherwise).
import type { Credential, IdentityResolver, Principal } from "@knowhow/identity";

export class McpAuthError extends Error {
  constructor(readonly reason: "unauthenticated" | "tenant_unusable") {
    super(`mcp-server auth failed: ${reason}`);
    this.name = "McpAuthError";
  }

  /** The transport status code this failure maps to, per plan-phase-4.md. */
  get httpStatus(): 401 | 403 {
    return this.reason === "unauthenticated" ? 401 : 403;
  }
}

/**
 * Resolves a normalized credential to a `Principal` via `identity/`'s
 * `IdentityResolver`, or throws `McpAuthError` — never a partial/default
 * principal. Callers (adapters/http/) MUST NOT invoke any `search/app` port
 * method until this resolves successfully; that invariant is enforced by
 * this function's signature (it either returns a real `Principal` or
 * throws), not by convention at each call site.
 */
export async function resolvePrincipal(
  identityResolver: IdentityResolver,
  credential: Credential,
): Promise<Principal> {
  const resolved = await identityResolver.resolve(credential);
  if (!resolved.ok) {
    throw new McpAuthError(resolved.reason);
  }
  return resolved.principal;
}
