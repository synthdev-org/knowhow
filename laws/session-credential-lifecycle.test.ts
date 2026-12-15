// lexlegis law: session/credential lifecycle of accounts/app (spec-accounts.md design principle 4,
// revocability). The model is two flat maps (per-user {password,status,role}, per-token
// {user,expiresAt,revoked}); the real use cases run on small MUTABLE in-memory ports (the static
// fakes in accounts/app/test-support.ts never change state). Fakes stand in for the Pg adapters'
// semantics: findByTokenHashWithUser joins the CURRENT user row; revoke/revokeAllForUser set
// revoked_at on non-revoked rows; updateRole(member)/updateStatus(suspended) throw LastAdminError
// when the target is the tenant's only active admin.
// Limit: clock steps are even and TTLs odd, so "now == expiresAt" (valid in code) is never probed.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ChangeRole } from "../packages/accounts/src/app/change-role.ts";
import { Login } from "../packages/accounts/src/app/login.ts";
import { Logout } from "../packages/accounts/src/app/logout.ts";
import { RemoveMember } from "../packages/accounts/src/app/remove-member.ts";
import { RequestPasswordReset } from "../packages/accounts/src/app/request-password-reset.ts";
import { ResetPassword } from "../packages/accounts/src/app/reset-password.ts";
import { ResolveSession } from "../packages/accounts/src/app/resolve-session.ts";
import { LastAdminError, ValidationError } from "../packages/accounts/src/domain/errors.ts";
import type { PasswordReset } from "../packages/accounts/src/domain/password-reset.ts";
import type { Role } from "../packages/accounts/src/domain/role.ts";
import type { Session } from "../packages/accounts/src/domain/session.ts";
import type { User } from "../packages/accounts/src/domain/user.ts";

const TENANT = "t1";
const SESSION_TTL = 5001;
const RESET_TTL = 3001;
const PASSWORDS = ["password-one", "password-two", "password-three"];
const WRONG = "definitely-wrong";
const SHORT = "short";

type MUser = { password: string; status: "active" | "suspended"; role: Role };
type MToken = { user: number; session: Session; expiresAt: number; revoked: boolean };
type MReset = { user: number; expiresAt: number; used: boolean; token: string };

class SessionCredentialLifecycleLaw extends Law {
  now = 0;
  users: User[] = [];
  sessions: Session[] = [];
  resets: PasswordReset[] = [];
  mails: { email: string; token: string }[] = [];
  seq = 0;
  m: { users: MUser[]; tokens: MToken[]; resets: MReset[] } = { users: [], tokens: [], resets: [] };
  rawTokens: string[] = [];
  violations: string[] = [];

  clock = { now: () => new Date(this.now) };
  hasher = {
    hash: async (p: string) => `hashed:${p}`,
    verify: async (p: string, h: string) => h === `hashed:${p}`,
  };
  gen = { next: () => `tok-${this.seq++}` };
  hex = (b: Buffer) => b.toString("hex");

  userRepository = {
    insert: async () => { throw new Error("unused"); },
    emailInUse: async () => false,
    findActiveByTenantId: async () => this.users.filter((u) => u.status === "active"),
    findByEmail: async (email: string) => this.users.find((u) => u.email === email) ?? null,
    findById: async (_t: string, id: string) => this.users.find((u) => u.id === id) ?? null,
    updateRole: async (t: string, id: string, role: Role) => {
      if (role === "member") this.guardLastAdmin(t, id);
      this.users.find((u) => u.id === id)!.role = role;
    },
    updateStatus: async (t: string, id: string, status: "active" | "suspended") => {
      if (status === "suspended") this.guardLastAdmin(t, id);
      this.users.find((u) => u.id === id)!.status = status;
    },
    updatePasswordHash: async (_t: string, id: string, h: string) => { this.users.find((u) => u.id === id)!.passwordHash = h; },
  };
  guardLastAdmin(t: string, id: string) {
    const admins = this.users.filter((u) => u.status === "active" && u.role === "admin");
    if (admins.length === 1 && admins[0].id === id) throw new LastAdminError(t);
  }

  sessionStore = {
    insert: async (i: { userId: string; tenantId: string; tokenHash: Buffer; expiresAt: string }) => {
      const s: Session = { id: `s${this.sessions.length}`, userId: i.userId, tenantId: i.tenantId, tokenHash: this.hex(i.tokenHash), createdAt: new Date(this.now).toISOString(), expiresAt: i.expiresAt, revokedAt: null };
      this.sessions.push(s);
      return s;
    },
    findByTokenHash: async (h: Buffer) => this.sessions.find((s) => s.tokenHash === this.hex(h)) ?? null,
    findByTokenHashWithUser: async (h: Buffer) => {
      const session = this.sessions.find((s) => s.tokenHash === this.hex(h));
      const user = session && this.users.find((u) => u.id === session.userId);
      return session && user ? { session, user: { id: user.id, tenantId: user.tenantId, email: user.email, role: user.role, status: user.status } } : null;
    },
    revoke: async (_t: string, id: string) => {
      for (const s of this.sessions) if (s.id === id && !s.revokedAt) s.revokedAt = new Date(this.now).toISOString();
    },
    revokeAllForUser: async (_t: string, uid: string) => {
      for (const s of this.sessions) if (s.userId === uid && !s.revokedAt) s.revokedAt = new Date(this.now).toISOString();
    },
  };

  resetRepo = {
    insert: async (i: { tenantId: string; userId: string; tokenHash: Buffer; expiresAt: string }) => {
      const r: PasswordReset = { id: `r${this.resets.length}`, tenantId: i.tenantId, userId: i.userId, tokenHash: this.hex(i.tokenHash), status: "pending", expiresAt: i.expiresAt, createdAt: new Date(this.now).toISOString() };
      this.resets.push(r);
      return r;
    },
    findByTokenHash: async (h: Buffer) => this.resets.find((r) => r.tokenHash === this.hex(h)) ?? null,
    markUsed: async (_t: string, id: string) => { this.resets.find((r) => r.id === id)!.status = "used"; },
  };
  emailSender = { send: async (email: string, _k: string, data: { token: string }) => { this.mails.push({ email, token: data.token }); } };

  given() {
    this.now = 0; this.seq = 0; this.sessions = []; this.resets = []; this.mails = [];
    this.rawTokens = []; this.violations = [];
    const roles: Role[] = ["admin", "member", "member"];
    this.users = roles.map((role, i) => ({ id: `u${i}`, tenantId: TENANT, email: `u${i}@x.test`, passwordHash: `hashed:${PASSWORDS[0]}`, role, status: "active", createdAt: "", updatedAt: "" }));
    this.m = { users: roles.map((role) => ({ password: PASSWORDS[0], status: "active", role })), tokens: [], resets: [] };
  }

  login() { return new Login({ userRepository: this.userRepository, passwordHasher: this.hasher, sessionStore: this.sessionStore, secureTokenGenerator: this.gen, clock: this.clock, sessionTtlMs: SESSION_TTL } as never); }
  otherAdmins(i: number) { return this.m.users.some((u, j) => j !== i && u.status === "active" && u.role === "admin"); }
  wouldBeLastAdmin(i: number) { const u = this.m.users[i]; return u.status === "active" && u.role === "admin" && !this.otherAdmins(i); }

  actions() {
    const user = { user: Gen.int(0, 2) };
    const tok = () => Gen.choice(() => this.rawTokens.map((_, i) => i));
    return [
      action("login", { ...user, pw: Gen.choice([0, 1, 2, -1]) }, async ({ user: i, pw }) => {
        const password = pw < 0 ? WRONG : PASSWORDS[pw];
        const res = await this.login().execute({ email: `u${i}@x.test`, password });
        const mu = this.m.users[i];
        const expectOk = mu.status === "active" && password === mu.password;
        if (res.ok !== expectOk) this.violations.push(`login(u${i}) ok=${res.ok} expected ${expectOk}`);
        if (!res.ok) {
          if (JSON.stringify(res) !== JSON.stringify({ ok: false, reason: "unauthenticated" })) this.violations.push(`login failure shape ${JSON.stringify(res)}`);
          return;
        }
        this.rawTokens.push(res.token);
        this.m.tokens.push({ user: i, session: res.session, expiresAt: this.now + SESSION_TTL, revoked: false });
      }),
      action("logout", { t: tok() }, async ({ t }) => {
        await new Logout({ sessionStore: this.sessionStore }).execute({ tenantId: TENANT, sessionId: this.m.tokens[t].session.id });
        this.m.tokens[t].revoked = true;
      }).when(() => this.rawTokens.length > 0),
      action("removeMember", user, async ({ user: i }) => {
        const uc = new RemoveMember({ userRepository: this.userRepository, sessionStore: this.sessionStore });
        const last = this.wouldBeLastAdmin(i);
        try {
          await uc.execute({ actingRole: "admin", tenantId: TENANT, targetUserId: `u${i}` });
          if (last) this.violations.push(`removeMember(u${i}) succeeded for last admin`);
          this.m.users[i].status = "suspended";
          for (const t of this.m.tokens) if (t.user === i) t.revoked = true;
        } catch (e) {
          if (!(e instanceof LastAdminError) || !last) throw e;
        }
      }),
      action("changeRole", { ...user, role: Gen.choice<Role>(["admin", "member"]) }, async ({ user: i, role }) => {
        const last = role === "member" && this.wouldBeLastAdmin(i);
        try {
          await new ChangeRole({ userRepository: this.userRepository }).execute({ actingRole: "admin", tenantId: TENANT, targetUserId: `u${i}`, newRole: role });
          if (last) this.violations.push(`changeRole(u${i}) demoted the last admin`);
          this.m.users[i].role = role;
        } catch (e) {
          if (!(e instanceof LastAdminError) || !last) throw e;
        }
      }),
      action("requestReset", user, async ({ user: i }) => {
        const before = this.mails.length;
        await new RequestPasswordReset({ userRepository: this.userRepository, passwordResetRepository: this.resetRepo, secureTokenGenerator: this.gen, clock: this.clock, passwordResetTtlMs: RESET_TTL, emailSender: this.emailSender as never }).execute({ email: `u${i}@x.test` });
        const sent = this.mails.length - before;
        if (sent !== (this.m.users[i].status === "active" ? 1 : 0)) this.violations.push(`requestReset(u${i}) sent ${sent} mails`);
        if (sent === 1) this.m.resets.push({ user: i, expiresAt: this.now + RESET_TTL, used: false, token: this.mails[this.mails.length - 1].token });
      }),
      action("resetPassword", { r: Gen.choice(() => this.m.resets.map((_, i) => i)), pw: Gen.choice([0, 1, 2, -1]) }, async ({ r, pw }) => {
        const newPassword = pw < 0 ? SHORT : PASSWORDS[pw];
        const mr = this.m.resets[r];
        const mu = this.m.users[mr.user];
        const uc = new ResetPassword({ passwordResetRepository: this.resetRepo, userRepository: this.userRepository, passwordHasher: this.hasher, sessionStore: this.sessionStore, clock: this.clock });
        try {
          const res = await uc.execute({ token: mr.token, newPassword });
          const expectOk = !mr.used && this.now < mr.expiresAt && mu.status === "active";
          if (res.ok !== expectOk) { this.violations.push(`resetPassword ok=${res.ok} expected ${expectOk}`); return; }
          if (!res.ok) return;
          mr.used = true;
          mu.password = newPassword;
          for (const t of this.m.tokens) if (t.user === mr.user) t.revoked = true;
        } catch (e) {
          if (!(e instanceof ValidationError) || newPassword !== SHORT) throw e;
        }
      }).when(() => this.m.resets.length > 0),
      action("advance", { ms: Gen.int(0, 1500) }, ({ ms }) => { this.now += ms * 2; }),
      action("resolve", { t: tok() }, async ({ t }) => {
        await this.checkToken(t);
      }).when(() => this.rawTokens.length > 0),
    ];
  }

  async checkToken(i: number) {
    const mt = this.m.tokens[i];
    const mu = this.m.users[mt.user];
    const res = await new ResolveSession({ sessionStore: this.sessionStore, clock: this.clock }).execute({ token: this.rawTokens[i] });
    const expectOk = !mt.revoked && this.now < mt.expiresAt && mu.status === "active";
    if (res.ok !== expectOk) this.violations.push(`resolve(token ${i}) ok=${res.ok} expected ${expectOk}`);
    else if (res.ok && (res.role !== mu.role || res.userId !== `u${mt.user}` || res.tenantId !== TENANT)) this.violations.push(`resolve(token ${i}) returned role ${res.role}, expected current ${mu.role}`);
  }

  async check(c: C) {
    for (let i = 0; i < this.rawTokens.length; i++) await this.checkToken(i);
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new SessionCredentialLifecycleLaw());
