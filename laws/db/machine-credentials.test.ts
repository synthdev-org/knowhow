// lexlegis law (stateful property test), DATABASE-BACKED: what a machine credential resolves to
// (spec-identity.md, spec-oidc-machine-credentials.md), for all three kinds through the
// DispatchingIdentityResolver the composition root uses, over the REAL identity Postgres adapters, the
// REAL accounts issue/register/revoke use cases and the REAL JwksOAuthTokenVerifier. The only faked
// party is the IdP, a local mock OIDC server with a real RSA key.
//
// Properties, after every step, for EVERY credential ever issued:
//  - revoked: never resolves again, whatever is issued, registered or unsuspended afterwards;
//  - tenant suspended: tenant_unusable;
//  - otherwise: exactly the issuing tenant, access level and subject; a webhook token is always public;
//  - a refused registration (bad proof, or issuer+client already taken, even by a revoked client)
//    changes what nothing resolves to.
// api-key-isolation.test.ts covers listing, roles and wrong-kind use of API keys and webhook tokens.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { IssueAccountApiKey } from "../../packages/accounts/src/app/issue-api-key.ts";
import { IssueWebhookToken } from "../../packages/accounts/src/app/issue-webhook-token.ts";
import { RegisterAccountOAuthClient } from "../../packages/accounts/src/app/register-oauth-client.ts";
import { RevokeAccountApiKey } from "../../packages/accounts/src/app/revoke-api-key.ts";
import { RevokeAccountOAuthClient } from "../../packages/accounts/src/app/revoke-oauth-client.ts";
import { RevokeWebhookToken } from "../../packages/accounts/src/app/revoke-webhook-token.ts";
import { ApiKeyResolver } from "../../packages/identity/src/app/api-key-resolver.ts";
import { DispatchingIdentityResolver } from "../../packages/identity/src/app/dispatching-identity-resolver.ts";
import { OAuthResolver } from "../../packages/identity/src/app/oauth-resolver.ts";
import { RegisterOAuthClient } from "../../packages/identity/src/app/register-oauth-client.ts";
import { WebhookTokenResolver } from "../../packages/identity/src/app/webhook-token-resolver.ts";
import { JwksOAuthTokenVerifier } from "../../packages/identity/src/adapters/http/jwks-oauth-token-verifier.ts";
import { PgApiKeyIssuer } from "../../packages/identity/src/adapters/postgres/pg-api-key-issuer.ts";
import { PgApiKeyRevoker } from "../../packages/identity/src/adapters/postgres/pg-api-key-revoker.ts";
import { PgApiKeyStore } from "../../packages/identity/src/adapters/postgres/pg-api-key-store.ts";
import { PgOAuthClientRevoker } from "../../packages/identity/src/adapters/postgres/pg-oauth-client-revoker.ts";
import { PgOAuthClientStore } from "../../packages/identity/src/adapters/postgres/pg-oauth-client-store.ts";
import { PgWebhookTokenIssuer } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-issuer.ts";
import { PgWebhookTokenRevoker } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-revoker.ts";
import { PgWebhookTokenStore } from "../../packages/identity/src/adapters/postgres/pg-webhook-token-store.ts";
import { generateProviderKeys, signToken, startMockOidcProvider, type ProviderKeys } from "../../packages/oidc-test-fixtures/src/index.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, insertTenant, muteIdentityRoleWarning, openTx, splitControlStatements, testDatabaseGate } from "./db-support.ts";

type Level = "public" | "internal" | "restricted" | "confidential";
type Kind = "api_key" | "webhook_token" | "oauth";
interface Cred { kind: Kind; id: string; token: string; tenant: number; level: Level; subject: string; revoked: boolean; clientId?: string }

const LEVELS: Level[] = ["public", "internal", "restricted", "confidential"];
const N_TENANTS = 3;

class MachineCredentialLaw extends Law {
  tx?: Tx;
  pool: any;
  restore?: () => void;
  keys!: ProviderKeys;
  idp?: { url: string; close: () => Promise<void> };
  tenants: string[] = [];
  suspended: boolean[] = [];
  creds: Cred[] = [];
  problems: string[] = [];

  resolver!: DispatchingIdentityResolver;
  issueKey!: IssueAccountApiKey;
  revokeKey!: RevokeAccountApiKey;
  issueHook!: IssueWebhookToken;
  revokeHook!: RevokeWebhookToken;
  register!: RegisterAccountOAuthClient;
  revokeClient!: RevokeAccountOAuthClient;

  override async beforeRun() {
    const muteRole = muteIdentityRoleWarning();
    const { error, warn, info } = console;
    console.error = () => {}; // the resolver and registrar log every refusal
    console.info = () => {};
    const roleWarn = console.warn;
    console.warn = (...args: unknown[]) => { if (!String(args[0]).startsWith("identity:")) roleWarn(...args); };
    this.restore = () => { Object.assign(console, { error, warn, info }); muteRole(); };

    this.keys = await generateProviderKeys("law-key");
    this.idp = await startMockOidcProvider({ jwksKeys: () => [this.keys.publicJwk] });
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    this.pool = pool;
    await ensureSchemas(pool);
    this.tenants = [];
    for (let i = 0; i < N_TENANTS; i++) {
      const id = randomUUID();
      await insertTenant(pool, id, `cred-${i}`);
      this.tenants.push(id);
    }
    this.suspended = this.tenants.map(() => false);
    this.creds = [];
    this.problems = [];

    const counter = { add: () => {} };
    const tenantResolver = new PgTenantResolver(pool);
    const storePool = splitControlStatements(pool);
    const clients = new PgOAuthClientStore(storePool);
    const verifier = new JwksOAuthTokenVerifier({ isAllowedHost: async () => true });
    this.resolver = new DispatchingIdentityResolver({
      api_key: new ApiKeyResolver(new PgApiKeyStore(storePool), tenantResolver),
      webhook_token: new WebhookTokenResolver(new PgWebhookTokenStore(storePool), tenantResolver),
      oauth: new OAuthResolver(clients, verifier, tenantResolver, counter),
    });
    this.issueKey = new IssueAccountApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });
    this.revokeKey = new RevokeAccountApiKey({ apiKeyRevoker: new PgApiKeyRevoker(pool) });
    this.issueHook = new IssueWebhookToken({ webhookTokenIssuer: new PgWebhookTokenIssuer(pool) });
    this.revokeHook = new RevokeWebhookToken({ webhookTokenRevoker: new PgWebhookTokenRevoker(pool) });
    this.register = new RegisterAccountOAuthClient({ oauthClientRegistrar: new RegisterOAuthClient(verifier, verifier, clients, counter) });
    this.revokeClient = new RevokeAccountOAuthClient({ oauthClientRevoker: new PgOAuthClientRevoker(pool) });
  }

  override async afterRun() {
    this.restore?.();
    await this.tx?.rollback();
    await this.idp?.close();
  }

  override runs() { return 30; }
  override maxActions() { return 12; }

  given() {}

  actions() {
    const tenant = Gen.int(0, N_TENANTS - 1);
    const level = Gen.choice(LEVELS);
    return [
      action("issueApiKey", { tenant, level }, async ({ tenant: t, level }) => {
        const subject = `subject-${this.creds.length}`;
        const k = await this.issueKey.execute({ actingRole: "admin", tenantId: this.tenants[t]!, accessLevel: level, subject });
        this.creds.push({ kind: "api_key", id: k.id, token: k.token, tenant: t, level, subject, revoked: false });
      }),
      action("issueWebhookToken", { tenant }, async ({ tenant: t }) => {
        const container = randomUUID();
        const k = await this.issueHook.execute({ actingRole: "admin", tenantId: this.tenants[t]!, containerId: container });
        this.creds.push({ kind: "webhook_token", id: k.id, token: k.token, tenant: t, level: "public", subject: `webhook:${container}`, revoked: false });
      }),
      action("registerOAuthClient", { tenant, level, client: Gen.int(0, 3), goodProof: Gen.choice([true, true, true, false]), slash: Gen.bool() }, async ({ tenant: t, level, client, goodProof, slash }) => {
        const clientId = `client-${client}`;
        const subject = `svc-${this.creds.length}`;
        const issuer = this.idp!.url + (slash ? "/" : "");
        const token = await signToken(this.keys, { iss: issuer, azp: clientId, sub: subject });
        const proofToken = goodProof ? token : await signToken(this.keys, { iss: issuer, azp: "someone-else" });
        const res = await this.register.execute({ actingRole: "admin", tenantId: this.tenants[t]!, issuer, clientId, accessLevel: level, proofToken });
        const taken = this.creds.some((c) => c.clientId === clientId);
        const expected = !goodProof ? "proof_token_invalid" : taken ? "conflict" : "ok";
        const got = res.ok ? "ok" : res.reason;
        if (got !== expected) this.problems.push(`register(${clientId}): expected ${expected}, got ${got}`);
        if (res.ok) this.creds.push({ kind: "oauth", id: res.record.id, token, tenant: t, level, subject, revoked: false, clientId });
      }),
      // Any id, under any tenant: only the owner's revoke counts.
      action("revoke", { tenant, pick: Gen.int(0, 11) }, async ({ tenant: t, pick }) => {
        const cred = this.creds[pick % this.creds.length]!;
        const common = { actingRole: "admin" as const, tenantId: this.tenants[t]! };
        if (cred.kind === "api_key") await this.revokeKey.execute({ ...common, keyId: cred.id });
        else if (cred.kind === "webhook_token") await this.revokeHook.execute({ ...common, tokenId: cred.id });
        else await this.revokeClient.execute({ ...common, id: cred.id });
        if (t === cred.tenant) cred.revoked = true;
      }).when(() => this.creds.length > 0),
      action("setTenantSuspended", { tenant, suspended: Gen.bool() }, async ({ tenant: t, suspended }) => {
        await this.pool.query("UPDATE tenancy.tenant SET status = $1 WHERE id = $2", [suspended ? "suspended" : "active", this.tenants[t]]);
        this.suspended[t] = suspended;
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    for (const cred of this.creds) {
      const res = await this.resolver.resolve({ kind: cred.kind, token: cred.token } as any);
      const expected = cred.revoked
        ? { ok: false, reason: "unauthenticated" }
        : this.suspended[cred.tenant]
          ? { ok: false, reason: "tenant_unusable" }
          : { ok: true, principal: { tenantId: this.tenants[cred.tenant], accessLevel: cred.level, subject: cred.subject } };
      c.verify(
        JSON.stringify(res) === JSON.stringify(expected),
        `${cred.kind} (tenant #${cred.tenant}, revoked=${cred.revoked}) resolved to ${JSON.stringify(res)}, expected ${JSON.stringify(expected)}`,
      );
    }
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new MachineCredentialLaw());
} else {
  it.skip(`machine_credentials law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
