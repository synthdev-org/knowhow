/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// The Phase-1 credential adapter (docs/plans/plan-phase-1.md "6. identity/";
// spec-identity.md "(a) API-key adapter — backs mcp-server/"). Implements
// the primary `IdentityResolver` port; composes a driven `ApiKeyStore`
// lookup with the `TenantResolver` usability gate. `WikiRequestResolver` is
// explicitly Phase 6 — not built here (its only consumer, wiki/adapters/http,
// does not exist yet).

import type { ApiKeyStore } from "../domain/api-key-store.js";
import type { Credential } from "../domain/credential.js";
import { hashApiKeyToken } from "../domain/hash-token.js";
import type { IdentityResolver, Resolved } from "../domain/identity-resolver.js";
import type { Principal } from "../domain/principal.js";
import type { Counter } from "./metrics-counter.js";
import { isTenantUsable } from "./tenant-usability-gate.js";

import type { TenantResolver } from "@knowhow/tenancy";

export interface ApiKeyResolverOptions {
  /** IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED. Default on; off leaves `Principal.scopes` unset (INV-X3). */
  defaultScopesEnabled?: boolean;
  /** identity_credential_default_scopes_applied_total, incremented when a default is applied to a request. */
  defaultScopesApplied?: Counter;
}

export class ApiKeyResolver implements IdentityResolver {
  constructor(
    private readonly apiKeyStore: ApiKeyStore,
    private readonly tenantResolver: TenantResolver,
    private readonly options: ApiKeyResolverOptions = {},
  ) {}

  async resolve(credential: Credential): Promise<Resolved> {
    if (credential.kind !== "api_key") {
      // ApiKeyResolver only ever backs the api_key credential kind — a
      // transport is only ever wired with the resolver matching the
      // Credential variant it produces (spec-identity.md "Composition root
      // wiring"). Any other kind reaching here is a wiring bug, not a
      // reachable runtime authentication outcome, so it fails the same way
      // an unknown credential would: unauthenticated, never a third mode.
      return { ok: false, reason: "unauthenticated" };
    }

    const tokenHash = hashApiKeyToken(credential.token);
    const record = await this.apiKeyStore.findByTokenHash(tokenHash);

    if (!record || record.status !== "active") {
      return { ok: false, reason: "unauthenticated" };
    }

    // Usability gate (spec-identity.md "Dependency on tenancy/") — shared
    // across every IdentityResolver implementation (code-review finding, see
    // tenant-usability-gate.ts's own header comment).
    if (!(await isTenantUsable(this.tenantResolver, record.tenantId))) {
      return { ok: false, reason: "tenant_unusable" };
    }

    const principal: Principal = {
      tenantId: record.tenantId,
      accessLevel: record.accessLevel,
      subject: record.subject,
    };
    if (record.defaultScopes && record.defaultScopes.length > 0 && (this.options.defaultScopesEnabled ?? true)) {
      principal.scopes = [...record.defaultScopes];
      this.options.defaultScopesApplied?.add(1, { credential: "api_key" });
    }

    return { ok: true, principal };
  }
}
