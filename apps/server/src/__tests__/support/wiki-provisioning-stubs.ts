// RegisterAccount's STEP 5 (docs/plans/plan-fix-wiki-ingress-provision.md)
// added two required deps — identity/'s WikiIngressIssuer and wiki/'s
// Pick<StructureStore, "upsertTenantConfig"> — to every RegisterAccount
// construction. The e2e/tooling fixtures below (m9, m11, m6,
// wp7-smoke-fixture) don't exercise wiki provisioning at all; they only need
// *something* structurally valid to satisfy RegisterAccountDeps. This is the
// one shared stub for that, extracted after the same literal was hand-copied
// identically into four call sites and would otherwise drift the way
// packages/oidc-test-fixtures/ was extracted for the same reason (code-review
// finding; see that package's own header comment).
//
// accounts/'s own fakeWikiIngressIssuer/fakeWikiTenantConfigWriter
// (packages/accounts/src/app/test-support.ts) are NOT reused here — they are
// module-internal (not part of accounts/'s exported surface), and reaching
// past a module's barrel into an internal file is a deep import (architecture
// rule 14). This fixture lives inside apps/server itself instead, alongside
// its other __tests__/support/ fixtures.

import type { WikiIngressIssuer } from "@knowhow/identity";
import type { StructureStore } from "@knowhow/wiki";

export function stubWikiIngressIssuer(): WikiIngressIssuer {
  return {
    provision: async () => ({ id: "stub", tenantId: "stub", ingressKey: "stub" }),
  };
}

export function stubWikiTenantConfigWriter(): Pick<StructureStore, "upsertTenantConfig" | "getTenantConfig"> {
  return {
    getTenantConfig: async () => null,
    upsertTenantConfig: async () => ({
      tenantId: "stub",
      accessLevel: "internal",
      status: "active",
      createdAt: "1970-01-01T00:00:00Z",
      updatedAt: "1970-01-01T00:00:00Z",
    }),
  };
}
