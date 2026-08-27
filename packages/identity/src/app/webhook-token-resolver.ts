// The webhook-token credential adapter (spec-webhook-connector.md "Auth —
// the webhook token is an identity/ credential" — decision 1: "A new
// resolver, WebhookTokenResolver, implementing the same IdentityResolver
// port with the same skeleton (store lookup -> TenantResolver usability gate
// -> Principal)"). Implements the primary `IdentityResolver` port; composes
// a driven `WebhookTokenStore` lookup with the SAME `TenantResolver`
// usability gate `ApiKeyResolver` already uses — constructor-injected, not a
// new concept.

import type { Credential } from "../domain/credential.js";
import { hashWebhookToken } from "../domain/hash-token.js";
import type { IdentityResolver, Resolved } from "../domain/identity-resolver.js";
import type { Principal } from "../domain/principal.js";
import type { WebhookTokenStore } from "../domain/webhook-token-store.js";
import { isTenantUsable } from "./tenant-usability-gate.js";

import type { TenantResolver } from "@knowhow/tenancy";

export class WebhookTokenResolver implements IdentityResolver {
  constructor(
    private readonly webhookTokenStore: WebhookTokenStore,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async resolve(credential: Credential): Promise<Resolved> {
    if (credential.kind !== "webhook_token") {
      // WebhookTokenResolver only ever backs the webhook_token credential
      // kind — a transport is only ever wired with the resolver matching the
      // Credential variant it produces (spec-identity.md "Composition root
      // wiring"). Any other kind reaching here is a wiring bug, not a
      // reachable runtime authentication outcome, so it fails the same way
      // an unknown credential would: unauthenticated, never a third mode
      // (mirrors ApiKeyResolver's own defensive-wiring-bug handling).
      return { ok: false, reason: "unauthenticated" };
    }

    const tokenHash = hashWebhookToken(credential.token);
    const record = await this.webhookTokenStore.findByTokenHash(tokenHash);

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
      // Fixed floor, ALWAYS 'public' — never read from the store or from
      // anywhere else. Populated but never consumed downstream: the push
      // path builds no query_context and runs no query, so this is defense
      // in depth, not a live authorization decision
      // (spec-webhook-connector.md "Auth" — decision 1).
      accessLevel: "public",
      subject: `webhook:${record.containerId}`,
    };

    return { ok: true, principal };
  }
}
