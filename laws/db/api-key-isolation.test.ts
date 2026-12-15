// lexlegis law (stateful property test), DATABASE-BACKED: credential isolation in identity/ + accounts/
// (spec-identity.md, spec-accounts.md amendment 2, spec-webhook-connector.md "Auth"), checked over the REAL
// identity Postgres adapters (PgApiKeyIssuer/Revoker/Lister/Store, PgWebhookTokenIssuer/Revoker/Lister/Store),
// the REAL accounts use cases (IssueAccountApiKey, RevokeAccountApiKey, ListAccountApiKeys and the webhook
// token equivalents), the REAL ApiKeyResolver/WebhookTokenResolver and the REAL PgTenantResolver.
// Nothing is faked: the only non-product code is the splitControlStatements shim in db-support.ts.
//
// Model: a list of issued credentials {kind, id, token, tenant, status, ...} and a tenant -> suspended map.
// Properties, after every step:
//  - revoking with tenant X and a key/token id of tenant Y (or of the OTHER credential kind, or unknown) never
//    changes anything; only (own tenant, own kind) revokes;
//  - listing returns exactly the caller tenant's credentials with their real status;
//  - a token resolves to its issuing tenant's principal, to unauthenticated once revoked, to tenant_unusable
//    while its tenant is suspended; a webhook token never resolves as an api_key credential and vice versa
//    (both are the same sha256, so only the separate tables keep them apart); a wrong-kind credential given to a
//    resolver is unauthenticated;
//  - a member role gets ForbiddenError with state unchanged.
// LIMIT: the test DB user normally bypasses RLS (superuser), so isolation here is the adapters' explicit
// `WHERE tenant_id = $1` predicates, not the RLS policy. Sequential only.
//
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { IssueAccountApiKey } from "../../packages/accounts/src/app/issue-api-key.ts";
import { ListAccountApiKeys } from "../../packages/accounts/src/app/list-api-keys.ts";
import { RevokeAccountApiKey } from "../../packages/accounts/src/app/revoke-api-key.ts";
import { IssueWebhookToken } from "../../packages/accounts/src/app/issue-webhook-token.ts";
import { ListWebhookTokens } from "../../packages/accounts/src/app/list-webhook-tokens.ts";
import { RevokeWebhookToken } from "../../packages/accounts/src/app/revoke-webhook-token.ts";
import { ApiKeyResolver } from "../../packages/identity/src/app/api-key-resolver.ts";
import { WebhookTokenResolver } from "../../packages/identity/src/app/webhook-token-resolver.ts";
import { PgApiKeyIssuer } from "../../packages/identity/src/adapters/postgres/pg-api-key-issuer.ts";
import { PgApiKeyLister } from "../../packages/identity/src/adapters/postgres/pg-api-key-lister.ts";
import { PgApiKeyRevoker } from "../../packages/identity/src/adapters/postgres/pg-api-key-revoker.ts";
import { PgApiKeyStore } from "../../packages/identity/src/adapters/postgres/pg-api-key-store.ts";
import { PgWebhookTokenIssuer } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-issuer.ts";
import { PgWebhookTokenLister } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-lister.ts";
import { PgWebhookTokenRevoker } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-revoker.ts";
import { PgWebhookTokenStore } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-store.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, insertTenant, muteIdentityRoleWarning, openTx, splitControlStatements, testDatabaseGate } from "./db-support.ts";

type Level = "public" | "internal" | "restricted" | "confidential";
type Kind = "api" | "webhook";
interface Cred {
  kind: Kind;
  id: string;
  token: string;
  tenant: number;
  status: "active" | "revoked";
  level: Level; // api keys only
  subject: string; // api keys only
  container: string; // webhook tokens only
}

const LEVELS: Level[] = ["public", "internal", "restricted", "confidential"];
const N_TENANTS = 3;

class ApiKeyIsolationLaw extends Law {
  tx?: Tx;
  restoreWarn?: () => void;
  tenants: string[] = [];
  suspended: boolean[] = [];
  creds: Cred[] = [];
  problems: string[] = [];
  n = 0;

  issueKey!: IssueAccountApiKey;
  listKeys!: ListAccountApiKeys;
  revokeKey!: RevokeAccountApiKey;
  issueHook!: IssueWebhookToken;
  listHooks!: ListWebhookTokens;
  revokeHook!: RevokeWebhookToken;
  apiResolver!: ApiKeyResolver;
  hookResolver!: WebhookTokenResolver;
  pool: any;

  override async beforeRun() {
    this.restoreWarn = muteIdentityRoleWarning();
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    this.pool = pool;
    await ensureSchemas(pool);
    this.tenants = [];
    for (let i = 0; i < N_TENANTS; i++) {
      const id = randomUUID();
      await insertTenant(pool, id, `iso-${i}`);
      this.tenants.push(id);
    }
    this.suspended = this.tenants.map(() => false);
    this.creds = [];
    this.problems = [];

    const tenantResolver = new PgTenantResolver(pool);
    const storePool = splitControlStatements(pool);
    this.issueKey = new IssueAccountApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });
    this.listKeys = new ListAccountApiKeys({ apiKeyLister: new PgApiKeyLister(pool) });
    this.revokeKey = new RevokeAccountApiKey({ apiKeyRevoker: new PgApiKeyRevoker(pool) });
    this.issueHook = new IssueWebhookToken({ webhookTokenIssuer: new PgWebhookTokenIssuer(pool) });
    this.listHooks = new ListWebhookTokens({ webhookTokenLister: new PgWebhookTokenLister(pool) });
    this.revokeHook = new RevokeWebhookToken({ webhookTokenRevoker: new PgWebhookTokenRevoker(pool) });
    this.apiResolver = new ApiKeyResolver(new PgApiKeyStore(storePool), tenantResolver);
    this.hookResolver = new WebhookTokenResolver(new PgWebhookTokenStore(storePool), tenantResolver);
  }

  override async afterRun() {
    this.restoreWarn?.();
    await this.tx?.rollback();
  }

  override runs() { return 30; }
  override maxActions() { return 12; }

  given() {}

  private async attempt<T>(label: string, expected: string, run: () => Promise<T>): Promise<{ ok: boolean; value?: T }> {
    let got = "ok";
    let value: T | undefined;
    try {
      value = await run();
    } catch (e) {
      got = (e as Error).name;
    }
    if (got !== expected) this.problems.push(`${label}: expected ${expected}, got ${got}`);
    return { ok: got === "ok", value };
  }

  /** Index into the issued credentials; the last slot is an id that exists nowhere. */
  private pickCred(i: number): { cred?: Cred; id: string } {
    const cred = this.creds[i % (this.creds.length + 1)];
    return { cred, id: cred?.id ?? randomUUID() };
  }

  actions() {
    const role = { admin: Gen.bool() };
    const ten = { t: Gen.int(0, N_TENANTS - 1) };
    const who = (admin: boolean) => (admin ? "admin" : "member") as "admin" | "member";

    return [
      action("issueApiKey", { ...role, ...ten, level: Gen.choice(LEVELS) }, async ({ admin, t, level }) => {
        const subject = `subject-${this.n++}`;
        const r = await this.attempt(`issueApiKey(${who(admin)})`, admin ? "ok" : "ForbiddenError", () =>
          this.issueKey.execute({ actingRole: who(admin), tenantId: this.tenants[t]!, accessLevel: level, subject }),
        );
        if (r.ok) {
          const k = r.value!;
          if (k.tenantId !== this.tenants[t]) this.problems.push("issued key reports another tenant");
          this.creds.push({ kind: "api", id: k.id, token: k.token, tenant: t, status: "active", level, subject, container: "" });
        }
      }),
      action("issueWebhookToken", { ...role, ...ten }, async ({ admin, t }) => {
        const container = randomUUID();
        const r = await this.attempt(`issueWebhookToken(${who(admin)})`, admin ? "ok" : "ForbiddenError", () =>
          this.issueHook.execute({ actingRole: who(admin), tenantId: this.tenants[t]!, containerId: container }),
        );
        if (r.ok) {
          const k = r.value!;
          this.creds.push({ kind: "webhook", id: k.id, token: k.token, tenant: t, status: "active", level: "public", subject: "", container });
        }
      }),
      // Revoke with ANY id (own, another tenant's, the other kind's, unknown) under an arbitrary acting tenant.
      action("revokeApiKey", { ...role, ...ten, pick: Gen.int(0, 12) }, async ({ admin, t, pick }) => {
        const { cred, id } = this.pickCred(pick);
        const r = await this.attempt(`revokeApiKey(${who(admin)})`, admin ? "ok" : "ForbiddenError", () =>
          this.revokeKey.execute({ actingRole: who(admin), tenantId: this.tenants[t]!, keyId: id }),
        );
        if (r.ok && cred && cred.kind === "api" && cred.tenant === t) cred.status = "revoked";
      }),
      action("revokeWebhookToken", { ...role, ...ten, pick: Gen.int(0, 12) }, async ({ admin, t, pick }) => {
        const { cred, id } = this.pickCred(pick);
        const r = await this.attempt(`revokeWebhookToken(${who(admin)})`, admin ? "ok" : "ForbiddenError", () =>
          this.revokeHook.execute({ actingRole: who(admin), tenantId: this.tenants[t]!, tokenId: id }),
        );
        if (r.ok && cred && cred.kind === "webhook" && cred.tenant === t) cred.status = "revoked";
      }),
      action("listAsMember", ten, async ({ t }) => {
        await this.attempt("listApiKeys(member)", "ForbiddenError", () => this.listKeys.execute({ actingRole: "member", tenantId: this.tenants[t]! }));
        await this.attempt("listWebhookTokens(member)", "ForbiddenError", () => this.listHooks.execute({ actingRole: "member", tenantId: this.tenants[t]! }));
      }),
      action("setTenantSuspended", { ...ten, suspended: Gen.bool() }, async ({ t, suspended }) => {
        await this.pool.query("UPDATE tenancy.tenant SET status = $1 WHERE id = $2", [suspended ? "suspended" : "active", this.tenants[t]]);
        this.suspended[t] = suspended;
      }),
      // pick: any issued credential or (last slot) a token that was never issued; wrongCredKind sends the credential
      // variant the resolver does NOT back; asApi selects which resolver is exercised.
      action("resolve", { pick: Gen.int(0, 12), asApi: Gen.bool(), wrongCredKind: Gen.bool() }, async ({ pick, asApi, wrongCredKind }) => {
        const cred = this.creds[pick % (this.creds.length + 1)];
        const token = cred?.token ?? `never-issued-${pick}`;
        let expected = "unauthenticated";
        const matches = !!cred && !wrongCredKind && cred.kind === (asApi ? "api" : "webhook");
        if (matches && cred!.status === "active") expected = this.suspended[cred!.tenant] ? "tenant_unusable" : "ok";
        const resolver = asApi ? this.apiResolver : this.hookResolver;
        const credKindOk = asApi ? "api_key" : "webhook_token";
        const credKind = wrongCredKind ? (asApi ? "webhook_token" : "api_key") : credKindOk;
        const res = await resolver.resolve({ kind: credKind, token } as any);
        const got = res.ok ? "ok" : res.reason;
        if (got !== expected) this.problems.push(`resolve(${cred?.kind ?? "bogus"}/${cred?.status} as ${asApi ? "api" : "webhook"} resolver, wrongCredKind=${wrongCredKind}): expected ${expected}, got ${got}`);
        if (res.ok && cred) {
          const p = res.principal;
          const wantLevel = cred.kind === "api" ? cred.level : "public";
          const wantSubject = cred.kind === "api" ? cred.subject : `webhook:${cred.container}`;
          if (p.tenantId !== this.tenants[cred.tenant] || p.accessLevel !== wantLevel || p.subject !== wantSubject) {
            this.problems.push(`resolve: principal ${JSON.stringify(p)} is not the issuing tenant's (tenant #${cred.tenant}, ${wantLevel}, ${wantSubject})`);
          }
        }
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    for (let t = 0; t < N_TENANTS; t++) {
      const tenantId = this.tenants[t]!;
      const keys = await this.listKeys.execute({ actingRole: "admin", tenantId });
      const wantKeys = this.creds.filter((x) => x.kind === "api" && x.tenant === t);
      c.verify(keys.every((k) => k.tenantId === tenantId), `api key list for tenant #${t} contains another tenant's key`);
      c.verify(
        keys.map((k) => `${k.id}:${k.status}:${k.accessLevel}:${k.subject}`).sort().join() ===
          wantKeys.map((k) => `${k.id}:${k.status}:${k.level}:${k.subject}`).sort().join(),
        `api key list for tenant #${t} differs from the model`,
      );
      const hooks = await this.listHooks.execute({ actingRole: "admin", tenantId });
      const wantHooks = this.creds.filter((x) => x.kind === "webhook" && x.tenant === t);
      c.verify(hooks.every((k) => k.tenantId === tenantId), `webhook token list for tenant #${t} contains another tenant's token`);
      c.verify(
        hooks.map((k) => `${k.id}:${k.status}:${k.containerId}`).sort().join() === wantHooks.map((k) => `${k.id}:${k.status}:${k.container}`).sort().join(),
        `webhook token list for tenant #${t} differs from the model`,
      );
    }
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new ApiKeyIsolationLaw());
} else {
  it.skip(`api_key_isolation law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
