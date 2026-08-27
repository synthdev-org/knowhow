// The Phase-6 credential adapter (docs/plans/plan-phase-6.md "7. The HTTP
// edge + WikiRequestResolver"; spec-identity.md "(b) Wiki request-resolution
// adapter — backs wiki/adapters/http"). Implements the primary
// `IdentityResolver` port; composes a driven `WikiIngressStore` lookup with
// the `TenantResolver` usability gate — the exact same skeleton
// `ApiKeyResolver` already establishes (spec-identity.md: "All three [credential
// adapters] implement the same `IdentityResolver` port and share the same
// `CredentialStore-lookup -> TenantResolver-usability -> Principal` skeleton,
// differing only in *how* a credential is looked up and *where* `accessLevel`
// comes from").
//
// The one deliberate asymmetry vs. ApiKeyResolver: `accessLevel` is NOT
// looked up here — it arrives already resolved on the Credential itself
// (`fixedAccessLevel`, supplied by wiki/adapters/http from its own
// wiki.tenant_config.access_level). identity/ must never read wiki/'s schema
// (architecture rule 11) — this resolver only stamps the caller-supplied
// value onto the returned Principal, it never decides or looks up that field
// itself.

import { timingSafeEqual } from "node:crypto";

import type { Credential } from "../domain/credential.js";
import { hashWikiSharedSecret } from "../domain/hash-token.js";
import type { IdentityResolver, Resolved } from "../domain/identity-resolver.js";
import type { Principal } from "../domain/principal.js";
import type { WikiIngressStore } from "../domain/wiki-ingress-store.js";
import { isTenantUsable } from "./tenant-usability-gate.js";

import type { TenantResolver } from "@knowhow/tenancy";

export class WikiRequestResolver implements IdentityResolver {
  constructor(
    private readonly wikiIngressStore: WikiIngressStore,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async resolve(credential: Credential): Promise<Resolved> {
    if (credential.kind !== "wiki_request") {
      // Same wiring-bug-not-runtime-outcome reasoning as ApiKeyResolver: a
      // transport is only ever wired with the resolver matching the
      // Credential variant it produces.
      return { ok: false, reason: "unauthenticated" };
    }

    const record = await this.wikiIngressStore.findByIngressKey(credential.ingressKey);

    if (!record || record.status !== "active") {
      return { ok: false, reason: "unauthenticated" };
    }

    // secretHash === null -> ungated (public) wiki: any/no sharedSecret is
    // fine. Non-null -> a missing or mismatched sharedSecret is
    // unauthenticated (spec-identity.md "(b) Wiki request-resolution
    // adapter"). The comparison is constant-time (see hash-token.ts) because,
    // unlike the API-key path, it runs in application code rather than as a
    // SQL equality lookup.
    if (record.secretHash !== null) {
      if (!credential.sharedSecret || !secretMatches(credential.sharedSecret, record.secretHash)) {
        return { ok: false, reason: "unauthenticated" };
      }
    }

    // Usability gate — shared across every IdentityResolver implementation
    // (code-review finding, see tenant-usability-gate.ts's own header
    // comment).
    if (!(await isTenantUsable(this.tenantResolver, record.tenantId))) {
      return { ok: false, reason: "tenant_unusable" };
    }

    const principal: Principal = {
      tenantId: record.tenantId,
      // CRITICAL: stamped straight from the Credential, never looked up or
      // decided by this resolver (spec-identity.md decision 5).
      accessLevel: credential.fixedAccessLevel,
      // v1 has no per-reader identity (spec-identity.md Non-goals) — a
      // synthetic subject scoped to the ingress key.
      subject: `wiki:${credential.ingressKey}`,
    };

    return { ok: true, principal };
  }
}

function secretMatches(presentedSecret: string, storedHash: Buffer): boolean {
  const presentedHash = hashWikiSharedSecret(presentedSecret);
  return presentedHash.length === storedHash.length && timingSafeEqual(presentedHash, storedHash);
}
