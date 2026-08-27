// Shared "TenantResolver usability gate" step every IdentityResolver
// implementation composes (spec-identity.md: "All [credential adapters]
// implement the same IdentityResolver port and share the same
// CredentialStore-lookup -> TenantResolver-usability -> Principal
// skeleton"). Extracted (code-review finding) from four independent,
// near-identical copies (ApiKeyResolver, WebhookTokenResolver,
// WikiRequestResolver, OAuthResolver) — a future change to the
// suspended/offboarding/not_found -> tenant_unusable mapping now only needs
// to change here.
//
// Deliberately returns a plain ok/not-ok signal rather than owning
// logging/metrics itself — OAuthResolver's own `fail()` helper adds
// structured logging + a counter increment the other three resolvers don't
// have; reconciling that asymmetry belongs to each resolver's own failure
// path, not to this shared, side-effect-free gate.

import type { TenantResolver } from "@knowhow/tenancy";

export async function isTenantUsable(tenantResolver: TenantResolver, tenantId: string): Promise<boolean> {
  // tenantResolution.dbTarget is deliberately ignored on the ok path —
  // identity/ routes no tenant-scoped connection of its own
  // (spec-identity.md). suspended | offboarding | not_found all collapse to
  // "not usable" uniformly (architecture rule 12: a TenantResolver
  // failure/timeout is handled explicitly, never assumed to mean "active").
  const tenantResolution = await tenantResolver.resolve(tenantId);
  return tenantResolution.ok;
}
