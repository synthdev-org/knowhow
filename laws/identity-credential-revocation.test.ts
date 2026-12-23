// lexlegis law: credential revocation and binding (spec-identity.md, spec-webhook-connector.md "Auth"). The REAL
// ApiKeyResolver, WebhookTokenResolver and ReceiveWebhook run over small MUTABLE in-memory stores that mimic the Pg
// adapters: token lookup by hash (status is kept, the resolver owns the revoked rule), container lookup scoped by
// tenant. Sessions/deleted members are covered by session-credential-lifecycle.test.ts; the DB-backed side by
// db/api-key-isolation.test.ts and db/machine-credentials.test.ts. This law adds the request path.
// Model: tokens {kind, tenant, container, revoked}, containers {tenant, active}, tenant -> suspended.
// Properties, after every step, for EVERY token ever issued:
//  - an API key resolves to its issuing tenant, level and subject, or to unauthenticated once revoked, or
//    tenant_unusable while suspended -- never to another tenant;
//  - a webhook token posted through ReceiveWebhook ingests exactly one event, into (its tenant, its container),
//    iff it is active, its tenant usable and its container exists in that tenant and is active; otherwise nothing
//    is ingested and the outcome is `unauthenticated`;
//  - an API key presented as a webhook token (and vice versa) never ingests or resolves.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ReceiveWebhook } from "../packages/connectors/webhook/src/app/receive-webhook.ts";
import type { WebhookContainer } from "../packages/connectors/webhook/src/domain/webhook-container.ts";
import { ApiKeyResolver } from "../packages/identity/src/app/api-key-resolver.ts";
import { WebhookTokenResolver } from "../packages/identity/src/app/webhook-token-resolver.ts";
import { hashApiKeyToken, hashWebhookToken } from "../packages/identity/src/index.ts";
import type { AccessLevel } from "../packages/identity/src/domain/principal.ts";

const TENANTS = ["t0", "t1"];
const CONTAINERS = ["c0", "c1", "c2"];
const LEVELS: AccessLevel[] = ["public", "internal", "restricted", "confidential"];

interface Tok { kind: "api" | "hook"; token: string; tenant: number; container: string; level: AccessLevel; revoked: boolean }

class IdentityCredentialRevocationLaw extends Law {
  toks: Tok[] = [];
  suspended: boolean[] = [];
  /** containers per tenant: id -> active */
  containers: Map<string, boolean>[] = [];
  ingested: { tenant: string; container: string }[] = [];
  problems: string[] = [];
  n = 0;

  tenantResolver = { resolve: async (id: string) => (this.suspended[TENANTS.indexOf(id)] ? { ok: false as const, reason: "suspended" as const } : { ok: true as const, dbTarget: null }) };
  find = (kind: "api" | "hook") => (hash: Buffer) => {
    const t = this.toks.find((x) => x.kind === kind && (kind === "api" ? hashApiKeyToken(x.token) : hashWebhookToken(x.token)).equals(hash));
    return t;
  };
  apiResolver = new ApiKeyResolver({
    findByTokenHash: async (h: Buffer) => {
      const t = this.find("api")(h);
      return t ? { tenantId: TENANTS[t.tenant], accessLevel: t.level, subject: `s-${t.token}`, status: t.revoked ? "revoked" : "active" } : null;
    },
  } as never, this.tenantResolver as never);
  hookResolver = new WebhookTokenResolver({
    findByTokenHash: async (h: Buffer) => {
      const t = this.find("hook")(h);
      return t ? { tenantId: TENANTS[t.tenant], containerId: t.container, status: t.revoked ? "revoked" : "active" } : null;
    },
  } as never, this.tenantResolver as never);
  receive = new ReceiveWebhook({
    identityResolver: this.hookResolver,
    webhookContainerStore: {
      findById: async (tenantId: string, id: string) => {
        const active = this.containers[TENANTS.indexOf(tenantId)]?.get(id);
        return active === undefined ? null : ({ tenantId, id, status: active ? "active" : "disabled", fieldMapping: { sourceId: "data.id", content: "data.body" }, format: "markdown", signingSecretCiphertext: null, fullSyncEnabled: false } as unknown as WebhookContainer);
      },
      recordReceived: async () => undefined,
    },
    ingestPushEvent: { execute: async (tenant: string, container: string) => { this.ingested.push({ tenant, container }); } },
    clock: { now: () => new Date(0) },
    batch: { enabled: false, maxItems: 1 },
    signingSecretCipher: { decrypt: () => "" },
    enqueueManifestReconciliation: { execute: async () => undefined },
    manifest: { maxItems: 1 },
  } as never);

  given() {
    this.toks = []; this.ingested = []; this.problems = []; this.n = 0;
    this.suspended = TENANTS.map(() => false);
    this.containers = TENANTS.map(() => new Map(CONTAINERS.map((c) => [c, true])));
  }

  async checkTok(t: Tok, asKind: "api" | "hook") {
    const label = `${t.kind} ${t.token} as ${asKind}`;
    if (asKind === "api") {
      const res = await this.apiResolver.resolve({ kind: "api_key", token: t.token });
      const want = t.kind !== "api" || t.revoked ? "unauthenticated" : this.suspended[t.tenant] ? "tenant_unusable" : "ok";
      const got = res.ok ? "ok" : res.reason;
      if (got !== want) this.problems.push(`${label}: resolve ${got}, expected ${want}`);
      if (res.ok && (res.principal.tenantId !== TENANTS[t.tenant] || res.principal.accessLevel !== t.level || res.principal.subject !== `s-${t.token}`)) this.problems.push(`${label}: wrong principal ${JSON.stringify(res.principal)}`);
      return;
    }
    const before = this.ingested.length;
    const res = await this.receive.execute({ kind: "webhook_token", token: t.token }, { data: { id: "d", body: "b" } }, "{}", {});
    const active = this.containers[t.tenant].get(t.container);
    const want = t.kind === "hook" && !t.revoked && !this.suspended[t.tenant] && active === true;
    if (res.ok !== want) this.problems.push(`${label}: receive ok=${res.ok}, expected ${want}`);
    if (!res.ok && res.reason !== "unauthenticated") this.problems.push(`${label}: refusal reason ${res.reason}`);
    const got = this.ingested.slice(before);
    const exp = want ? [{ tenant: TENANTS[t.tenant], container: t.container }] : [];
    if (JSON.stringify(got) !== JSON.stringify(exp)) this.problems.push(`${label}: ingested ${JSON.stringify(got)}, expected ${JSON.stringify(exp)}`);
  }

  actions() {
    const pick = () => ({ i: Gen.int(0, 11), as: Gen.choice<"api" | "hook">(["api", "hook"]) });
    return [
      action("issueKey", { tenant: Gen.int(0, 1), level: Gen.choice(LEVELS) }, ({ tenant, level }) => {
        this.toks.push({ kind: "api", token: `k${this.n++}`, tenant, container: "", level, revoked: false });
      }),
      // container may be one that does not exist in the token's tenant's active set (cross-tenant binding is possible by id)
      action("issueHook", { tenant: Gen.int(0, 1), c: Gen.int(0, CONTAINERS.length - 1) }, ({ tenant, c }) => {
        this.toks.push({ kind: "hook", token: `h${this.n++}`, tenant, container: CONTAINERS[c], level: "public", revoked: false });
      }),
      action("revoke", { i: Gen.int(0, 11) }, ({ i }) => { this.toks[i % this.toks.length].revoked = true; }).when(() => this.toks.length > 0),
      action("setContainer", { tenant: Gen.int(0, 1), c: Gen.int(0, CONTAINERS.length - 1), active: Gen.bool() }, ({ tenant, c, active }) => { this.containers[tenant].set(CONTAINERS[c], active); }),
      action("dropContainer", { tenant: Gen.int(0, 1), c: Gen.int(0, CONTAINERS.length - 1) }, ({ tenant, c }) => { this.containers[tenant].delete(CONTAINERS[c]); }),
      action("suspend", { tenant: Gen.int(0, 1), s: Gen.bool() }, ({ tenant, s }) => { this.suspended[tenant] = s; }),
      action("use", pick(), async ({ i, as }) => { await this.checkTok(this.toks[i % this.toks.length], as); }).when(() => this.toks.length > 0),
    ];
  }

  async check(c: C) {
    for (const t of this.toks) { await this.checkTok(t, "api"); await this.checkTok(t, "hook"); }
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}

lawTest(() => new IdentityCredentialRevocationLaw());
