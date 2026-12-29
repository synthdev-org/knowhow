// Integration suite for PgGroupRepository (plan-memory-groups.md G1; rule-testing rule 7 - real Postgres). Proves what a fake cannot:
// the tenant FKs and FORCE RLS isolate tenants, the cascade on group delete, the per-member cap under concurrency, a stale
// directory row is ignored, and the lookup returns only live memberships. Business rules (names, authorization) are unit concerns.
// Applies the real tenancy and accounts migrations verbatim. Needs the dedicated test database (`just test-integration`).
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GroupConflictError, GroupNotFoundError } from "../../domain/errors.js";
import { PgGroupRepository } from "./pg-group-repository.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const connection = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const applyAll = (client: Client, dir: string) =>
  readdirSync(dir).filter((f) => f.endsWith(".sql")).sort().reduce<Promise<unknown>>((c, f) => c.then(() => client.query(readFileSync(path.join(dir, f), "utf-8"))), Promise.resolve());

describe("PgGroupRepository - real Postgres", () => {
  const client = new Client(connection);
  const pool = new Pool({ ...connection, max: 12 });
  const repo = new PgGroupRepository(pool);
  let tA = "";
  let tB = "";
  let adminA = "";
  let u1 = "";
  let u2 = "";
  let uB = "";
  let n = 0;

  const seedUser = async (tenant: string, label: string, status = "active") =>
    (await client.query<{ id: string }>("INSERT INTO accounts.user (tenant_id, email, password_hash, role, status) VALUES ($1, $2, 'h', 'member', $3) RETURNING id", [tenant, `${label}${++n}@x.test`, status])).rows[0]!.id;
  const mk = (tenant: string, name: string) => repo.create({ tenantId: tenant, name, createdBy: adminA });
  const add = (tenant: string, groupId: string, userId: string, max = 50) => repo.addMember({ tenantId: tenant, groupId, userId, addedBy: adminA, maxGroupsPerMember: max });

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE; DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await applyAll(client, path.join(DIR, "../../../../tenancy/src/adapters/postgres/migrations"));
    await applyAll(client, path.join(DIR, "migrations"));
    tA = (await client.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name) VALUES ('a', 'A') RETURNING id")).rows[0]!.id;
    tB = (await client.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name) VALUES ('b', 'B') RETURNING id")).rows[0]!.id;
    adminA = await seedUser(tA, "admin");
    u1 = await seedUser(tA, "u1");
    u2 = await seedUser(tA, "u2");
    uB = await seedUser(tB, "ub");
  });

  afterAll(async () => {
    await pool.end();
    await client.end();
  });

  it("creates a group and refuses the same name in any case within a tenant, but allows it in another tenant", async () => {
    await mk(tA, "Platform");
    await expect(mk(tA, "PLATFORM")).rejects.toMatchObject({ reason: "name_taken" });
    await expect(mk(tB, "platform")).resolves.toMatchObject({ tenantId: tB });
  });

  it("lists a member only their own groups and an admin every group, with member counts", async () => {
    const g = await mk(tA, "ListMe");
    await mk(tA, "NotMine");
    await add(tA, g.id, u1);
    expect((await repo.listForUser(tA, u1)).map((x) => x.name)).toEqual(["ListMe"]);
    expect((await repo.listAll(tA)).find((x) => x.name === "ListMe")?.memberCount).toBe(1);
    expect(await repo.listForUser(tA, u2)).toEqual([]);
  });

  it("isolates tenants: a foreign group id is absent, cannot be renamed, deleted or joined", async () => {
    const g = await mk(tA, "TenantAOnly");
    expect(await repo.findById(tB, g.id)).toBeNull();
    expect(await repo.rename(tB, g.id, "x")).toBeNull();
    expect(await repo.delete(tB, g.id)).toBe(false);
    await expect(add(tB, g.id, uB)).rejects.toBeInstanceOf(GroupNotFoundError);
    expect((await repo.listAll(tB)).some((x) => x.id === g.id)).toBe(false);
  });

  it("refuses to add a user of another tenant or a suspended user (same answer: user_not_active)", async () => {
    const g = await mk(tA, "Joinable");
    await expect(add(tA, g.id, uB)).rejects.toMatchObject({ reason: "user_not_active" });
    const suspended = await seedUser(tA, "susp", "suspended");
    await expect(add(tA, g.id, suspended)).rejects.toMatchObject({ reason: "user_not_active" });
  });

  it("the composite foreign key rejects a membership row that crosses tenants even if the use case were bypassed", async () => {
    const g = await mk(tA, "FkGuard");
    await expect(client.query("INSERT INTO accounts.group_member (group_id, tenant_id, user_id) VALUES ($1, $2, $3)", [g.id, tA, uB])).rejects.toThrow(/foreign key/);
  });

  it("add is idempotent and remove reports whether a row existed", async () => {
    const g = await mk(tA, "Idem");
    expect(await add(tA, g.id, u1)).toBe("added");
    expect(await add(tA, g.id, u1)).toBe("exists");
    expect(await repo.removeMember(tA, g.id, u1)).toBe(true);
    expect(await repo.removeMember(tA, g.id, u1)).toBe(false);
  });

  it("enforces the per-member cap at write time, never truncating, and the cap check holds under concurrent adds", async () => {
    const capUser = await seedUser(tA, "cap");
    const groups = await Promise.all([1, 2, 3, 4].map((i) => mk(tA, `Cap${i}`)));
    const results = await Promise.allSettled(groups.map((g) => add(tA, g.id, capUser, 2)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof GroupConflictError && (r as PromiseRejectedResult).reason.reason === "member_cap")).toBe(true);
    expect(await repo.listGroupIdsForUser(tA, capUser)).toHaveLength(2);
  });

  it("deleting a group removes its memberships so no member holds the id afterwards; deleting twice is false", async () => {
    const g = await mk(tA, "Doomed");
    await add(tA, g.id, u1);
    await add(tA, g.id, u2);
    expect(await repo.delete(tA, g.id)).toBe(true);
    expect(await repo.listGroupIdsForUser(tA, u1)).not.toContain(g.id);
    expect(await repo.listGroupIdsForUser(tA, u2)).not.toContain(g.id);
    const { rows } = await client.query("SELECT 1 FROM accounts.group_member WHERE group_id = $1", [g.id]);
    expect(rows).toEqual([]);
    expect(await repo.delete(tA, g.id)).toBe(false);
  });

  it("a recreated group with the same name has a new id that no one holds", async () => {
    const g1 = await mk(tA, "Phoenix");
    await add(tA, g1.id, u1);
    await repo.delete(tA, g1.id);
    const g2 = await mk(tA, "Phoenix");
    expect(g2.id).not.toBe(g1.id);
    expect(await repo.listGroupIdsForUser(tA, u1)).not.toContain(g2.id);
  });

  it("lookup returns a deduplicated sorted set of live memberships only, scoped to the asked tenant and user", async () => {
    const lu = await seedUser(tA, "lookup");
    const gs = await Promise.all([mk(tA, "L-c"), mk(tA, "L-a"), mk(tA, "L-b")]);
    for (const g of gs) await add(tA, g.id, lu);
    const ids = await repo.listGroupIdsForUser(tA, lu);
    expect(ids).toEqual([...gs.map((g) => g.id)].sort());
    expect(await repo.listGroupIdsForUser(tB, lu)).toEqual([]);
    expect(await repo.listGroupIdsForUser(tA, u2)).not.toEqual(expect.arrayContaining(ids));
  });

  it("a suspended user holds no groups", async () => {
    const su = await seedUser(tA, "gone");
    const g = await mk(tA, "Gone");
    await add(tA, g.id, su);
    await client.query("UPDATE accounts.user SET status = 'suspended' WHERE id = $1", [su]);
    expect(await repo.listGroupIdsForUser(tA, su)).toEqual([]);
  });

  it("deleteMembershipsForUser drops every membership of that user and nobody else's", async () => {
    const g1 = await mk(tA, "DM1");
    const g2 = await mk(tA, "DM2");
    const victim = await seedUser(tA, "victim");
    await add(tA, g1.id, victim);
    await add(tA, g2.id, victim);
    await add(tA, g1.id, u2);
    expect(await repo.deleteMembershipsForUser(tA, victim)).toBe(2);
    expect(await repo.listGroupIdsForUser(tA, victim)).toEqual([]);
    expect(await repo.listGroupIdsForUser(tA, u2)).toContain(g1.id);
    expect(await repo.deleteMembershipsForUser(tA, victim)).toBe(0);
  });

  it("ignores a stale or never-synced directory row when a staleness limit is set, and keeps local rows", async () => {
    const du = await seedUser(tA, "dir");
    const dg = (await client.query<{ id: string }>(`INSERT INTO accounts."group" (tenant_id, name, source, external_id) VALUES ($1, 'Dir', 'directory', 'ext-1') RETURNING id`, [tA])).rows[0]!.id;
    const lg = await mk(tA, "LocalForDir");
    await add(tA, lg.id, du);
    await client.query("INSERT INTO accounts.group_member (group_id, tenant_id, user_id, source, synced_at) VALUES ($1, $2, $3, 'directory', now() - interval '48 hours')", [dg, tA, du]);
    expect(await repo.listGroupIdsForUser(tA, du, { directoryMaxStalenessMs: 24 * 3_600_000 })).toEqual([lg.id]);
    expect(await repo.listGroupIdsForUser(tA, du)).toEqual([dg, lg.id].sort());
    await client.query("UPDATE accounts.group_member SET synced_at = now() WHERE group_id = $1", [dg]);
    expect(await repo.listGroupIdsForUser(tA, du, { directoryMaxStalenessMs: 24 * 3_600_000 })).toEqual([dg, lg.id].sort());
  });

  it("directory groups are read-only through the repository (rename, delete, add, remove)", async () => {
    const dg = (await client.query<{ id: string }>(`INSERT INTO accounts."group" (tenant_id, name, source, external_id) VALUES ($1, 'Dir2', 'directory', 'ext-2') RETURNING id`, [tA])).rows[0]!.id;
    await expect(repo.rename(tA, dg, "x")).rejects.toMatchObject({ reason: "directory_readonly" });
    await expect(repo.delete(tA, dg)).rejects.toMatchObject({ reason: "directory_readonly" });
    await expect(add(tA, dg, u1)).rejects.toMatchObject({ reason: "directory_readonly" });
    await expect(repo.removeMember(tA, dg, u1)).rejects.toMatchObject({ reason: "directory_readonly" });
  });

  describe("applyDirectorySnapshot (G5)", () => {
    const snap = (tenant: string, userId: string, ids: string[], max = 50) => repo.applyDirectorySnapshot({ tenantId: tenant, userId, groups: ids.map((e) => ({ externalId: e, name: `Dir ${e}` })), maxGroupsPerMember: max });
    const dirGroup = async (tenant: string, ext: string) => (await client.query<{ id: string }>(`SELECT id FROM accounts."group" WHERE tenant_id = $1 AND source = 'directory' AND external_id = $2`, [tenant, ext])).rows[0]?.id;

    it("creates directory groups by external id, adds, refreshes and removes only directory rows, and leaves local rows alone", async () => {
      const u = await seedUser(tA, "d");
      const local = await mk(tA, `Local ${++n}`);
      await add(tA, local.id, u);
      const e1 = `ext-${++n}`;
      const e2 = `ext-${++n}`;
      expect(await snap(tA, u, [e1, e2])).toEqual({ added: 2, removed: 0, refreshed: 0, ignored: 0 });
      expect(await snap(tA, u, [e1, e2])).toEqual({ added: 0, removed: 0, refreshed: 2, ignored: 0 });
      expect(await snap(tA, u, [e1])).toEqual({ added: 0, removed: 1, refreshed: 1, ignored: 0 });
      expect(await snap(tA, u, [])).toEqual({ added: 0, removed: 1, refreshed: 0, ignored: 0 });
      const held = await repo.listGroupIdsForUser(tA, u, { directoryMaxStalenessMs: 3600_000 });
      expect(held).toEqual([local.id]);
      expect((await client.query(`SELECT count(*)::int AS c FROM accounts."group" WHERE tenant_id = $1 AND external_id = $2`, [tA, e1])).rows[0].c).toBe(1);
    });

    it("the same external id is a different group in another tenant, and a sync never reaches across tenants", async () => {
      const ua = await seedUser(tA, "x");
      const ub = await seedUser(tB, "x");
      const ext = `shared-${++n}`;
      await snap(tA, ua, [ext]);
      await snap(tB, ub, [ext]);
      const ga = await dirGroup(tA, ext);
      const gb = await dirGroup(tB, ext);
      expect(ga).toBeDefined();
      expect(gb).toBeDefined();
      expect(ga).not.toBe(gb);
      expect(await repo.listGroupIdsForUser(tA, ua)).toEqual([ga]);
      expect(await repo.listGroupIdsForUser(tB, ub)).toEqual([gb]);
      // A user id of tenant A named in tenant B's snapshot is not an active member there: nothing is written.
      expect(await snap(tB, ua, [ext])).toEqual({ added: 0, removed: 0, refreshed: 0, ignored: 0 });
      expect(await repo.listGroupIdsForUser(tB, ua)).toEqual([]);
    });

    it("gives nothing to a suspended user and ignores a group whose name another group already holds", async () => {
      const sus = await seedUser(tA, "s", "suspended");
      expect(await snap(tA, sus, [`e-${++n}`])).toEqual({ added: 0, removed: 0, refreshed: 0, ignored: 0 });
      const u = await seedUser(tA, "c");
      const taken = await mk(tA, "Taken Name");
      const r = await repo.applyDirectorySnapshot({ tenantId: tA, userId: u, groups: [{ externalId: `e-${++n}`, name: "taken name" }], maxGroupsPerMember: 50 });
      expect(r).toEqual({ added: 0, removed: 0, refreshed: 0, ignored: 1 });
      expect(await repo.listGroupIdsForUser(tA, u)).not.toContain(taken.id);
    });

    it("honours the per-member cap (counting local groups) and concurrent syncs of one new group create it once", async () => {
      const u = await seedUser(tA, "cap");
      const local = await mk(tA, `Cap local ${++n}`);
      await add(tA, local.id, u);
      expect(await snap(tA, u, [`cap-${++n}`, `cap-${++n}`], 2)).toEqual({ added: 1, removed: 0, refreshed: 0, ignored: 1 });
      const ext = `race-${++n}`;
      const us = await Promise.all([seedUser(tA, "r"), seedUser(tA, "r"), seedUser(tA, "r")]);
      await Promise.all(us.map((x) => snap(tA, x, [ext])));
      expect((await client.query(`SELECT count(*)::int AS c FROM accounts."group" WHERE tenant_id = $1 AND external_id = $2`, [tA, ext])).rows[0].c).toBe(1);
    });

    it("the staleness boundary: a row synced exactly the limit ago grants nothing, one second inside the limit grants", async () => {
      const u = await seedUser(tA, "b");
      const ext = `b-${++n}`;
      await snap(tA, u, [ext]);
      const g = (await dirGroup(tA, ext))!;
      const hour = 3600_000;
      await client.query(`UPDATE accounts.group_member SET synced_at = now() - interval '1 hour' + interval '1 second' WHERE group_id = $1 AND user_id = $2`, [g, u]);
      expect(await repo.listGroupIdsForUser(tA, u, { directoryMaxStalenessMs: hour })).toEqual([g]);
      await client.query(`UPDATE accounts.group_member SET synced_at = now() - interval '1 hour' WHERE group_id = $1 AND user_id = $2`, [g, u]);
      expect(await repo.listGroupIdsForUser(tA, u, { directoryMaxStalenessMs: hour })).toEqual([]);
      expect(await repo.listGroupIdsForUser(tA, u, { directoryMaxStalenessMs: 0 })).toEqual([g]);
    });
  });

  it("FORCE RLS: the tenant policy hides another tenant's rows from a non-owner connection", async () => {
    const g = await mk(tA, "RlsProbe");
    await client.query("DROP ROLE IF EXISTS group_rls_probe; CREATE ROLE group_rls_probe NOLOGIN; GRANT USAGE ON SCHEMA accounts TO group_rls_probe; GRANT SELECT ON accounts.\"group\", accounts.group_member TO group_rls_probe;");
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE group_rls_probe");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tB]);
    const seen = await client.query(`SELECT 1 FROM accounts."group" WHERE id = $1`, [g.id]);
    await client.query("ROLLBACK");
    expect(seen.rows).toEqual([]);
  });
});
