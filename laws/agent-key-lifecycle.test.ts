// lexlegis law: agent_note_key lifecycle (spec-agent-notes.md R7, R9, R9a, R9b; D13). The REAL accounts use cases
// (IssueAgentKey, RevokeAgentKey, RevokeAllAgentKeysForUser, RemoveMember) and the REAL identity AgentKeyResolver run over
// ONE mutable in-memory key table that stands in for identity.agent_key (the Pg adapters' semantics: issue retires expired
// rows then takes a free one of two slots, else AgentKeyLimitReachedError; revoke/revoke-all set status 'revoked'),
// a mutable user table and session table, and an injectable clock.
// Concurrency: every port call first awaits a gate. Operations (issue, remove-member, revoke) are STARTED by one action and
// advanced one port call at a time by another, so issue/revoke-all/remove-member interleave in any order; the effect of a
// port call is atomic (no await between its read and write), like one SQL statement. RemoveMember's two settled steps
// (key revoke-all, session revoke) can each be made to fail.
// Model: users {role, status}, keys {user, token, expiresAt, status, touches}, sessions {user, revoked}.
// Properties:
//  - at no point does a user hold more than two active unexpired keys (R7);
//  - a revoked or expired key never resolves, an active unexpired one resolves to its user and display name (R9);
//  - once RemoveMember's updateStatus has run, BOTH the key step and the session step are attempted whichever one fails,
//    sessions end revoked unless the session step itself failed, and the right error surfaces (R9a);
//  - at quiescence a suspended user whose revoke-all succeeded holds no active key, however late an IssueAgentKey landed
//    (commit-then-recheck, R9a);
//  - a member can revoke only their own key; an admin any (D13);
//  - last_used_at is touched exactly once per successful resolve and never on a failed one (R9b).
// Limit: a failing step fails BEFORE its effect (no throw-after-write); clock steps are multiples of 1000 and key TTL is
// odd, so "now == expiresAt" is covered by the resolver's own unit tests.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { IssueAgentKey } from "../packages/accounts/src/app/issue-agent-key.ts";
import { RemoveMember } from "../packages/accounts/src/app/remove-member.ts";
import { RevokeAgentKey } from "../packages/accounts/src/app/revoke-agent-key.ts";
import { RevokeAllAgentKeysForUser } from "../packages/accounts/src/app/revoke-all-agent-keys-for-user.ts";
import { AgentKeyRevokeAllFailedError, ForbiddenError } from "../packages/accounts/src/domain/errors.ts";
import type { Role } from "../packages/accounts/src/domain/role.ts";
import { AgentKeyLimitReachedError } from "../packages/identity/src/domain/agent-key-issuer.ts";
import { hashAgentKey } from "../packages/identity/src/domain/hash-token.ts";
import { AgentKeyResolver } from "../packages/identity/src/app/agent-key-resolver.ts";

const TENANT = "t1";
const KEY_TTL = 4_000_001;
const ROLES: Role[] = ["admin", "member", "member"];
const uid = (i: number) => `u${i}`;

interface MKey { id: string; user: number; token: string; hash: string; expiresAt: number; status: "active" | "revoked"; touches: number }
interface MUser { role: Role; status: "active" | "suspended" }
interface RemoveOp { user: number; failKeys: boolean; failSessions: boolean; suspended: boolean; keyAttempts: number; sessionAttempts: number; keysDone: boolean; settled: boolean; error: unknown }

const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };

class AgentKeyLifecycleLaw extends Law {
  now = 0;
  seq = 0;
  users: MUser[] = [];
  keys: MKey[] = [];
  sessions: { user: number; revoked: boolean }[] = [];
  waiters: (() => void)[] = [];
  ops: Promise<void>[] = [];
  pending = 0;
  removes: RemoveOp[] = [];
  /** users for whom a revoke-all key step has completed successfully */
  revokedAll = new Set<number>();
  violations: string[] = [];
  saved: Record<string, unknown> = {};

  gate() { return new Promise<void>((r) => { this.waiters.push(r); }); }
  activeUnexpired = (u: number) => this.keys.filter((k) => k.user === u && k.status === "active" && k.expiresAt > this.now);

  // ---- ports (each effect atomic after its gate) ----
  userRepository = {
    findById: async (_t: string, id: string) => {
      await this.gate();
      const i = Number(id.slice(1));
      const u = this.users[i];
      return u ? { id, tenantId: TENANT, email: `${id}@x.test`, role: u.role, status: u.status } : null;
    },
    updateStatus: async (_t: string, id: string, status: "active" | "suspended") => {
      await this.gate();
      this.users[Number(id.slice(1))].status = status;
    },
  };
  issuer = {
    issue: async (i: { tenantId: string; userId: string; displayName: string }) => {
      await this.gate();
      const u = Number(i.userId.slice(1));
      for (const k of this.keys) if (k.user === u && k.status === "active" && k.expiresAt <= this.now) k.status = "revoked";
      if (this.activeUnexpired(u).length >= 2) throw new AgentKeyLimitReachedError();
      const n = this.seq++;
      const token = `knk_${n}`;
      const k: MKey = { id: `k${n}`, user: u, token, hash: hashAgentKey(token).toString("hex"), expiresAt: this.now + KEY_TTL, status: "active", touches: 0 };
      this.keys.push(k);
      return { id: k.id, token, tenantId: TENANT, userId: i.userId, displayName: i.displayName, expiresAt: new Date(k.expiresAt).toISOString() };
    },
  };
  lister = {
    list: async (i: { tenantId: string; userId?: string }) => {
      await this.gate();
      return this.keys.filter((k) => i.userId === undefined || k.user === Number(i.userId.slice(1))).map((k) => ({ id: k.id, userId: uid(k.user) }));
    },
  };
  revoker = {
    revoke: async (i: { keyId: string }) => {
      await this.gate();
      const k = this.keys.find((x) => x.id === i.keyId);
      if (k) k.status = "revoked";
    },
  };
  store = {
    findByKeyHash: async (h: Buffer) => {
      const k = this.keys.find((x) => x.hash === h.toString("hex"));
      return k ? { tenantId: TENANT, userId: uid(k.user), displayName: `name-${k.user}`, status: k.status, expiresAt: new Date(k.expiresAt).toISOString() } : null;
    },
    touchLastUsed: async (i: { keyHash: Buffer }) => { this.keys.find((x) => x.hash === i.keyHash.toString("hex"))!.touches++; },
  };
  resolver = new AgentKeyResolver(this.store as never, { resolve: async () => ({ ok: true, dbTarget: null }) } as never, { add: () => undefined } as never, () => this.now);

  given() {     this.now = 0; this.seq = 0; this.keys = []; this.waiters = []; this.ops = []; this.pending = 0; this.removes = []; this.revokedAll = new Set(); this.violations = [];
    this.users = ROLES.map((role) => ({ role, status: "active" as const }));
    this.sessions = [0, 1, 2].flatMap((user) => [{ user, revoked: false }, { user, revoked: false }]);
  }
  beforeRun() {
    this.saved = { info: console.info, error: console.error, warn: console.warn };
    console.info = console.error = console.warn = () => undefined;
  }
  afterRun() {
    Object.assign(console, this.saved);
  }

  start(p: Promise<unknown>) { this.pending++; this.ops.push(p.then(() => undefined, () => undefined).then(() => { this.pending--; })); }

  invariants(where: string) {
    for (let u = 0; u < 3; u++) if (this.activeUnexpired(u).length > 2) this.violations.push(`${where}: user ${u} holds ${this.activeUnexpired(u).length} active keys`);
  }

  async checkResolve(k: MKey) {
    const before = k.touches;
    const res = await this.resolver.resolve({ kind: "agent_note_key", token: k.token });
    await flush(); // let the fire-and-forget touch settle
    const want = k.status === "active" && k.expiresAt > this.now;
    if (res.ok !== want) this.violations.push(`resolve(${k.id}) ok=${res.ok}, expected ${want} (status ${k.status}, expires ${k.expiresAt}, now ${this.now})`);
    if (res.ok && (res.principal.subject !== `user:${uid(k.user)}` || res.displayName !== `name-${k.user}`)) this.violations.push(`resolve(${k.id}) wrong principal ${JSON.stringify(res)}`);
    if (!res.ok && res.reason !== "unauthenticated") this.violations.push(`resolve(${k.id}) failed with ${res.reason}`);
    const touched = k.touches - before;
    if (touched !== (want ? 1 : 0)) this.violations.push(`resolve(${k.id}) touched last_used_at ${touched}x, expected ${want ? 1 : 0}`);
  }

  settleRemove(op: RemoveOp) {
    op.settled = true;
    if (!op.suspended) return;
    if (op.keyAttempts !== 1 || op.sessionAttempts !== 1) this.violations.push(`removeMember(u${op.user}) attempts keys=${op.keyAttempts} sessions=${op.sessionAttempts} (failKeys=${op.failKeys}, failSessions=${op.failSessions})`);
    const sessionsRevoked = this.sessions.filter((s) => s.user === op.user).every((s) => s.revoked);
    if (!op.failSessions && !sessionsRevoked) this.violations.push(`removeMember(u${op.user}) left a session alive (failKeys=${op.failKeys})`);
    const wantErr = op.failKeys ? AgentKeyRevokeAllFailedError : op.failSessions ? Error : null;
    if (wantErr === null && op.error !== null) this.violations.push(`removeMember(u${op.user}) threw ${String(op.error)} with nothing failing`);
    if (wantErr !== null && !(op.error instanceof wantErr)) this.violations.push(`removeMember(u${op.user}) error ${String(op.error)}, expected ${wantErr.name}`);
    if (op.failKeys && op.error instanceof AgentKeyRevokeAllFailedError === false) this.violations.push("a failed key revoke-all must surface AgentKeyRevokeAllFailedError");
  }

  actions() {
    const user = { user: Gen.int(0, 2) };
    const key = () => Gen.choice(() => this.keys.map((_, i) => i));
    return [
      action("startIssue", user, ({ user: u }) => {
        const uc = new IssueAgentKey({ agentKeyIssuer: this.issuer as never, agentKeyRevoker: this.revoker as never, userRepository: this.userRepository as never });
        this.start(uc.execute({ actingRole: this.users[u].role, actingUserId: uid(u), tenantId: TENANT }));
      }),
      action("startRemove", { ...user, failKeys: Gen.bool(), failSessions: Gen.bool() }, ({ user: u, failKeys, failSessions }) => {
        const op: RemoveOp = { user: u, failKeys, failSessions, suspended: false, keyAttempts: 0, sessionAttempts: 0, keysDone: false, settled: false, error: null };
        this.removes.push(op);
        const repo = { updateStatus: async (t: string, id: string, s: "suspended") => { await this.userRepository.updateStatus(t, id, s); op.suspended = true; } };
        const keyRevoker = {
          revokeAllForUser: async (i: { userId: string }) => {
            op.keyAttempts++;
            await this.gate();
            if (failKeys) throw new Error("identity down");
            for (const k of this.keys) if (k.user === Number(i.userId.slice(1)) && k.status === "active") k.status = "revoked";
            this.revokedAll.add(u);
            return 0;
          },
        };
        const sessionStore = {
          revokeAllForUser: async () => {
            op.sessionAttempts++;
            await this.gate();
            if (failSessions) throw new Error("session store down");
            for (const s of this.sessions) if (s.user === u) s.revoked = true;
          },
        };
        const uc = new RemoveMember({ userRepository: repo as never, sessionStore: sessionStore as never, revokeAgentKeys: new RevokeAllAgentKeysForUser({ agentKeyUserRevoker: keyRevoker }) });
        this.start(uc.execute({ actingRole: "admin", tenantId: TENANT, targetUserId: uid(u) }).then(() => this.settleRemove(op), (e) => { op.error = e; this.settleRemove(op); }));
      }),
      action("startRevoke", { k: key(), by: Gen.int(0, 2) }, ({ k, by }) => {
        const target = this.keys[k];
        const uc = new RevokeAgentKey({ agentKeyRevoker: this.revoker as never, agentKeyLister: this.lister as never });
        const allowed = this.users[by].role === "admin" || target.user === by;
        this.start(uc.execute({ actingRole: this.users[by].role, actingUserId: uid(by), tenantId: TENANT, keyId: target.id }).then(
          () => { if (!allowed) this.violations.push(`u${by} revoked ${target.id} owned by u${target.user}`); },
          (e) => { if (allowed || !(e instanceof ForbiddenError)) this.violations.push(`revoke(${target.id}) by u${by} failed unexpectedly: ${String(e)}`); },
        ));
      }).when(() => this.keys.length > 0),
      action("releaseGate", { pick: Gen.int(0, 1000) }, async ({ pick }) => {
        const [w] = this.waiters.splice(pick % this.waiters.length, 1);
        w();
        await flush();
        this.invariants("releaseGate");
      }).when(() => this.waiters.length > 0),
      action("drainAll", {}, async () => {
        while (this.waiters.length > 0) { this.waiters.shift()!(); await flush(); this.invariants("drainAll"); }
      }).when(() => this.waiters.length > 0),
      action("advance", { s: Gen.int(0, 2500) }, ({ s }) => { this.now += s * 1000; this.invariants("advance"); }),
      action("resolve", { k: key() }, async ({ k }) => { await this.checkResolve(this.keys[k]); }).when(() => this.keys.length > 0),
    ];
  }

  // Runs after EVERY action (and before the first), so it must not advance operations: resolves are side-effect free, and the
  // end-state property is asserted whenever nothing is in flight.
  async check(c: C) {
    for (const k of [...this.keys]) await this.checkResolve(k);
    if (this.pending === 0) {
      // R9a commit-then-recheck: after a successful revoke-all of a suspended user nothing active survives, however late the issue.
      for (const u of this.revokedAll) if (this.users[u].status === "suspended" && this.keys.some((k) => k.user === u && k.status === "active")) this.violations.push(`suspended user ${u} (revoke-all succeeded) still holds active keys ${this.keys.filter((k) => k.user === u && k.status === "active").map((k) => k.id)}`);
    }
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new AgentKeyLifecycleLaw());
