// Freeze-#1 contract (docs/plans/plan-phase-1.md "6. identity/"; canonical
// register: docs/plans/plan-seams.md). The one primary/driving port every
// transport calls at its request edge (spec-identity.md principle 1 — one
// port, many credential adapters is the extensibility axis).

import type { Credential } from "./credential.js";
import type { Principal } from "./principal.js";

export interface IdentityResolver {
  resolve(credential: Credential): Promise<Resolved>;
}

/**
 * Exactly two failure modes, deliberately kept apart (spec-identity.md
 * "Domain model") — never a third:
 *
 * - `unauthenticated` — no valid credential resolved to a principal: an
 *   unknown/expired/revoked API key, a bad/missing wiki shared secret, a
 *   `key_hash` miss. The caller has not proven who they are.
 * - `tenant_unusable` — the credential authenticated fine, but
 *   `TenantResolver` reports its tenant is not servable
 *   (`suspended`/`offboarding`/`not_found`).
 */
export type Resolved =
  | { ok: true; principal: Principal }
  | { ok: false; reason: "unauthenticated" | "tenant_unusable" };
