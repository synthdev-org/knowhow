// lexlegis law (stateful property test), DATABASE-BACKED: the "last admin" invariant of accounts/
// (spec-accounts.md "The 'last admin' invariant"), checked over the REAL PgUserRepository +
// PgInvitationRepository + PgSessionStore and the REAL ChangeRole / RemoveMember / InviteMember /
// AcceptInvitation use cases. Only non-DB ports are faked (clock, token generator, password hasher,
// email sender; rule-testing rule 4).
//
// Model: a plain list of {id, email, role, status} plus a list of invitations. Properties:
//  - a tenant that starts with one active admin ALWAYS has >= 1 active admin;
//  - LastAdminError is thrown exactly when the target is the sole ACTIVE admin (and the action reduces it);
//  - a member acting gets ForbiddenError and nothing changes;
//  - every user's role/status in Postgres equals the model after every step.
// Sequential only (the concurrent race is covered by accounts-management.integration.test.ts).
//
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts. Without
// POSTGRES_DB (not "knowhow", containing "test") the file registers one skipped test and never connects.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { AcceptInvitation } from "../../packages/accounts/src/app/accept-invitation.ts";
import { ChangeRole } from "../../packages/accounts/src/app/change-role.ts";
import { InviteMember } from "../../packages/accounts/src/app/invite-member.ts";
import { RemoveMember } from "../../packages/accounts/src/app/remove-member.ts";
import { PgInvitationRepository } from "../../packages/accounts/src/adapters/postgres/pg-invitation-repository.ts";
import { PgSessionStore } from "../../packages/accounts/src/adapters/postgres/pg-session-store.ts";
import { PgUserRepository } from "../../packages/accounts/src/adapters/postgres/pg-user-repository.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

type Role = "admin" | "member";
interface MUser { id: string; email: string; role: Role; status: "active" | "suspended" }
interface MInv { token: string; email: string; role: Role; sender: MUser; state: "pending" | "accepted" | "revoked" }

const ROLES: Role[] = ["admin", "member"];

class LastAdminLaw extends Law {
  tx?: Tx;
  tenantId = "";
  tag = "";
  users: MUser[] = [];
  invs: MInv[] = [];
  problems: string[] = [];
  seq = 0;

  repo!: PgUserRepository;
  changeRole!: ChangeRole;
  removeMember!: RemoveMember;
  inviteMember!: InviteMember;
  acceptInvitation!: AcceptInvitation;

  override async beforeRun() {
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureSchemas(pool);
    this.tenantId = randomUUID();
    this.tag = randomUUID();
    await insertTenant(pool, this.tenantId, "last-admin");

    this.repo = new PgUserRepository(pool, pool);
    const invitationRepository = new PgInvitationRepository(pool, pool);
    const sessionStore = new PgSessionStore(pool, pool);
    const startedAt = Date.now(); // the invitation claim compares expires_at with the database's now()
    const clock = { now: () => new Date(startedAt) };
    const secureTokenGenerator = { next: () => `tok-${this.tag}-${this.seq++}` };
    const passwordHasher = { hash: async (p: string) => `h:${p}`, verify: async (p: string, h: string) => h === `h:${p}` };
    const emailSender = { send: async () => {} };

    this.changeRole = new ChangeRole({ userRepository: this.repo });
    this.removeMember = new RemoveMember({ userRepository: this.repo, sessionStore });
    this.inviteMember = new InviteMember({ invitationRepository, secureTokenGenerator, clock, invitationTtlMs: 86_400_000, emailSender });
    this.acceptInvitation = new AcceptInvitation({ invitationRepository, sessionStore, passwordHasher, secureTokenGenerator, clock, sessionTtlMs: 3_600_000 });

    // The tenant starts with exactly one active admin (the law's precondition), created via the real repository.
    const seed = await this.repo.insert({ tenantId: this.tenantId, email: this.email(0), passwordHash: "h:seed-password", role: "admin" });
    this.users = [{ id: seed.id, email: this.email(0), role: "admin", status: "active" }];
    this.invs = [];
    this.problems = [];
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  override runs() { return 40; }
  override maxActions() { return 14; }

  given() {}

  email(i: number): string {
    return `u${i}@law-${this.tag}.test`;
  }

  active(): MUser[] {
    return this.users.filter((u) => u.status === "active");
  }

  private isSoleActiveAdmin(u: MUser | undefined): boolean {
    return !!u && u.role === "admin" && u.status === "active" && this.users.filter((x) => x.role === "admin" && x.status === "active").length === 1;
  }

  // Real rule (writeAdminStanding): a role/status write revokes the user's pending invitations unless they were and stay an active admin.
  private revokeSentUnlessStillAdmin(u: MUser, stillAdmin: boolean): void {
    if (stillAdmin) return;
    for (const i of this.invs) if (i.sender === u && i.state === "pending") i.state = "revoked";
  }

  private async attempt(label: string, expected: string, run: () => Promise<unknown>): Promise<boolean> {
    let got = "ok";
    try {
      const r = (await run()) as { ok?: boolean } | undefined;
      if (r && r.ok === false) got = "invalid";
    } catch (e) {
      got = (e as Error).name;
    }
    if (got !== expected) this.problems.push(`${label}: expected ${expected}, got ${got}`);
    return got === "ok";
  }

  actions() {
    const actor = { actor: Gen.int(0, 9) };
    const target = { target: Gen.int(0, 9) };
    const pickActor = (i: number): MUser => this.active()[i % this.active().length]!;
    // Last slot = an id that is in no tenant: updates must be silent no-ops.
    const pickTarget = (i: number): MUser | undefined => this.users[i % (this.users.length + 1)];

    return [
      action("changeRole", { ...actor, ...target, newRole: Gen.choice(ROLES) }, async ({ actor: a, target: t, newRole }) => {
        const by = pickActor(a);
        const tu = pickTarget(t);
        const id = tu?.id ?? randomUUID();
        const expected = by.role !== "admin" ? "ForbiddenError" : newRole === "member" && this.isSoleActiveAdmin(tu) ? "LastAdminError" : "ok";
        const ok = await this.attempt(`changeRole(${by.role} -> ${tu?.role}/${tu?.status} => ${newRole})`, expected, () =>
          this.changeRole.execute({ actingRole: by.role, tenantId: this.tenantId, targetUserId: id, newRole }),
        );
        if (ok && tu) {
          this.revokeSentUnlessStillAdmin(tu, tu.role === "admin" && tu.status === "active" && newRole === "admin");
          tu.role = newRole;
        }
      }),
      action("removeMember", { ...actor, ...target }, async ({ actor: a, target: t }) => {
        const by = pickActor(a);
        const tu = pickTarget(t);
        const id = tu?.id ?? randomUUID();
        const expected = by.role !== "admin" ? "ForbiddenError" : this.isSoleActiveAdmin(tu) ? "LastAdminError" : "ok";
        const ok = await this.attempt(`removeMember(${by.role} -> ${tu?.role}/${tu?.status})`, expected, () =>
          this.removeMember.execute({ actingRole: by.role, tenantId: this.tenantId, targetUserId: id }),
        );
        if (ok && tu) {
          this.revokeSentUnlessStillAdmin(tu, false);
          tu.status = "suspended";
        }
      }),
      action("invite", { ...actor, email: Gen.int(0, 3), role: Gen.choice(ROLES) }, async ({ actor: a, email, role }) => {
        const by = pickActor(a);
        const emailAddr = this.email(email);
        const tokenBefore = this.seq;
        const expected = by.role !== "admin" ? "ForbiddenError" : "ok";
        const ok = await this.attempt(`invite(${by.role})`, expected, () =>
          this.inviteMember.execute({ actingUserId: by.id, actingRole: by.role, tenantId: this.tenantId, email: emailAddr, role }),
        );
        // A re-invite revokes the earlier pending invitation for that email.
        if (ok) for (const i of this.invs) if (i.email === emailAddr && i.state === "pending") i.state = "revoked";
        if (ok) this.invs.push({ token: `tok-${this.tag}-${tokenBefore}`, email: emailAddr, role, sender: by, state: "pending" });
      }),
      action("accept", { inv: Gen.int(0, 9), goodPassword: Gen.bool() }, async ({ inv, goodPassword }) => {
        const iv = this.invs[inv % this.invs.length]!;
        const emailTaken = this.users.some((u) => u.email === iv.email);
        // An invitation counts only while its sender is still an active admin.
        const live = iv.state === "pending" && iv.sender.role === "admin" && iv.sender.status === "active";
        const expected = !goodPassword ? "ValidationError" : !live ? "invalid" : emailTaken ? "EmailAlreadyInUseError" : "ok";
        const ok = await this.attempt(`accept(${iv.state}, taken=${emailTaken})`, expected, () =>
          this.acceptInvitation.execute({ token: iv.token, password: goodPassword ? "correct-horse" : "short" }),
        );
        if (ok) {
          iv.state = "accepted";
          const created = await this.repo.findByEmail(iv.email);
          if (created) this.users.push({ id: created.id, email: iv.email, role: iv.role, status: "active" });
          else this.problems.push("accept: accepted invitation created no user");
        }
      }).when(() => this.invs.length > 0),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    const modelAdmins = this.users.filter((u) => u.role === "admin" && u.status === "active");
    c.verify(modelAdmins.length >= 1, "model itself lost its last active admin (law bug)");

    const dbActive = await this.repo.findActiveByTenantId(this.tenantId);
    c.verify(dbActive.filter((u) => u.role === "admin").length >= 1, "tenant has zero active admins in Postgres");
    c.verify(
      dbActive.map((u) => u.id).sort().join() === this.active().map((u) => u.id).sort().join(),
      "set of active users differs from the model",
    );
    for (const u of this.users) {
      const row = await this.repo.findById(this.tenantId, u.id);
      c.verify(row?.role === u.role && row?.status === u.status, `user ${u.email}: db ${row?.role}/${row?.status} vs model ${u.role}/${u.status}`);
    }
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new LastAdminLaw());
} else {
  it.skip(`last_admin law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
