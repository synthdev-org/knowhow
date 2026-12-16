// lexlegis law (stateful property test), DATABASE-BACKED: invitations (spec-accounts.md Decision log #12,
// spec-sso.md "invited role at provisioning"), over the REAL InviteMember / RevokeInvitation /
// AcceptInvitation and the REAL SSO sign-in (StartOidcLogin / CompleteOidcLogin) with the REAL Postgres
// adapters. Tenant 0 has SSO; tenant 1 invites the same addresses, password only.
//
// Properties, after every step:
//  - a password accept succeeds exactly once, never after revoke or expiry, and creates the user in the
//    inviting tenant with the invited role;
//  - inviting an email again (any case) revokes that tenant's earlier pending invitations for it;
//  - a revoke or re-invite that lands while a password accept is in flight wins: no user is created;
//  - only the newest invitation of an email can be accepted;
//  - revoking or accepting one also revokes its pending duplicates (`legacyDuplicate` writes the rows
//    that exist from before re-invite revoked them);
//  - an SSO sign-in that provisions takes the role of the newest invitation of ITS tenant, if
//    pending and unexpired (else member), and uses it up; signing in an existing user changes no role and uses nothing up;
//  - only the inviting tenant's admin revokes;
//  - users and invitation statuses in Postgres equal the model.
// LIMIT: sequential only. Expiry is simulated by moving expires_at into the past; created_at is spaced
// by hand because now() is frozen inside the outer transaction.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import { AcceptInvitation } from "../../packages/accounts/src/app/accept-invitation.ts";
import { InviteMember } from "../../packages/accounts/src/app/invite-member.ts";
import { RevokeInvitation } from "../../packages/accounts/src/app/revoke-invitation.ts";
import { hashOpaqueToken } from "../../packages/accounts/src/domain/hash-token.ts";
import { CryptoSecureTokenGenerator } from "../../packages/accounts/src/adapters/crypto/crypto-secure-token-generator.ts";
import { PgInvitationRepository } from "../../packages/accounts/src/adapters/postgres/pg-invitation-repository.ts";
import { testDatabaseGate } from "./db-support.ts";
import { FakeIdp, muteSsoAuditLog, openSso, REDIRECT_URI, type Sso } from "./sso-support.ts";

type Role = "admin" | "member";
interface MUser { id: string; tenant: number; role: Role }
interface MInv { id: string; token: string; tenant: number; email: number; role: Role; state: "pending" | "accepted" | "revoked"; expired: boolean }

const T = [0, 1];
const EMAILS = [0, 1, 2];

class InvitationLaw extends Law {
  s!: Sso;
  idp = new FakeIdp();
  unmute?: () => void;
  tag = "";
  tenants: string[] = [];
  invs: MInv[] = [];
  users = new Map<number, MUser>(); // email index -> user (emails are globally unique)
  linked = new Set<number>(); // emails that have an SSO identity (subject = email index)
  problems: string[] = [];
  seq = 0;
  mailed = "";
  duringHash?: () => Promise<void>;

  invite!: InviteMember;
  revoke!: RevokeInvitation;
  accept!: AcceptInvitation;

  override async beforeRun() {
    this.unmute = muteSsoAuditLog();
    this.idp = new FakeIdp();
    this.s = await openSso(this.idp.client);
    this.s.clock.at = Date.now(); // the invitation claim compares expires_at with the database's now()
    this.tag = randomUUID();
    this.tenants = [];
    for (const t of T) this.tenants.push(await this.s.tenant(`invite-${t}`));
    await this.s.configure.execute({ actingRole: "admin", tenantId: this.tenants[0]!, issuer: this.issuer(), clientId: "client", clientSecret: "x", allowedEmailDomain: this.domain() });
    this.invs = [];
    this.users = new Map();
    this.linked = new Set();
    this.problems = [];
    this.seq = 0;
    this.duringHash = undefined;
    // One inviting admin per tenant, keyed outside EMAILS.
    for (const t of T) {
      const admin = await this.s.users.insert({ tenantId: this.tenants[t]!, email: `root${t}-${this.tag}@root.test`, passwordHash: "h:pw", role: "admin" });
      this.users.set(-1 - t, { id: admin.id, tenant: t, role: "admin" });
    }

    const invitationRepository = new PgInvitationRepository(this.s.pool, this.s.pool);
    const secureTokenGenerator = new CryptoSecureTokenGenerator();
    // Runs between AcceptInvitation's read of the invitation and its claim.
    const passwordHasher = { hash: async (p: string) => { const hook = this.duringHash; this.duringHash = undefined; await hook?.(); return `h:${p}`; }, verify: async (p: string, h: string) => h === `h:${p}` };
    const emailSender = { send: async (_to: string, _kind: string, data: { token: string }) => { this.mailed = data.token; } };
    this.invite = new InviteMember({ invitationRepository, secureTokenGenerator, clock: this.s.clock, invitationTtlMs: 86_400_000, emailSender: emailSender as never });
    this.revoke = new RevokeInvitation({ invitationRepository });
    this.accept = new AcceptInvitation({ invitationRepository, sessionStore: this.s.sessionStore, passwordHasher, secureTokenGenerator, clock: this.s.clock, sessionTtlMs: 3_600_000 });
  }

  override async afterRun() {
    await this.s?.tx.rollback();
    this.unmute?.();
  }

  override runs() { return 300; }
  override maxActions() { return 20; }

  given() {}

  domain() { return `co-${this.tag}.test`; }
  issuer() { return `https://idp-${this.tag}.test`; }
  email(e: number) { return `p${e}@${this.domain()}`; }
  live(i: MInv) { return i.state === "pending" && !i.expired; }
  /** Every pending invitation of one (tenant, email) stops being usable. */
  cancel(tenant: number, email: number) {
    for (const i of this.invs) if (i.tenant === tenant && i.email === email && i.state === "pending") i.state = "revoked";
  }

  newest(tenant: number, email: number) {
    return this.invs.filter((i) => i.tenant === tenant && i.email === email).at(-1);
  }

  async acceptByPassword(i: MInv, meanwhile?: () => Promise<void>) {
    const usable = () => this.live(i) && this.newest(i.tenant, i.email) === i;
    // The invitation must look pending and unexpired when first read for the hasher to run.
    if (meanwhile && this.live(i)) this.duringHash = meanwhile;
    let got = "ok";
    let userId = "";
    try {
      const res = await this.accept.execute({ token: i.token, password: "correct-horse" });
      if (res.ok) userId = res.session.userId;
      else got = "invalid";
      if (res.ok && res.session.tenantId !== this.tenants[i.tenant]) this.problems.push("accept: session in another tenant");
    } catch (e) {
      got = (e as Error).name;
    }
    this.duringHash = undefined;
    // Judged after the call: `meanwhile` has updated the model by now.
    const expected = !usable() ? "invalid" : this.users.has(i.email) ? "EmailAlreadyInUseError" : "ok";
    if (got !== expected) this.problems.push(`accept(${i.state}, expired=${i.expired}, raced=${!!meanwhile}): expected ${expected}, got ${got}`);
    if (got === "ok") {
      i.state = "accepted";
      this.cancel(i.tenant, i.email);
      this.users.set(i.email, { id: userId, tenant: i.tenant, role: i.role });
    }
  }

  async revokeAs(t: number, i: MInv) {
    await this.revoke.execute({ actingRole: "admin", tenantId: this.tenants[t]!, invitationId: i.id });
    if (t === i.tenant && i.state === "pending") this.cancel(i.tenant, i.email);
  }

  async inviteAs(t: number, e: number, role: Role, upper: boolean) {
    const address = upper ? this.email(e).toUpperCase() : this.email(e);
    const { invitationId } = await this.invite.execute({ actingUserId: this.users.get(-1 - t)!.id, actingRole: "admin", tenantId: this.tenants[t]!, email: address, role });
    await this.s.pool.query("UPDATE accounts.invitation SET created_at = now() + make_interval(secs => $2) WHERE id = $1", [invitationId, ++this.seq]);
    this.cancel(t, e);
    this.invs.push({ id: invitationId, token: this.mailed, tenant: t, email: e, role, state: "pending", expired: false });
  }

  actions() {
    const pick = Gen.int(0, 11);
    const inv = (i: number) => this.invs[i % this.invs.length]!;
    const some = () => this.invs.length > 0;
    return [
      action("invite", { tenant: Gen.choice([0, 0, 0, 1]), email: Gen.choice(EMAILS), role: Gen.choice<Role>(["admin", "member"]), upper: Gen.bool() }, async ({ tenant: t, email: e, role, upper }) => {
        await this.inviteAs(t, e, role, upper);
      }),
      action("reinvite", { pick, role: Gen.choice<Role>(["admin", "member"]), upper: Gen.bool() }, async ({ pick: p, role, upper }) => {
        await this.inviteAs(inv(p).tenant, inv(p).email, role, upper);
      }).when(some),
      action("legacyDuplicate", { pick, role: Gen.choice<Role>(["admin", "member"]) }, async ({ pick: p, role }) => {
        const { tenant, email } = inv(p);
        const token = randomUUID();
        const { rows } = await this.s.pool.query(
          "INSERT INTO accounts.invitation (tenant_id, email, role, invited_by_user_id, token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 day', now() + make_interval(secs => $6)) RETURNING id",
          [this.tenants[tenant], this.email(email), role, this.users.get(-1 - tenant)!.id, hashOpaqueToken(token), ++this.seq],
        );
        this.invs.push({ id: rows[0].id, token, tenant, email, role, state: "pending", expired: false });
      }).when(some),
      // A revoke from before the fix: it left the older duplicates pending.
      action("legacyRevoke", { pick }, async ({ pick: p }) => {
        const i = inv(p);
        if (i.state !== "pending") return;
        await this.s.pool.query("UPDATE accounts.invitation SET status = 'revoked' WHERE id = $1", [i.id]);
        i.state = "revoked";
      }).when(some),
      action("revoke", { pick, foreign: Gen.choice([false, false, false, true]) }, async ({ pick: p, foreign }) => {
        const i = inv(p);
        const t = foreign ? 1 - i.tenant : i.tenant;
        await this.revokeAs(t, i);
      }).when(some),
      action("expire", { pick }, async ({ pick: p }) => {
        const i = inv(p);
        await this.s.pool.query("UPDATE accounts.invitation SET expires_at = '2000-01-01' WHERE id = $1", [i.id]);
        i.expired = true;
      }).when(some),
      action("acceptByPassword", { pick }, async ({ pick: p }) => {
        await this.acceptByPassword(inv(p));
      }).when(some),
      action("acceptWhileRevoked", { pick }, async ({ pick: p }) => {
        const i = inv(p);
        await this.acceptByPassword(i, () => this.revokeAs(i.tenant, i));
      }).when(some),
      action("acceptWhileReinvited", { pick, role: Gen.choice<Role>(["admin", "member"]) }, async ({ pick: p, role }) => {
        const i = inv(p);
        await this.acceptByPassword(i, () => this.inviteAs(i.tenant, i.email, role, false));
      }).when(some),
      action("ssoSignIn", { email: Gen.choice(EMAILS) }, async ({ email: e }) => {
        const started = await this.s.start.execute({ tenantId: this.tenants[0]!, issuer: this.issuer(), clientId: "client" });
        const code = this.idp.codeFor(started.startUrl, { subject: `sub-${e}`, email: this.email(e), emailVerified: true });
        const state = new URL(started.startUrl).searchParams.get("state")!;
        const res = await this.s.complete.execute({ state, authorizationCode: code, browserBinding: started.browserBinding.secret, redirectUri: REDIRECT_URI });

        const user = this.users.get(e);
        const expectOk = this.linked.has(e) || !user || user.tenant === 0;
        if (res.ok !== expectOk) {
          this.problems.push(`ssoSignIn(p${e}): ok=${res.ok}, expected ${expectOk}`);
          return;
        }
        if (!res.ok) return;
        this.linked.add(e);
        if (user) {
          if (res.session.userId !== user.id) this.problems.push(`ssoSignIn(p${e}): signed in as another user`);
          return;
        }
        const newest = this.newest(0, e);
        const invited = newest && this.live(newest) ? newest : undefined;
        if (invited) {
          invited.state = "accepted";
          this.cancel(0, e);
        }
        this.users.set(e, { id: res.session.userId, tenant: 0, role: invited?.role ?? "member" });
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    const { rows: users } = await this.s.pool.query("SELECT id, tenant_id, role FROM accounts.user WHERE tenant_id = ANY($1)", [this.tenants]);
    c.verify(
      users.map((u: any) => `${u.id} ${u.tenant_id} ${u.role}`).sort().join() === [...this.users.values()].map((u) => `${u.id} ${this.tenants[u.tenant]} ${u.role}`).sort().join(),
      "users differ from the model (id, tenant or role)",
    );
    const { rows: invs } = await this.s.pool.query("SELECT id, status FROM accounts.invitation WHERE tenant_id = ANY($1)", [this.tenants]);
    c.verify(
      invs.map((i: any) => `${i.id} ${i.status}`).sort().join() === this.invs.map((i) => `${i.id} ${i.state}`).sort().join(),
      "invitation statuses differ from the model",
    );
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new InvitationLaw());
} else {
  it.skip(`invitation law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
