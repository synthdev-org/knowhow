// Law: Principal.memberId is set by exactly one credential kind (spec-shared-memory.md finding 3). The table below is typed
// `Record<Credential["kind"], ...>`, so adding a credential kind without declaring whether it may set memberId fails the
// typecheck. Every resolver resolves a SUCCESSFUL credential (an api_key whose subject is `user:<victim>` included) and the
// resulting principal carries memberId only for agent_note_key, and then equal to the key's user_id, never parsed from a subject.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import type { TenantResolver } from "../packages/tenancy/src/index.ts";
import { AgentKeyResolver } from "../packages/identity/src/app/agent-key-resolver.ts";
import { ApiKeyResolver } from "../packages/identity/src/app/api-key-resolver.ts";
import { OAuthResolver } from "../packages/identity/src/app/oauth-resolver.ts";
import { WebhookTokenResolver } from "../packages/identity/src/app/webhook-token-resolver.ts";
import { WikiRequestResolver } from "../packages/identity/src/app/wiki-request-resolver.ts";
import { DispatchingIdentityResolver } from "../packages/identity/src/app/dispatching-identity-resolver.ts";
import type { Credential } from "../packages/identity/src/domain/credential.ts";
import type { IdentityResolver } from "../packages/identity/src/domain/identity-resolver.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const VICTIM = "99999999-9999-4999-8999-999999999999";
const KEY_USER = "22222222-2222-4222-8222-222222222222";
const tenants: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
const noop = { add: () => {} };
const GROUP = "33333333-3333-4333-8333-333333333333";

interface Entry { credential: Credential; resolver: IdentityResolver; sets: boolean }

const KINDS: Record<Credential["kind"], () => Entry> = {
  api_key: () => ({
    credential: { kind: "api_key", token: "t" },
    resolver: new ApiKeyResolver(
      { findByTokenHash: async () => ({ tenantId: TENANT, accessLevel: "internal", subject: `user:${VICTIM}`, status: "active" }) } as never,
      tenants,
    ),
    sets: false,
  }),
  wiki_request: () => ({
    credential: { kind: "wiki_request", ingressKey: "acme", fixedAccessLevel: "public" },
    resolver: new WikiRequestResolver({ findByIngressKey: async () => ({ tenantId: TENANT, secretHash: null, status: "active" }) } as never, tenants),
    sets: false,
  }),
  webhook_token: () => ({
    credential: { kind: "webhook_token", token: "t" },
    resolver: new WebhookTokenResolver({ findByTokenHash: async () => ({ tenantId: TENANT, containerId: "c", status: "active" }) } as never, tenants),
    sets: false,
  }),
  oauth: () => ({
    credential: { kind: "oauth", token: "h.p.s" },
    resolver: new OAuthResolver(
      {
        findByIssuerAndClientId: async () => ({ id: "r", tenantId: TENANT, issuer: "i", clientId: "c", accessLevel: "internal", status: "active", createdAt: "", updatedAt: "" }),
        recordVerificationFailure: async () => undefined,
      } as never,
      { decodeUnverified: () => ({ iss: "i", clientId: "c" }), verify: async () => ({ subject: `user:${VICTIM}` }) } as never,
      tenants,
      noop,
    ),
    sets: false,
  }),
  agent_note_key: () => ({
    credential: { kind: "agent_note_key", token: "knk_abc" },
    resolver: new AgentKeyResolver(
      {
        findByKeyHash: async () => ({ tenantId: TENANT, userId: KEY_USER, displayName: "A", status: "active", expiresAt: "2999-01-01T00:00:00.000Z", memoryWrite: true }),
        touchLastUsed: async () => undefined,
      },
      tenants,
      noop,
      () => Date.now(),
      undefined,
      { lookup: { groupIdsFor: async () => [GROUP] } },
    ),
    sets: true,
  }),
};

class MemberIdLaw extends Law {
  violations: string[] = [];
  seen = new Set<string>();

  given() { this.violations = []; this.seen = new Set(); }

  actions() {
    const kinds = Object.keys(KINDS) as Array<Credential["kind"]>;
    return [
      action("resolve", { k: Gen.int(0, kinds.length - 1) }, async ({ k }) => {
        const kind = kinds[k];
        const e = KINDS[kind]();
        const r = await e.resolver.resolve(e.credential);
        if (!r.ok) return void this.violations.push(`${kind} did not resolve`);
        this.seen.add(kind);
        const has = "memberId" in r.principal;
        // memoryWrite / displayName follow the same single-setter rule; the value is the stored one (never defaulted elsewhere).
        const extras = "memoryWrite" in r.principal || "displayName" in r.principal;
        if (e.sets ? r.principal.memoryWrite !== true || r.principal.displayName !== "A" : extras) this.violations.push(`${kind}: memoryWrite/displayName=${String(r.principal.memoryWrite)}/${String(r.principal.displayName)}`);
        if (e.sets ? r.principal.memberId !== KEY_USER : has) this.violations.push(`${kind}: memberId=${String(r.principal.memberId)}`);
        // plan-memory-groups.md G2: the group set is set by the same single setter (the lookup keyed by the key's own user), never by any other kind.
        const groups = "groupIds" in r.principal ? JSON.stringify(r.principal.groupIds) : "absent";
        if (e.sets ? groups !== JSON.stringify([GROUP]) : groups !== "absent") this.violations.push(`${kind}: groupIds=${groups}`);
        // The dispatcher must pass the principal through unchanged.
        const d = await new DispatchingIdentityResolver({ [kind]: e.resolver }).resolve(e.credential);
        if (!d.ok || d.principal.memberId !== r.principal.memberId || d.principal.memoryWrite !== r.principal.memoryWrite || JSON.stringify(d.principal.groupIds) !== JSON.stringify(r.principal.groupIds)) this.violations.push(`${kind}: dispatcher altered memberId`);
      }),
    ];
  }

  async check(c: C) {
    const setters = Object.values(KINDS).filter((m) => m().sets).length;
    c.verify(setters === 1, `${setters} kinds claim to set memberId`);
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new MemberIdLaw());
