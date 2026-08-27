// The Phase 1 machine-credential adapter
// (docs/plans/plan-oidc-machine-credentials.md Phase 1; PRD Decision 5).
// Implements the primary IdentityResolver port; composes a driven
// OAuthClientStore lookup, an OAuthTokenVerifier signature check, and the
// TenantResolver usability gate — same resolve()-skeleton shape as
// ApiKeyResolver/WebhookTokenResolver (store lookup -> [verify] ->
// TenantResolver usability gate -> Principal).
//
// Decision 5's ordering is load-bearing and enforced structurally here: the
// OAuthClientStore lookup ALWAYS runs before OAuthTokenVerifier.verify() is
// ever called, so a JWKS fetch is only ever attempted against an issuer an
// admin has already registered (and which passed the SSRF guard at
// registration time) — never a raw `iss` value read off an untrusted
// incoming token. `OAuthResolver` calls only `OAuthTokenVerifier`'s two
// methods, never `jose` directly — `jose` imports stay confined to
// `packages/identity/src/adapters/`, consistent with architecture rule 2.

import type { Credential } from "../domain/credential.js";
import type { IdentityResolver, Resolved } from "../domain/identity-resolver.js";
import type { OAuthClientStore } from "../domain/oauth-client-store.js";
import type { OAuthTokenVerifier } from "../domain/oauth-token-verifier.js";
import type { Principal } from "../domain/principal.js";
import { logAndCountFailure } from "./log-and-count-failure.js";
import type { Counter } from "./metrics-counter.js";
import { isTenantUsable } from "./tenant-usability-gate.js";
import { truncateLogValue } from "./truncate-log-value.js";

import type { TenantResolver } from "@knowhow/tenancy";

export class OAuthResolver implements IdentityResolver {
  constructor(
    private readonly clientStore: OAuthClientStore,
    private readonly tokenVerifier: OAuthTokenVerifier,
    private readonly tenantResolver: TenantResolver,
    /** identity_oauth_resolution_failures_total — constructed/wired at the
     *  composition root in Phase 2; Phase 1's own tests inject a no-op fake. */
    private readonly resolutionFailures: Counter,
  ) {}

  /** Logs + counts a resolution failure with one shared shape, then returns
   *  the typed `Resolved` failure — collapses the 5 near-identical
   *  log/count/return blocks resolve() previously repeated by hand
   *  (code-review finding) into one place, so the log-key/counter-attribute
   *  names can't drift apart from each other across branches. `extra` is
   *  logged ahead of `reason`, matching every call site's original field
   *  order. */
  private fail(reason: string, extra: Record<string, unknown> = {}, returnReason: "unauthenticated" | "tenant_unusable" = "unauthenticated"): Resolved {
    logAndCountFailure("error", "identity: oauth resolution failed", { ...extra, reason }, this.resolutionFailures, { reason });
    return { ok: false, reason: returnReason };
  }

  async resolve(credential: Credential): Promise<Resolved> {
    if (credential.kind !== "oauth") {
      // OAuthResolver only ever backs the oauth credential kind — a
      // transport/DispatchingIdentityResolver is only ever wired to route
      // an oauth-shaped Bearer token here. Any other kind reaching here is
      // a wiring bug, not a reachable runtime authentication outcome, so it
      // fails the same way an unknown credential would: unauthenticated,
      // never a third mode — but still logged/counted, since a routing
      // regression here would otherwise be invisible.
      return this.fail("wrong_credential_kind");
    }

    // Read-only claim extraction, NOT yet trusted (Decision 5, step 2) —
    // used purely as a lookup key at this point.
    const claims = this.tokenVerifier.decodeUnverified(credential.token);
    if (claims === null) {
      return this.fail("malformed_token");
    }

    // Decision 5, step 3 — the point where an unregistered issuer is
    // rejected BEFORE any JWKS fetch is attempted. claims.iss/claims.clientId
    // are still fully attacker-controlled here (decoded but not yet
    // signature-checked), so they're truncated/control-char-stripped before
    // logging — an anonymous caller could otherwise use them as a
    // log-injection/log-volume vector with no registration required.
    const record = await this.clientStore.findByIssuerAndClientId(claims.iss, claims.clientId);
    if (record === null || record.status !== "active") {
      return this.fail("unregistered_or_revoked", {
        issuer: truncateLogValue(claims.iss),
        clientId: truncateLogValue(claims.clientId),
      });
    }

    // Decision 5, step 4 — verify against the REGISTERED issuer's JWKS,
    // never a JWKS URL derived from the (still only partially trusted)
    // incoming token. record.issuer/record.clientId are admin-registered,
    // trusted values — no truncation needed when logging them below.
    const verified = await this.tokenVerifier.verify(credential.token, record.issuer, record.clientId);
    if (verified === null) {
      // Fire-and-forget — never awaited on the critical path (same
      // non-blocking treatment spec-identity.md already requires for
      // last_used_at). The .catch() below exists so THIS write's own
      // failure has a trace instead of vanishing silently, without ever
      // altering resolve()'s own returned outcome.
      void this.clientStore.recordVerificationFailure(record.id, record.tenantId, "verification_failed").catch((err: unknown) => {
        console.warn("identity: recordVerificationFailure best-effort write failed", {
          id: record.id,
          err: String(err),
        });
      });
      return this.fail("verification_failed", { issuer: record.issuer, clientId: record.clientId });
    }

    // Usability gate (spec-identity.md "Dependency on tenancy/") — shared
    // across every IdentityResolver implementation (code-review finding, see
    // tenant-usability-gate.ts's own header comment); OAuthResolver alone
    // routes the not-usable outcome through fail() for its own structured
    // logging + metrics, which the shared gate deliberately doesn't own.
    if (!(await isTenantUsable(this.tenantResolver, record.tenantId))) {
      return this.fail("tenant_unusable", { issuer: record.issuer, clientId: record.clientId }, "tenant_unusable");
    }

    const principal: Principal = {
      tenantId: record.tenantId,
      accessLevel: record.accessLevel,
      subject: verified.subject,
    };

    return { ok: true, principal };
  }
}
