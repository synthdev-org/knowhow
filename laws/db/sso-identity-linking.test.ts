// lexlegis law (stateful property test), DATABASE-BACKED: identity linking on first SSO sign-in
// (spec-sso.md amendment P1/P6, plan-fix-tenant-sso.md Phase 4), over the REAL StartOidcLogin /
// CompleteOidcLogin / OidcAuthenticationMethod / UpdateOidcConfig / RemoveMember and the REAL Postgres
// adapters. Two tenants share one IdP and subject pool; users of either tenant may hold an address in
// either tenant's domain, so a cross-tenant link is reachable.
//
// Properties, after every step:
//  - an (issuer, subject) of a tenant is always the same user, and that user belongs to that tenant;
//  - a sign-in succeeds exactly when the model says so, and as that user (never a suspended one);
//  - a user has at most one subject per issuer;
//  - linking changes no user's id, tenant, role or status; identities and sessions match the model.
// Scope: identities are keyed per tenant (UNIQUE (tenant_id, issuer, subject)), so "the same user" is
// per tenant. LIMIT: sequential only; superuser test role, so RLS is not what is being checked.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import { RemoveMember } from "../../packages/accounts/src/app/remove-member.ts";
import { testDatabaseGate } from "./db-support.ts";
import { FakeIdp, muteSsoAuditLog, openSso, REDIRECT_URI, type Sso } from "./sso-support.ts";

type Role = "admin" | "member";
interface MUser { id: string; email: string; tenant: number; role: Role; status: "active" | "suspended" }

const T = [0, 1];
const EMAILS = [0, 1, 2, 3]; // 0,1 in tenant 0's domain; 2,3 in tenant 1's

class SsoLinkingLaw extends Law {
  s!: Sso;
  idp = new FakeIdp();
  unmute?: () => void;
  tag = "";
  tenants: string[] = [];
  issuers: number[] = [];
  users: MUser[] = [];
  identities = new Map<string, string>(); // tenant|issuer|subject -> user id
  sessions: string[] = [];
  problems: string[] = [];

  override async beforeRun() {
    this.unmute = muteSsoAuditLog();
    this.idp = new FakeIdp();
    this.s = await openSso(this.idp.client);
    this.tag = randomUUID();
    this.tenants = [];
    this.issuers = [0, 0];
    this.users = [];
    this.identities = new Map();
    this.sessions = [];
    this.problems = [];
    for (const t of T) {
      const tenantId = await this.s.tenant(`link-${t}`);
      this.tenants.push(tenantId);
      // An admin no action touches, so suspending others never hits the last-admin guard.
      await this.addUser(t, `root${t}@${this.domain(t)}`, "admin");
      await this.s.configure.execute({ actingRole: "admin", tenantId, issuer: this.issuer(0), clientId: "client", clientSecret: "x", allowedEmailDomain: this.domain(t) });
    }
    // A password admin who has never used SSO, so every run has someone to link.
    await this.addUser(0, this.email(0), "admin");
  }

  override async afterRun() {
    await this.s?.tx.rollback();
    this.unmute?.();
  }

  override runs() { return 40; }
  override maxActions() { return 16; }

  given() {}

  domain(t: number) { return `co${t}-${this.tag}.test`; }
  issuer(i: number) { return `https://idp${i}-${this.tag}.test`; }
  email(e: number) { return `p${e}@${this.domain(e >> 1)}`; }

  async addUser(t: number, email: string, role: Role) {
    const u = await this.s.users.insert({ tenantId: this.tenants[t]!, email, passwordHash: "h:pw", role });
    this.users.push({ id: u.id, email, tenant: t, role, status: "active" });
  }

  actions() {
    const tenant = Gen.int(0, 1);
    const email = Gen.choice(EMAILS);
    return [
      action("ssoSignIn", { tenant, email, sub: Gen.int(0, 2), verified: Gen.choice([true, true, true, false]), upper: Gen.bool() }, async ({ tenant: t, email: e, sub, verified, upper }) => {
        const subject = `sub-${sub}`;
        const address = upper ? this.email(e).toUpperCase() : this.email(e);
        const started = await this.s.start.execute({ tenantId: this.tenants[t]!, issuer: this.issuer(this.issuers[t]!), clientId: "client" });
        const code = this.idp.codeFor(started.startUrl, { subject, email: address, emailVerified: verified });
        const state = new URL(started.startUrl).searchParams.get("state")!;
        const res = await this.s.complete.execute({ state, authorizationCode: code, browserBinding: started.browserBinding.secret, redirectUri: REDIRECT_URI });

        const key = `${t}|${this.issuers[t]}|${subject}`;
        const linked = this.identities.get(key);
        let expected: MUser | "new" | null;
        if (linked) {
          const u = this.users.find((x) => x.id === linked)!;
          expected = u.status === "active" ? u : null;
        } else if (!verified || e >> 1 !== t) {
          expected = null;
        } else {
          const u = this.users.find((x) => x.email === this.email(e));
          if (!u) expected = "new";
          else {
            const hasSubject = [...this.identities].some(([k, id]) => id === u.id && k.startsWith(`${t}|${this.issuers[t]}|`));
            expected = u.tenant === t && u.status === "active" && !hasSubject ? u : null;
          }
        }

        const who = `ssoSignIn(t${t}, p${e}, ${subject})`;
        if (res.ok !== (expected !== null)) {
          this.problems.push(`${who}: ok=${res.ok}, expected ${expected !== null}`);
          return;
        }
        if (!res.ok) return;
        if (res.session.tenantId !== this.tenants[t]) this.problems.push(`${who}: session in another tenant`);
        if (expected === "new") {
          this.users.push({ id: res.session.userId, email: this.email(e), tenant: t, role: "member", status: "active" });
        } else if (res.session.userId !== expected!.id) {
          this.problems.push(`${who}: signed in as another user`);
        }
        this.identities.set(key, res.session.userId);
        this.sessions.push(res.session.id);
      }),
      action("registerPasswordUser", { tenant, email, role: Gen.choice<Role>(["admin", "member"]) }, async ({ tenant: t, email: e, role }) => {
        if (!this.users.some((u) => u.email === this.email(e))) await this.addUser(t, this.email(e), role);
      }),
      action("removeMember", { user: Gen.int(0, 9) }, async ({ user }) => {
        const candidates = this.users.filter((u) => !u.email.startsWith("root"));
        const u = candidates[user % candidates.length]!;
        await new RemoveMember({ userRepository: this.s.users, sessionStore: this.s.sessionStore }).execute({ actingRole: "admin", tenantId: this.tenants[u.tenant]!, targetUserId: u.id });
        u.status = "suspended";
      }).when(() => this.users.length > T.length),
      action("changeIssuer", { tenant, issuer: Gen.int(0, 1) }, async ({ tenant: t, issuer }) => {
        await this.s.update.execute({ actingRole: "admin", tenantId: this.tenants[t]!, issuer: this.issuer(issuer), clientId: "client", clientSecret: "x", allowedEmailDomain: this.domain(t) });
        this.issuers[t] = issuer;
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    const { rows: users } = await this.s.pool.query("SELECT id, tenant_id, email, role, status FROM accounts.user WHERE tenant_id = ANY($1)", [this.tenants]);
    const show = (id: string, tenantId: string, role: string, status: string) => `${id} ${tenantId} ${role} ${status}`;
    c.verify(
      users.map((u: any) => show(u.id, u.tenant_id, u.role, u.status)).sort().join() === this.users.map((u) => show(u.id, this.tenants[u.tenant]!, u.role, u.status)).sort().join(),
      "users differ from the model (id, tenant, role or status)",
    );
    const { rows: ids } = await this.s.pool.query("SELECT i.tenant_id, i.user_id, i.issuer, i.subject, u.tenant_id AS user_tenant FROM accounts.oidc_identity i JOIN accounts.user u ON u.id = i.user_id WHERE i.tenant_id = ANY($1)", [this.tenants]);
    c.verify(ids.every((i: any) => i.tenant_id === i.user_tenant), "an identity points at a user of another tenant");
    c.verify(new Set(ids.map((i: any) => `${i.user_id}|${i.issuer}`)).size === ids.length, "a user has two subjects for one issuer");
    const actual = ids.map((i: any) => `${i.tenant_id}|${i.issuer}|${i.subject}>${i.user_id}`).sort().join();
    const expected = [...this.identities].map(([k, id]) => {
      const [t, i, subject] = k.split("|");
      return `${this.tenants[Number(t)]}|${this.issuer(Number(i))}|${subject}>${id}`;
    }).sort().join();
    c.verify(actual === expected, "identities differ from the model");
    const { rows: sessions } = await this.s.pool.query("SELECT s.id, s.revoked_at, u.status FROM accounts.session s JOIN accounts.user u ON u.id = s.user_id WHERE s.tenant_id = ANY($1)", [this.tenants]);
    c.verify(sessions.map((s: any) => s.id).sort().join() === [...this.sessions].sort().join(), "a session was minted that no successful sign-in accounts for");
    c.verify(sessions.every((s: any) => s.status === "active" || s.revoked_at !== null), "a suspended user holds a live session");
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new SsoLinkingLaw());
} else {
  it.skip(`sso_linking law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
