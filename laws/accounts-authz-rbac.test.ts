// lexlegis law: RBAC of accounts/app (spec-accounts.md "Authorization model" + "last admin" invariant +
// invitations). Every actor is a real session resolved through ResolveSession (role and status are the
// CURRENT row, as in the HTTP layer), so a demoted or removed admin acts with what the server sees now.
// The real use cases (InviteMember, RevokeInvitation, ChangeRole, RemoveMember, ListMembers,
// AcceptInvitation, ResolveSession) run over small MUTABLE in-memory ports whose semantics follow the
// port contracts (InvitationRepository.insert/accept, UserRepository.updateRole/updateStatus).
// Properties, over any sequence of role changes, removals, invitations and clock steps:
//  - an actor whose current role is member gets ForbiddenError from every admin-only action and nothing changes;
//  - the last active admin can be neither demoted nor removed, by anyone (the tenant keeps >= 1 admin);
//  - an invitation token works once and only until it expires; revoked / superseded / orphaned ones never work;
//  - a password-reset token works once, only until it expires, never for a removed user, and a successful reset
//    revokes the user's old session (the old token stops resolving). Single tenant: cross-tenant isolation is
//    not this law's subject (see the tenancy / isolation laws).
//  - AgentKey (spec-agent-notes.md D13): ListAgentKeys returns every key of the tenant to an admin and exactly the
//    actor's own keys to a member; RevokeAgentKey lets a member revoke only their own keys (another's, or an unknown
//    id, is ForbiddenError and nothing changes) and an admin any key (an unknown id is an idempotent no-op).
//  - AgentNote (spec-shared-memory.md D6): DeleteAgentNoteByRef pushes exactly one delete for `<authorUuid>/<key>` for
//    an admin and is ForbiddenError for a member, with nothing pushed.
//  - MemoryCosting (plan-agent-memory.md Phase 4): UpdateMemoryCosting reaches the settings port exactly once for an
//    admin and is ForbiddenError for a member with the port untouched.
//  - Group (plan-memory-groups.md D8): CreateGroup reaches the repository exactly once for an admin and is ForbiddenError for
//    a member with nothing written; ListGroups returns every group to an admin and exactly the actor's own to a member.
// Limit: clock steps are even and the TTL odd, so "now == expiresAt" (valid in code) is never probed.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { AcceptInvitation } from "../packages/accounts/src/app/accept-invitation.ts";
import { ChangeRole } from "../packages/accounts/src/app/change-role.ts";
import { InviteMember } from "../packages/accounts/src/app/invite-member.ts";
import { ListMembers } from "../packages/accounts/src/app/list-members.ts";
import { RemoveMember } from "../packages/accounts/src/app/remove-member.ts";
import { RequestPasswordReset } from "../packages/accounts/src/app/request-password-reset.ts";
import { ResetPassword } from "../packages/accounts/src/app/reset-password.ts";
import { ResolveSession } from "../packages/accounts/src/app/resolve-session.ts";
import { RevokeInvitation } from "../packages/accounts/src/app/revoke-invitation.ts";
import { DeleteAgentNoteByRef } from "../packages/accounts/src/app/delete-agent-note-by-ref.ts";
import { UpdateMemoryCosting } from "../packages/accounts/src/app/update-memory-costing.ts";
import { CreateGroup, ListGroups } from "../packages/accounts/src/app/groups.ts";
import { ListAgentKeys } from "../packages/accounts/src/app/list-agent-keys.ts";
import { RevokeAgentKey } from "../packages/accounts/src/app/revoke-agent-key.ts";
import { EmailAlreadyInUseError, ForbiddenError, LastAdminError, ValidationError } from "../packages/accounts/src/domain/errors.ts";
import { hashOpaqueToken } from "../packages/accounts/src/domain/hash-token.ts";
import type { Invitation } from "../packages/accounts/src/domain/invitation.ts";
import type { PasswordReset } from "../packages/accounts/src/domain/password-reset.ts";
import type { Role } from "../packages/accounts/src/domain/role.ts";
import type { Session } from "../packages/accounts/src/domain/session.ts";
import type { User } from "../packages/accounts/src/domain/user.ts";

const TENANT = "t1";
const INVITE_TTL = 3001;
const RESET_TTL = 2003;
const SESSION_TTL = 1_000_000_000;
const EMAILS = ["e0@x.test", "e1@x.test", "u1@x.test"]; // u1@x.test is already a member: accept must fail
const ROLES: Role[] = ["admin", "member"];

interface MUser { role: Role; status: "active" | "suspended"; token: string }
interface MReset { token: string; user: number; expiresAt: number; used: boolean }
interface MInv { token: string; email: string; role: Role; sender: number; expiresAt: number; state: "pending" | "accepted" | "revoked" }

class AccountsAuthzRbacLaw extends Law {
  now = 0;
  seq = 0;
  users: User[] = [];
  sessions: Session[] = [];
  invitations: Invitation[] = [];
  mails: { email: string; token: string }[] = [];
  m: MUser[] = [];
  invs: MInv[] = [];
  violations: string[] = [];
  resets: PasswordReset[] = [];
  rsts: MReset[] = [];
  keys: { id: string; userId: string; revoked: boolean }[] = [];
  revokeCalls = 0;

  clock = { now: () => new Date(this.now) };
  gen = { next: () => `tok-${this.seq++}` };
  hasher = { hash: async (p: string) => `h:${p}`, verify: async (p: string, h: string) => h === `h:${p}` };
  hex = (b: Buffer) => b.toString("hex");
  emailSender = { send: async (email: string, _k: string, data: { token: string }) => { this.mails.push({ email, token: data.token }); } };

  guardLastAdmin(t: string, id: string) {
    const admins = this.users.filter((u) => u.status === "active" && u.role === "admin");
    if (admins.length === 1 && admins[0].id === id) throw new LastAdminError(t);
  }
  userRepository = {
    findByEmail: async (email: string) => this.users.find((u) => u.email === email) ?? null,
    findById: async (_t: string, id: string) => this.users.find((u) => u.id === id) ?? null,
    updatePasswordHash: async (_t: string, id: string, h: string) => {
      const u = this.users.find((x) => x.id === id);
      if (u) u.passwordHash = h;
    },
    findActiveByTenantId: async () => this.users.filter((u) => u.status === "active"),
    updateRole: async (t: string, id: string, role: Role) => {
      if (role === "member") this.guardLastAdmin(t, id);
      const u = this.users.find((x) => x.id === id);
      if (u) u.role = role;
    },
    updateStatus: async (t: string, id: string, status: "active" | "suspended") => {
      if (status === "suspended") this.guardLastAdmin(t, id);
      const u = this.users.find((x) => x.id === id);
      if (u) u.status = status;
    },
  };

  sessionStore = {
    insert: async (i: { userId: string; tenantId: string; tokenHash: Buffer; expiresAt: string }) => {
      const s: Session = { id: `s${this.sessions.length}`, userId: i.userId, tenantId: i.tenantId, tokenHash: this.hex(i.tokenHash), createdAt: "", expiresAt: i.expiresAt, revokedAt: null };
      this.sessions.push(s);
      return s;
    },
    findByTokenHashWithUser: async (h: Buffer) => {
      const session = this.sessions.find((s) => s.tokenHash === this.hex(h));
      const user = session && this.users.find((u) => u.id === session.userId);
      return session && user ? { session, user: { id: user.id, tenantId: user.tenantId, email: user.email, role: user.role, status: user.status } } : null;
    },
    revokeAllForUser: async (_t: string, uid: string) => {
      for (const s of this.sessions) if (s.userId === uid && !s.revokedAt) s.revokedAt = new Date(this.now).toISOString();
    },
  };

  passwordResetRepository = {
    insert: async (i: { tenantId: string; userId: string; tokenHash: Buffer; expiresAt: string }) => {
      const r: PasswordReset = { id: `r${this.resets.length}`, tenantId: i.tenantId, userId: i.userId, tokenHash: this.hex(i.tokenHash), status: "pending", expiresAt: i.expiresAt, createdAt: "" };
      this.resets.push(r);
      return r;
    },
    findByTokenHash: async (h: Buffer) => this.resets.find((r) => r.tokenHash === this.hex(h)) ?? null,
    markUsed: async (_t: string, id: string) => {
      const r = this.resets.find((x) => x.id === id);
      if (r) r.status = "used";
    },
  };

  // Port contracts: list({userId?}) filters by owner when given (revoked keys included, status says so); revoke is idempotent.
  agentKeyLister = {
    list: async ({ userId }: { tenantId: string; userId?: string }) =>
      this.keys.filter((k) => userId === undefined || k.userId === userId).map((k) => ({ id: k.id, tenantId: TENANT, userId: k.userId, displayName: k.userId, status: k.revoked ? "revoked" : "active", createdAt: "", expiresAt: "", lastUsedAt: null })),
  };
  groupRows: Array<{ id: string; members: Set<string> }> = [];
  groupRepo = {
    create: async ({ name }: { name: string }) => {
      const row = { id: `grp-${name}`, members: new Set<string>() };
      this.groupRows.push(row);
      return { id: row.id, tenantId: TENANT, name, source: "local", externalId: null, createdBy: null, createdAt: "", updatedAt: "" };
    },
    listAll: async () => this.groupRows.map((g) => ({ id: g.id, memberCount: g.members.size })),
    listForUser: async (_t: string, userId: string) => this.groupRows.filter((g) => g.members.has(userId)).map((g) => ({ id: g.id, memberCount: g.members.size })),
  };
  costingWrites = 0;
  memoryCostingAdmin = {
    get: async () => ({}) as never,
    set: async () => { this.costingWrites++; return {} as never; },
  };
  agentKeyRevoker = {
    revoke: async ({ keyId }: { tenantId: string; keyId: string }) => {
      this.revokeCalls++;
      const k = this.keys.find((x) => x.id === keyId);
      if (k) k.revoked = true;
    },
  };

  senderIsActiveAdmin(id: string) {
    const u = this.users.find((x) => x.id === id);
    return !!u && u.role === "admin" && u.status === "active";
  }
  invitationRepository = {
    insert: async (i: { tenantId: string; email: string; role: Role; invitedByUserId: string; tokenHash: Buffer; expiresAt: string }) => {
      if (!this.senderIsActiveAdmin(i.invitedByUserId)) throw new ForbiddenError("invite", "Member");
      for (const v of this.invitations) if (v.email === i.email && v.status === "pending") v.status = "revoked";
      const inv: Invitation = { id: `i${this.invitations.length}`, tenantId: i.tenantId, email: i.email, role: i.role, invitedByUserId: i.invitedByUserId, tokenHash: this.hex(i.tokenHash), status: "pending", expiresAt: i.expiresAt, createdAt: "" };
      this.invitations.push(inv);
      return inv;
    },
    findByTokenHash: async (h: Buffer) => this.invitations.find((v) => v.tokenHash === this.hex(h)) ?? null,
    findById: async (_t: string, id: string) => this.invitations.find((v) => v.id === id) ?? null,
    accept: async (inv: { id: string }, passwordHash: string) => {
      const v = this.invitations.find((x) => x.id === inv.id)!;
      const newest = this.invitations.filter((x) => x.email === v.email).at(-1) === v;
      if (v.status !== "pending" || new Date(v.expiresAt) < this.clock.now() || !newest || !this.senderIsActiveAdmin(v.invitedByUserId)) return null;
      if (this.users.some((u) => u.email === v.email)) throw new EmailAlreadyInUseError(v.email);
      v.status = "accepted";
      const u: User = { id: `u${this.users.length}`, tenantId: TENANT, email: v.email, passwordHash, role: v.role, status: "active", createdAt: "", updatedAt: "" };
      this.users.push(u);
      return u;
    },
    updateStatus: async (_t: string, id: string, status: Invitation["status"]) => {
      const v = this.invitations.find((x) => x.id === id);
      if (v && v.status === "pending") v.status = status;
    },
  };

  async seedUser(role: Role) {
    const i = this.users.length;
    this.users.push({ id: `u${i}`, tenantId: TENANT, email: `u${i}@x.test`, passwordHash: "h:x", role, status: "active", createdAt: "", updatedAt: "" });
    const token = `seed-${i}`;
    await this.sessionStore.insert({ userId: `u${i}`, tenantId: TENANT, tokenHash: hashOpaqueToken(token), expiresAt: new Date(SESSION_TTL).toISOString() });
    this.m.push({ role, status: "active", token });
  }

  override async beforeRun() {
    this.now = 0; this.seq = 0; this.sessions = []; this.invitations = []; this.mails = [];
    this.users = []; this.m = []; this.invs = []; this.violations = []; this.resets = []; this.rsts = []; this.keys = []; this.revokeCalls = 0;
    for (const r of ["admin", "member", "member"] as Role[]) await this.seedUser(r);
  }
  given() {}

  resolve(token: string) { return new ResolveSession({ sessionStore: this.sessionStore as never, clock: this.clock }).execute({ token }); }
  activeAdmins() { return this.m.filter((u) => u.status === "active" && u.role === "admin").length; }
  isSoleAdmin(i: number) { const u = this.m[i]; return !!u && u.status === "active" && u.role === "admin" && this.activeAdmins() === 1; }

  /** Runs an admin-only call as actor `a`, with the role the server resolves now. Returns true on success. */
  async asActor(a: number, label: string, expectedWhenAdmin: (role: Role) => string, run: (role: Role) => Promise<unknown>): Promise<boolean> {
    const actor = this.m[a % this.m.length];
    const res = await this.resolve(actor.token);
    if (res.ok !== (actor.status === "active") || (res.ok && res.role !== actor.role)) {
      this.violations.push(`${label}: resolve ok=${res.ok} role=${res.ok ? res.role : "-"} vs model ${actor.status}/${actor.role}`);
      return false;
    }
    if (!res.ok) return false; // a suspended actor never reaches a use case
    const expected = res.role === "member" ? "ForbiddenError" : expectedWhenAdmin(res.role);
    let got = "ok";
    try { await run(res.role); } catch (e) { got = (e as Error).name; }
    if (got !== expected) this.violations.push(`${label} as ${res.role}: expected ${expected}, got ${got}`);
    return got === "ok";
  }

  actions() {
    const actor = { a: Gen.int(0, 9) };
    const target = { t: Gen.int(0, 9) };
    const inv = { v: Gen.int(0, 9) };
    const targetIdx = (t: number) => t % this.m.length;
    return [
      action("changeRole", { ...actor, ...target, role: Gen.choice(ROLES) }, async ({ a, t, role }) => {
        const ti = targetIdx(t);
        const ok = await this.asActor(a, `changeRole(u${ti} -> ${role})`, () => (role === "member" && this.isSoleAdmin(ti) ? "LastAdminError" : "ok"),
          (r) => new ChangeRole({ userRepository: this.userRepository as never }).execute({ actingRole: r, tenantId: TENANT, targetUserId: `u${ti}`, newRole: role }));
        if (ok) this.m[ti].role = role;
      }),
      action("removeMember", { ...actor, ...target }, async ({ a, t }) => {
        const ti = targetIdx(t);
        const ok = await this.asActor(a, `removeMember(u${ti})`, () => (this.isSoleAdmin(ti) ? "LastAdminError" : "ok"),
          (r) => new RemoveMember({ userRepository: this.userRepository as never, sessionStore: this.sessionStore as never }).execute({ actingRole: r, tenantId: TENANT, targetUserId: `u${ti}` }));
        if (ok) this.m[ti].status = "suspended";
      }),
      action("listMembers", actor, async ({ a }) => {
        const actorM = this.m[a % this.m.length];
        const res = await this.resolve(actorM.token);
        if (!res.ok) return;
        const list = await new ListMembers({ userRepository: this.userRepository as never }).execute({ actingRole: res.role, tenantId: TENANT });
        if (list.length !== this.m.filter((u) => u.status === "active").length || list.some((u) => "passwordHash" in u)) this.violations.push("listMembers: wrong roster or leaked passwordHash");
      }),
      action("invite", { ...actor, e: Gen.int(0, EMAILS.length - 1), role: Gen.choice(ROLES) }, async ({ a, e, role }) => {
        const before = this.mails.length;
        const actorIdx = a % this.m.length;
        const ok = await this.asActor(a, `invite(${EMAILS[e]})`, () => "ok",
          (r) => new InviteMember({ invitationRepository: this.invitationRepository as never, secureTokenGenerator: this.gen, clock: this.clock, invitationTtlMs: INVITE_TTL, emailSender: this.emailSender as never })
            .execute({ actingUserId: `u${actorIdx}`, actingRole: r, tenantId: TENANT, email: EMAILS[e], role }));
        if (!ok) { if (this.mails.length !== before) this.violations.push("invite: mail sent for a rejected invite"); return; }
        for (const i of this.invs) if (i.email === EMAILS[e] && i.state === "pending") i.state = "revoked";
        this.invs.push({ token: this.mails[this.mails.length - 1].token, email: EMAILS[e], role, sender: actorIdx, expiresAt: this.now + INVITE_TTL, state: "pending" });
      }),
      action("revokeInvitation", { ...actor, ...inv }, async ({ a, v }) => {
        const iv = this.invs[v % this.invs.length];
        const idx = this.invs.indexOf(iv);
        const ok = await this.asActor(a, `revokeInvitation(#${idx})`, () => "ok",
          (r) => new RevokeInvitation({ invitationRepository: this.invitationRepository as never }).execute({ actingRole: r, tenantId: TENANT, invitationId: `i${idx}` }));
        if (ok && iv.state === "pending") iv.state = "revoked";
      }).when(() => this.invs.length > 0),
      action("accept", { ...inv, goodPw: Gen.bool() }, async ({ v, goodPw }) => {
        const iv = this.invs[v % this.invs.length];
        const sender = this.m[iv.sender];
        const live = iv.state === "pending" && this.now <= iv.expiresAt && sender.role === "admin" && sender.status === "active";
        const taken = this.users.some((u) => u.email === iv.email);
        const expected = !goodPw ? "ValidationError" : !live ? "invalid" : taken ? "EmailAlreadyInUseError" : "ok";
        let got = "ok";
        try {
          const res = await new AcceptInvitation({ invitationRepository: this.invitationRepository as never, sessionStore: this.sessionStore as never, passwordHasher: this.hasher, secureTokenGenerator: this.gen, clock: this.clock, sessionTtlMs: SESSION_TTL })
            .execute({ token: iv.token, password: goodPw ? "correct-horse" : "short" });
          if (!res.ok) got = "invalid";
          else { iv.state = "accepted"; this.m.push({ role: iv.role, status: "active", token: res.token }); }
        } catch (e) {
          got = (e as Error).name;
          if (!(e instanceof ValidationError) && !(e instanceof EmailAlreadyInUseError)) throw e;
        }
        if (got !== expected) this.violations.push(`accept(#${this.invs.indexOf(iv)} ${iv.state}) expected ${expected}, got ${got}`);
      }).when(() => this.invs.length > 0),
      action("requestReset", { u: Gen.int(0, 9) }, async ({ u }) => {
        const ti = targetIdx(u);
        const before = this.mails.length;
        await new RequestPasswordReset({ userRepository: this.userRepository as never, passwordResetRepository: this.passwordResetRepository as never, secureTokenGenerator: this.gen, clock: this.clock, passwordResetTtlMs: RESET_TTL, emailSender: this.emailSender as never })
          .execute({ email: this.users[ti].email });
        const sent = this.mails.length - before;
        if (this.m[ti].status !== "active") {
          if (sent !== 0) this.violations.push(`requestReset(u${ti}): token issued for a removed user`);
          return;
        }
        if (sent !== 1) { this.violations.push(`requestReset(u${ti}): ${sent} mails for an active user`); return; }
        this.rsts.push({ token: this.mails[this.mails.length - 1].token, user: ti, expiresAt: this.now + RESET_TTL, used: false });
      }),
      action("resetPassword", { r: Gen.int(0, 9), goodPw: Gen.bool() }, async ({ r, goodPw }) => {
        const rs = this.rsts[r % this.rsts.length];
        const idx = this.rsts.indexOf(rs);
        const target = this.m[rs.user];
        const live = !rs.used && this.now <= rs.expiresAt && target.status === "active";
        const expected = !goodPw ? "ValidationError" : live ? "ok" : "invalid";
        const pw = goodPw ? `new-horse-${idx}` : "short";
        const hashBefore = this.users[rs.user].passwordHash;
        let got = "ok";
        try {
          const res = await new ResetPassword({ passwordResetRepository: this.passwordResetRepository as never, userRepository: this.userRepository as never, passwordHasher: this.hasher, sessionStore: this.sessionStore as never, clock: this.clock })
            .execute({ token: rs.token, newPassword: pw });
          if (!res.ok) got = "invalid";
        } catch (e) {
          got = (e as Error).name;
          if (!(e instanceof ValidationError)) throw e;
        }
        if (got !== expected) this.violations.push(`resetPassword(#${idx} used=${rs.used}) expected ${expected}, got ${got}`);
        const hashAfter = this.users[rs.user].passwordHash;
        if (got === "ok") {
          rs.used = true;
          if (hashAfter !== `h:${pw}`) this.violations.push("resetPassword: ok but password not changed");
          if ((await this.resolve(target.token)).ok) this.violations.push("resetPassword: old session still resolves");
          // Model a fresh login so the user can keep acting (session revocation is checked above).
          target.token = `login-${this.seq++}`;
          await this.sessionStore.insert({ userId: `u${rs.user}`, tenantId: TENANT, tokenHash: hashOpaqueToken(target.token), expiresAt: new Date(SESSION_TTL).toISOString() });
        } else if (hashAfter !== hashBefore) this.violations.push("resetPassword: rejected but password changed");
      }).when(() => this.rsts.length > 0),
      // Any tenant user may hold keys (issuance is not this law's subject); ids are unique.
      action("seedKey", { ...target }, ({ t }) => {
        this.keys.push({ id: `k${this.keys.length}`, userId: `u${targetIdx(t)}`, revoked: false });
      }).when(() => this.keys.length < 10),
      action("listAgentKeys", actor, async ({ a }) => {
        const idx = a % this.m.length;
        const res = await this.resolve(this.m[idx].token);
        if (!res.ok) return;
        const out = await new ListAgentKeys({ agentKeyLister: this.agentKeyLister as never }).execute({ actingRole: res.role, actingUserId: `u${idx}`, tenantId: TENANT });
        const expected = this.keys.filter((k) => res.role === "admin" || k.userId === `u${idx}`).map((k) => k.id).sort();
        if (JSON.stringify(out.map((k) => k.id).sort()) !== JSON.stringify(expected)) this.violations.push(`listAgentKeys as ${res.role} u${idx}: got [${out.map((k) => k.id)}] expected [${expected}]`);
      }),
      action("revokeAgentKey", { ...actor, k: Gen.int(0, 12) }, async ({ a, k }) => {
        const idx = a % this.m.length;
        const res = await this.resolve(this.m[idx].token);
        if (!res.ok) return;
        const keyId = `k${k}`; // may not exist (>= keys.length)
        const key = this.keys.find((x) => x.id === keyId);
        const before = JSON.stringify(this.keys);
        const expected = res.role === "admin" || key?.userId === `u${idx}` ? "ok" : "ForbiddenError";
        let got = "ok";
        try {
          await new RevokeAgentKey({ agentKeyRevoker: this.agentKeyRevoker as never, agentKeyLister: this.agentKeyLister as never }).execute({ actingRole: res.role, actingUserId: `u${idx}`, tenantId: TENANT, keyId });
        } catch (e) { got = (e as Error).name; }
        if (got !== expected) this.violations.push(`revokeAgentKey(${keyId}) as ${res.role} u${idx}: expected ${expected}, got ${got}`);
        const after = JSON.stringify(this.keys);
        if (expected === "ForbiddenError" && after !== before) this.violations.push(`revokeAgentKey(${keyId}) forbidden but state changed`);
        if (expected === "ok" && key && !key.revoked) this.violations.push(`revokeAgentKey(${keyId}) ok but key still active`);
        if (expected === "ForbiddenError" && this.keys.some((x) => x.revoked !== JSON.parse(before).find((y: { id: string }) => y.id === x.id).revoked)) this.violations.push("forbidden revoke changed another key");
      }),
      action("updateMemoryCosting", actor, async ({ a }) => {
        const idx = a % this.m.length;
        const res = await this.resolve(this.m[idx].token);
        if (!res.ok) return;
        const before = this.costingWrites;
        let got = "ok";
        try {
          await new UpdateMemoryCosting({ memoryCostingAdmin: this.memoryCostingAdmin, expiryEnabled: true, auditLog: () => {} }).execute({ actingRole: res.role, actingUserId: `u${idx}`, tenantId: TENANT, patch: { observationsEnabled: true } });
        } catch (e) { got = (e as Error).name; }
        const expected = res.role === "admin" ? "ok" : "ForbiddenError";
        if (got !== expected) this.violations.push(`updateMemoryCosting as ${res.role}: expected ${expected}, got ${got}`);
        if (this.costingWrites !== before + (expected === "ok" ? 1 : 0)) this.violations.push(`updateMemoryCosting as ${res.role}: wrong number of port writes`);
      }),
      action("createGroup", actor, async ({ a }) => {
        const idx = a % this.m.length;
        const res = await this.resolve(this.m[idx].token);
        if (!res.ok) return;
        const before = this.groupRows.length;
        let got = "ok";
        try {
          await new CreateGroup({ groups: this.groupRepo as never }).execute({ actingRole: res.role, actingUserId: `u${idx}`, tenantId: TENANT, name: `g${this.seq++}` });
        } catch (e) { got = (e as Error).name; }
        const expected = res.role === "admin" ? "ok" : "ForbiddenError";
        if (got !== expected) this.violations.push(`createGroup as ${res.role}: expected ${expected}, got ${got}`);
        if (this.groupRows.length !== before + (expected === "ok" ? 1 : 0)) this.violations.push(`createGroup as ${res.role}: wrong number of repository writes`);
      }),
      action("seedGroupMember", { ...target }, ({ t }) => {
        if (this.groupRows.length > 0) this.groupRows[0].members.add(`u${targetIdx(t)}`);
      }).when(() => this.groupRows.length > 0),
      action("listGroups", actor, async ({ a }) => {
        const idx = a % this.m.length;
        const res = await this.resolve(this.m[idx].token);
        if (!res.ok) return;
        const out = await new ListGroups({ groups: this.groupRepo as never }).execute({ actingRole: res.role, actingUserId: `u${idx}`, tenantId: TENANT });
        const expected = this.groupRows.filter((g) => res.role === "admin" || g.members.has(`u${idx}`)).map((g) => g.id).sort();
        if (JSON.stringify(out.map((g) => g.id).sort()) !== JSON.stringify(expected)) this.violations.push(`listGroups as ${res.role} u${idx}: got [${out.map((g) => g.id)}] expected [${expected}]`);
      }),
      action("advance", { ms: Gen.int(0, 1500) }, ({ ms }) => { this.now += ms * 2; }),
    ];
  }

  async check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
    c.verify(this.activeAdmins() >= 1, "model lost its last active admin");
    const dbAdmins = this.users.filter((u) => u.status === "active" && u.role === "admin").length;
    c.verify(dbAdmins >= 1, "tenant has zero active admins");
    for (let i = 0; i < this.m.length; i++) {
      const u = this.users[i];
      c.verify(u.role === this.m[i].role && u.status === this.m[i].status, `u${i}: store ${u.role}/${u.status} vs model ${this.m[i].role}/${this.m[i].status}`);
    }
    c.verify(this.users.length === this.m.length, "user count differs from model (an invitation created a user twice or unexpectedly)");
  }
}

lawTest(() => new AccountsAuthzRbacLaw());
