// lexlegis law (stateful property test), DATABASE-BACKED: the optional directory seam (plan-memory-groups.md G5; spec-shared-memory.md G-D7).
// REAL SyncDirectoryGroups + PgGroupRepository + ListMemberGroupIds + RemoveGroupMember + RemoveMember over real Postgres; only the directory
// PORT is faked (rule-testing rule 4), in four modes: ok, throw, unavailable, malformed (and a hang that the sink's own timeout cuts).
//
// Properties, after every step, for two tenants that use the SAME external group ids:
//  - the member's live group set equals the oracle: local memberships plus directory memberships synced less than 24 h ago, nothing when the
//    user is suspended (a directory can never widen beyond its own tenant, a stale row grants nothing, a failed or malformed answer never ADDS);
//  - a failed sync changes nothing (the oracle is not touched), so an outage can only lapse access by staleness, never extend it;
//  - an admin cannot remove a member from a directory group (directory_readonly) and a local removal never touches a directory row;
//  - a suspended user is not resurrected by a later sync; a sync never writes a `local` row; no user ever holds another tenant's group.
// Runs only against a dedicated test database (rule-testing rule 10, see db-support.ts).
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { ListMemberGroupIds, RemoveGroupMember } from "../../packages/accounts/src/app/groups.ts";
import { RemoveMember } from "../../packages/accounts/src/app/remove-member.ts";
import { SyncDirectoryGroups } from "../../packages/accounts/src/app/sync-directory-groups.ts";
import { PgGroupRepository } from "../../packages/accounts/src/adapters/postgres/pg-group-repository.ts";
import { PgSessionStore } from "../../packages/accounts/src/adapters/postgres/pg-session-store.ts";
import { PgUserRepository } from "../../packages/accounts/src/adapters/postgres/pg-user-repository.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const STALE_MS = 24 * 3600_000;
const EXTERNALS = ["e0", "e1", "e2"];
type Mode = "ok" | "throw" | "unavailable" | "malformed" | "hang";
const MODES: Mode[] = ["ok", "ok", "throw", "unavailable", "malformed", "hang"];

interface MUser { id: string; suspended: boolean; local: Set<number>; dir: Map<string, number> /* external -> age in hours */ }
interface MTenant { id: string; admin: string; users: MUser[]; localGroups: string[] }

class DirectoryLaw extends Law {
  tx?: Tx;
  pool!: any;
  tenants: MTenant[] = [];
  problems: string[] = [];
  mode: Mode = "ok";
  answer: string[] = [];
  repo!: PgGroupRepository;
  sync!: SyncDirectoryGroups;
  lookup!: ListMemberGroupIds;
  removeGroupMember!: RemoveGroupMember;
  removeMember!: RemoveMember;
  tag = "";

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureSchemas(this.pool);
    this.tag = randomUUID();
    this.repo = new PgGroupRepository(this.pool);
    const users = new PgUserRepository(this.pool, this.pool);
    this.removeMember = new RemoveMember({ userRepository: users, sessionStore: new PgSessionStore(this.pool, this.pool), groupMemberships: this.repo });
    this.lookup = new ListMemberGroupIds({ groups: this.repo, directoryMaxStalenessMs: STALE_MS });
    this.removeGroupMember = new RemoveGroupMember({ groups: this.repo });
    const directory = {
      listUserGroups: async () => {
        if (this.mode === "throw") throw new Error("boom");
        if (this.mode === "hang") return await new Promise<never>(() => {});
        if (this.mode === "unavailable") return { ok: false, reason: "unavailable" } as const;
        if (this.mode === "malformed") return { ok: true, groups: [{ externalId: "e0", name: "" }] } as never;
        return { ok: true, groups: this.answer.map((e) => ({ externalId: e, name: `Dir ${e}` })) } as const;
      },
    };
    this.sync = new SyncDirectoryGroups({ directory, groups: this.repo, userRepository: users, timeoutMs: 15 });
    this.tenants = [];
    this.problems = [];
    for (let t = 0; t < 2; t++) {
      const id = randomUUID();
      await insertTenant(this.pool, id, `dir-${t}`);
      const admin = (await users.insert({ tenantId: id, email: `admin@${this.tag}-${t}.test`, passwordHash: "h", role: "admin" })).id;
      const mUsers: MUser[] = [];
      for (let u = 0; u < 2; u++) {
        const row = await users.insert({ tenantId: id, email: `u${u}@${this.tag}-${t}.test`, passwordHash: "h", role: "member" });
        mUsers.push({ id: row.id, suspended: false, local: new Set(), dir: new Map() });
      }
      const localGroups = [(await this.repo.create({ tenantId: id, name: "Local 0", createdBy: admin })).id, (await this.repo.create({ tenantId: id, name: "Local 1", createdBy: admin })).id];
      this.tenants.push({ id, admin, users: mUsers, localGroups });
    }
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  override runs() { return 30; }
  override maxActions() { return 14; }
  given() {}

  pick(t: number, u: number): { t: MTenant; u: MUser } {
    const tenant = this.tenants[t % this.tenants.length]!;
    return { t: tenant, u: tenant.users[u % tenant.users.length]! };
  }

  async dirGroupId(tenantId: string, external: string): Promise<string | undefined> {
    const { rows } = await this.pool.query(`SELECT id FROM accounts."group" WHERE tenant_id = $1 AND source = 'directory' AND external_id = $2`, [tenantId, external]);
    return rows[0]?.id;
  }

  actions() {
    const who = { t: Gen.int(0, 1), u: Gen.int(0, 1) };
    return [
      action("sync", { ...who, mask: Gen.int(0, 7), mode: Gen.choice(MODES) }, async ({ t, u, mask, mode }) => {
        const { t: tenant, u: user } = this.pick(t, u);
        this.mode = mode;
        this.answer = EXTERNALS.filter((_, i) => (mask & (1 << i)) !== 0);
        const outcome = await this.sync.execute({ tenantId: tenant.id, userId: user.id });
        const want = user.suspended ? "skipped_inactive" : mode === "ok" ? "synced" : mode === "hang" ? "timeout" : mode === "throw" ? "error" : mode === "unavailable" ? "unavailable" : "malformed";
        if (outcome !== want) this.problems.push(`sync(${mode}, suspended=${user.suspended}) -> ${outcome}, expected ${want}`);
        if (want === "synced") {
          user.dir = new Map(this.answer.map((e) => [e, 0]));
        }
      }),
      action("localAdd", { ...who, g: Gen.int(0, 1) }, async ({ t, u, g }) => {
        const { t: tenant, u: user } = this.pick(t, u);
        const idx = g % 2;
        try {
          await this.repo.addMember({ tenantId: tenant.id, groupId: tenant.localGroups[idx]!, userId: user.id, addedBy: tenant.admin, maxGroupsPerMember: 50 });
          if (user.suspended) this.problems.push("local add of a suspended user succeeded");
          user.local.add(idx);
        } catch (e) {
          if (!user.suspended) this.problems.push(`local add failed: ${(e as Error).message}`);
        }
      }),
      action("adminRemove", { ...who, g: Gen.int(0, 4) }, async ({ t, u, g }) => {
        const { t: tenant, u: user } = this.pick(t, u);
        const isLocal = g < 2;
        const groupId = isLocal ? tenant.localGroups[g]! : await this.dirGroupId(tenant.id, EXTERNALS[g - 2]!);
        if (groupId === undefined) return; // that directory group does not exist yet
        let got = "ok";
        try {
          await this.removeGroupMember.execute({ actingRole: "admin", actingUserId: tenant.admin, tenantId: tenant.id, groupId, userId: user.id });
        } catch (e) {
          got = (e as Error).name === "GroupConflictError" ? (e as { reason: string }).reason : (e as Error).name;
        }
        const want = isLocal ? "ok" : "directory_readonly";
        if (got !== want) this.problems.push(`adminRemove(${isLocal ? "local" : "directory"}) -> ${got}, expected ${want}`);
        if (isLocal) user.local.delete(g);
      }),
      action("age", { ...who, hours: Gen.choice([1, 23, 25, 48]) }, async ({ t, u, hours }) => {
        const { t: tenant, u: user } = this.pick(t, u);
        await this.pool.query(`UPDATE accounts.group_member SET synced_at = synced_at - ($3::int * interval '1 hour') WHERE tenant_id = $1 AND user_id = $2 AND source = 'directory'`, [tenant.id, user.id, hours]);
        for (const [e, h] of user.dir) user.dir.set(e, h + hours);
      }),
      action("removeFromTenant", who, async ({ t, u }) => {
        const { t: tenant, u: user } = this.pick(t, u);
        await this.removeMember.execute({ actingRole: "admin", tenantId: tenant.id, targetUserId: user.id });
        user.suspended = true;
        user.local.clear();
        user.dir.clear();
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    for (const tenant of this.tenants) {
      const foreign = new Set<string>();
      for (const other of this.tenants) if (other !== tenant) for (const g of await this.repo.listAll(other.id)) foreign.add(g.id);
      for (const user of tenant.users) {
        const expected = new Set<string>();
        if (!user.suspended) {
          for (const i of user.local) expected.add(tenant.localGroups[i]!);
          for (const [e, age] of user.dir) {
            const id = await this.dirGroupId(tenant.id, e);
            if (id !== undefined && age * 3600_000 < STALE_MS) expected.add(id);
          }
        }
        const got = await this.lookup.execute({ tenantId: tenant.id, userId: user.id });
        c.verify(got.join() === [...expected].sort().join(), `live groups differ from the oracle: got ${got.length}, expected ${expected.size}`);
        c.verify(!got.some((g) => foreign.has(g)), "a member holds another tenant's group");
        const { rows } = await this.pool.query(`SELECT count(*)::int AS n FROM accounts.group_member m JOIN accounts."group" g ON g.id = m.group_id WHERE m.user_id = $1 AND m.source = 'directory' AND g.source <> 'directory'`, [user.id]);
        c.verify(rows[0].n === 0, "a directory membership row points at a local group");
      }
    }
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new DirectoryLaw());
} else {
  it.skip(`group_directory_membership law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
