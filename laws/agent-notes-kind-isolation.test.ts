// lexlegis law: credential-kind isolation and uniform rejection on the notes endpoint (spec-agent-notes.md R6, R9c).
// The REAL notes HTTP listener (createNotesServer, real AgentKeyAuthenticator + AgentKeyResolver, real FailureLimiter) runs
// on a loopback socket over in-memory stores that count every token-hash lookup. The other surfaces are the REAL /mcp edge
// (extractCredential + DispatchingIdentityResolver + ApiKeyResolver; OAuth-shaped tokens have no resolver wired, and a knk_ token is now classified agent_note_key but, with no resolver registered for that kind, is still rejected) and the
// REAL WebhookTokenResolver. Client IPs come from X-Forwarded-For with trustedProxyCount 1; the failure limiter runs on
// a fake clock that only the law advances (no sleeps).
// Model: tokens {kind: agent|api|hook|oauth|garbage|none, state: active|revoked|expired}, per-IP failure bucket
// (capacity 3, 1 token/s, the limiter's own arithmetic), clock in whole seconds.
// Properties, for every presentation of every kind from a random IP:
//  - the notes endpoint accepts exactly active unexpired agent_note_key tokens; api_key, webhook_token, OAuth-shaped,
//    garbage knk_ and missing credentials all get 401 (R6, notes side);
//  - an agent key is rejected on /mcp (while no agent_note_key resolver is registered; P2-10 wires one) and on the webhook resolver, while a live api key / webhook token is accepted on its
//    own surface (R6, other side);
//  - every 401 on the notes endpoint is byte-identical (status, headers except Date, body): no oracle between unknown,
//    revoked, expired, wrong kind or missing (R9c);
//  - an IP whose failure allowance is spent gets 429 with ZERO token-hash lookups, whatever it presents, and an IP that
//    still has allowance is never answered 429 (R9c).
import type { AddressInfo } from "node:net";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { FailureLimiter } from "../packages/agent-notes/src/adapters/http/failure-limiter.ts";
import { createNotesServer } from "../packages/agent-notes/src/adapters/http/notes-server.ts";
import { TokenBucketRateLimiter } from "../packages/agent-notes/src/adapters/http/rate-limiter.ts";
import { AgentKeyAuthenticator } from "../packages/agent-notes/src/adapters/identity/agent-key-authenticator.ts";
import { ListNotes } from "../packages/agent-notes/src/app/list-notes.ts";
import { FakeNotes } from "../packages/agent-notes/src/app/test-support.ts";
import { AgentKeyResolver } from "../packages/identity/src/app/agent-key-resolver.ts";
import { ApiKeyResolver } from "../packages/identity/src/app/api-key-resolver.ts";
import { DispatchingIdentityResolver } from "../packages/identity/src/app/dispatching-identity-resolver.ts";
import { WebhookTokenResolver } from "../packages/identity/src/app/webhook-token-resolver.ts";
import { hashAgentKey, hashApiKeyToken, hashWebhookToken } from "../packages/identity/src/domain/hash-token.ts";
import { authenticateRequest } from "../packages/mcp-server/src/adapters/http/edge.ts";

const TENANT = "tenant-a";
const USER = "11111111-1111-4111-8111-111111111111";
const IPS = ["10.0.0.1", "10.0.0.2", "10.0.0.3"];
const CAPACITY = 3;
const KINDS = ["agent", "api", "hook", "oauth", "garbage", "none"] as const;
type Kind = (typeof KINDS)[number];
type State = "active" | "revoked" | "expired";
interface Tok { kind: Kind; token: string; state: State }

class AgentNotesKindIsolationLaw extends Law {
  clockS = 0;
  toks: Tok[] = [];
  n = 0;
  lookups = 0;
  bucket = new Map<string, { tokens: number; at: number }>();
  violations: string[] = [];
  firstReject: string | undefined;
  base = "";
  close: (() => Promise<void>) | undefined;

  ms = () => this.clockS * 1000;
  of = (kind: Kind, hash: (t: string) => Buffer) => (h: Buffer) => this.toks.find((t) => t.kind === kind && hash(t.token).equals(h));
  tenants = { resolve: async () => ({ ok: true as const, dbTarget: null }) };
  agentStore = {
    findByKeyHash: async (h: Buffer) => {
      this.lookups++;
      const t = this.of("agent", hashAgentKey)(h);
      // expired keys stay "active" in the table until retired: the resolver owns the expiry rule
      return t ? { tenantId: TENANT, userId: USER, displayName: "Ada", status: t.state === "revoked" ? ("revoked" as const) : ("active" as const), expiresAt: new Date(t.state === "expired" ? this.ms() - 1000 : this.ms() + 3_600_000).toISOString() } : null;
    },
    touchLastUsed: async () => undefined,
  };
  agentResolver = new AgentKeyResolver(this.agentStore as never, this.tenants as never, { add: () => undefined } as never, () => this.ms());
  apiResolver = new ApiKeyResolver({
    findByTokenHash: async (h: Buffer) => {
      const t = this.of("api", hashApiKeyToken)(h);
      return t ? { tenantId: TENANT, accessLevel: "public", subject: "s", status: t.state === "revoked" ? "revoked" : "active" } : null;
    },
  } as never, this.tenants as never);
  hookResolver = new WebhookTokenResolver({
    findByTokenHash: async (h: Buffer) => {
      const t = this.of("hook", hashWebhookToken)(h);
      return t ? { tenantId: TENANT, containerId: "c", status: t.state === "revoked" ? "revoked" : "active" } : null;
    },
  } as never, this.tenants as never);
  mcpResolver = new DispatchingIdentityResolver({ api_key: this.apiResolver });

  async given() {
    this.clockS = 0; this.toks = []; this.n = 0; this.lookups = 0; this.bucket = new Map(); this.violations = []; this.firstReject = undefined;
    const fake = new FakeNotes();
    const huge = { capacity: 1e9, refillPerSecond: 1e9 };
    const { server, close } = createNotesServer({
      authenticator: new AgentKeyAuthenticator(this.agentResolver),
      remember: undefined as never, forget: undefined as never, getNote: undefined as never,
      listNotes: new ListNotes({ catalog: fake }),
      credentialLimiter: new TokenBucketRateLimiter(huge, this.ms),
      tenantLimiter: new TokenBucketRateLimiter(huge, this.ms),
      failureLimiter: new FailureLimiter({ capacity: CAPACITY, refillPerSecond: 1 }, this.ms),
    } as never, { trustedProxyCount: 1 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    this.close = async () => { server.closeAllConnections(); await close(); };
  }
  async afterRun() { await this.close?.(); }

  // The limiter's own arithmetic, restated: tokens refill 1/s up to CAPACITY; a failure spends one.
  refilled(ip: string) { const s = this.bucket.get(ip); return s ? Math.min(CAPACITY, s.tokens + (this.clockS - s.at)) : CAPACITY; }

  tokenFor(kind: Kind, state: State): string | undefined {
    return kind === "none" ? undefined : this.toks.find((t) => t.kind === kind && t.state === state)?.token;
  }

  async present(t: Tok, ip: string) {
    const label = `${t.kind}/${t.state} from ${ip}`;
    // ---- notes endpoint
    const before = this.lookups;
    const headers: Record<string, string> = { "x-forwarded-for": ip };
    if (t.kind !== "none") headers.authorization = `Bearer ${t.token}`;
    const blocked = this.refilled(ip) < 1;
    const res = await fetch(`${this.base}/v1/notes`, { headers });
    const text = await res.text();
    const accept = t.kind === "agent" && t.state === "active";
    if (blocked) {
      if (res.status !== 429) this.violations.push(`${label}: blocked IP got ${res.status}`);
      if (this.lookups !== before) this.violations.push(`${label}: blocked IP caused ${this.lookups - before} token-hash lookups`);
    } else if (accept) {
      if (res.status !== 200) this.violations.push(`${label}: live agent key got ${res.status}`);
    } else {
      if (res.status === 429) this.violations.push(`${label}: clean IP (allowance ${this.refilled(ip)}) was blocked`);
      else if (res.status !== 401) this.violations.push(`${label}: notes endpoint answered ${res.status}, expected 401`);
      else {
        const sig = JSON.stringify([res.status, [...res.headers].filter(([k]) => !["date", "connection", "keep-alive"].includes(k)).sort(), text]);
        this.firstReject ??= sig;
        if (sig !== this.firstReject) this.violations.push(`${label}: 401 differs from the first one:\n${sig}\nvs\n${this.firstReject}`);
      }
      this.bucket.set(ip, { tokens: Math.max(0, this.refilled(ip) - 1), at: this.clockS });
    }
    if (blocked) return; // the other surfaces have no IP state; they are exercised on every unblocked presentation
    // ---- /mcp edge
    const mcp = await authenticateRequest({ authorization: t.kind === "none" ? undefined : `Bearer ${t.token}` }, this.mcpResolver)
      .then(() => "ok", (e: unknown) => String((e as Error).message));
    const mcpWant = t.kind === "api" && t.state === "active" ? "ok" : "mcp-server auth failed: unauthenticated";
    if (mcp !== mcpWant) this.violations.push(`${label}: /mcp answered ${mcp}, expected ${mcpWant}`);
    // ---- webhook token resolver
    if (t.kind !== "none") {
      const hook = await this.hookResolver.resolve({ kind: "webhook_token", token: t.token });
      const hookWant = t.kind === "hook" && t.state === "active";
      if (hook.ok !== hookWant) this.violations.push(`${label}: webhook resolver ok=${hook.ok}, expected ${hookWant}`);
      if (!hook.ok && hook.reason !== "unauthenticated") this.violations.push(`${label}: webhook resolver reason ${hook.reason}`);
    }
  }

  actions() {
    return [
      action("issue", { kind: Gen.choice<Kind>(["agent", "api", "hook", "oauth", "garbage"]) }, ({ kind }) => {
        const id = this.n++;
        // OAuth-shaped = three dot-separated segments; garbage = knk_ prefix but never issued
        const token = kind === "oauth" ? `aa${id}.bb${id}.cc${id}` : kind === "garbage" ? `knk_garbage${id}` : kind === "agent" ? `knk_${id}` : kind === "api" ? `sk-${id}` : `wh-${id}`;
        this.toks.push({ kind, token, state: "active" });
      }),
      action("revoke", { i: Gen.int(0, 50) }, ({ i }) => { this.toks[i % this.toks.length].state = "revoked"; }).when(() => this.toks.length > 0),
      action("expire", { i: Gen.int(0, 50) }, ({ i }) => {
        const t = this.toks[i % this.toks.length];
        if (t.kind === "agent" && t.state === "active") t.state = "expired";
      }).when(() => this.toks.some((t) => t.kind === "agent")),
      action("advance", { s: Gen.int(0, 3) }, ({ s }) => { this.clockS += s; }),
      action("present", { i: Gen.int(0, 50), ip: Gen.choice(IPS) }, async ({ i, ip }) => { await this.present(this.toks[i % this.toks.length], ip); }).when(() => this.toks.length > 0),
      action("presentNone", { ip: Gen.choice(IPS) }, async ({ ip }) => { await this.present({ kind: "none", token: "", state: "active" }, ip); }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new AgentNotesKindIsolationLaw());
