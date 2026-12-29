// E2E (the one for G1, plan-memory-groups.md): the real HTTP server, the real use cases and the real Postgres adapters. Only
// the clock is a port fake. An admin creates a group and adds a member; the member lists their own groups; a removed member
// (group member removal, then tenant removal) lists none, on the very next request. Entry point: HTTP only.
import { readFileSync, readdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AddGroupMember, CreateGroup, DeleteGroup, ListGroupMembers, ListGroups, RemoveGroupMember, RenameGroup } from "../../app/groups.js";
import { RemoveMember } from "../../app/remove-member.js";
import { ResolveSession } from "../../app/resolve-session.js";
import { hashOpaqueToken } from "../../domain/hash-token.js";
import { PgGroupRepository } from "../postgres/pg-group-repository.js";
import { PgSessionStore } from "../postgres/pg-session-store.js";
import { PgUserRepository } from "../postgres/pg-user-repository.js";
import { createAccountsServer } from "./accounts-http-server.js";
import { buildDeps } from "./http-test-support.js";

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

describe("groups - end to end over HTTP", () => {
  const client = new Client(connection);
  const pool = new Pool({ ...connection, max: 8 });
  let base = "";
  let close: () => Promise<void> = async () => {};
  const ids: Record<string, string> = {};

  const call = (token: string, method: string, url: string, body?: unknown) =>
    fetch(`${base}/api/accounts${url}`, { method, headers: { cookie: `knowhow_session=${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (r: Response) => (await r.json()) as any;

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE; DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await applyAll(client, path.join(DIR, "../../../../tenancy/src/adapters/postgres/migrations"));
    await applyAll(client, path.join(DIR, "../postgres/migrations"));
    const tenant = (await client.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name) VALUES ('e2e', 'E2E') RETURNING id")).rows[0]!.id;
    const sessions = new PgSessionStore(pool, pool);
    const users = new PgUserRepository(pool, pool);
    for (const [label, role] of [["admin", "admin"], ["admin2", "admin"], ["alice", "member"], ["bob", "member"]] as const) {
      ids[label] = (await client.query<{ id: string }>("INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, 'h', $3) RETURNING id", [tenant, `${label}@e2e.test`, role])).rows[0]!.id;
      await sessions.insert({ userId: ids[label]!, tenantId: tenant, tokenHash: hashOpaqueToken(`tok-${label}`), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    const groups = new PgGroupRepository(pool);
    const deps = { groups };
    const server = createAccountsServer(
      buildDeps({
        resolveSession: new ResolveSession({ sessionStore: sessions, clock: { now: () => new Date() } }),
        removeMember: new RemoveMember({ userRepository: users, sessionStore: sessions, groupMemberships: groups }),
        groups: {
          listGroups: new ListGroups(deps),
          createGroup: new CreateGroup(deps),
          renameGroup: new RenameGroup(deps),
          deleteGroup: new DeleteGroup(deps),
          listGroupMembers: new ListGroupMembers(deps),
          addGroupMember: new AddGroupMember(deps),
          removeGroupMember: new RemoveGroupMember(deps),
        },
      }),
    );
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    close = server.close;
  });

  afterAll(async () => {
    await close();
    await pool.end();
    await client.end();
  });

  it("admin creates a group and adds a member; the member sees exactly their own groups; removals take effect on the next request", async () => {
    const created = await call("tok-admin", "POST", "/groups", { name: "Platform" });
    expect(created.status).toBe(201);
    const groupId = (await json(created)).group.id as string;
    await call("tok-admin", "POST", "/groups", { name: "Secret Club" });

    expect((await call("tok-admin", "POST", `/groups/${groupId}/members`, { userId: ids.alice })).status).toBe(201);
    expect((await call("tok-admin", "POST", `/groups/${groupId}/members`, { userId: ids.alice })).status).toBe(200);

    const alice = (await json(await call("tok-alice", "GET", "/groups"))).groups.map((g: { name: string }) => g.name);
    expect(alice).toEqual(["Platform"]);
    expect((await json(await call("tok-bob", "GET", "/groups"))).groups).toEqual([]);
    expect((await json(await call("tok-admin", "GET", "/groups"))).groups.map((g: { name: string }) => g.name)).toEqual(["Platform", "Secret Club"]);
    expect((await call("tok-alice", "POST", "/groups", { name: "Nope" })).status).toBe(403);
    expect((await call("tok-alice", "GET", `/groups/${groupId}/members`)).status).toBe(403);
    expect((await call("tok-admin", "POST", "/groups", { name: "platform" })).status).toBe(409);

    expect((await call("tok-admin", "DELETE", `/groups/${groupId}/members/${ids.alice}`)).status).toBe(204);
    expect((await json(await call("tok-alice", "GET", "/groups"))).groups).toEqual([]);
  });

  it("removing a member from the tenant drops their group memberships; deleting a group removes it for everyone", async () => {
    const g = (await json(await call("tok-admin", "POST", "/groups", { name: "Infra" }))).group.id as string;
    await call("tok-admin", "POST", `/groups/${g}/members`, { userId: ids.bob });
    expect((await json(await call("tok-bob", "GET", "/groups/mine"))).groups).toHaveLength(1);

    expect((await call("tok-admin", "DELETE", `/members/${ids.bob}`)).status).toBe(204);
    const { rows } = await client.query("SELECT 1 FROM accounts.group_member WHERE user_id = $1", [ids.bob]);
    expect(rows).toEqual([]);
    expect((await call("tok-bob", "GET", "/groups/mine")).status).toBe(401);

    expect((await call("tok-admin", "DELETE", `/groups/${g}`)).status).toBe(204);
    expect((await call("tok-admin", "DELETE", `/groups/${g}`)).status).toBe(404);
    expect((await json(await call("tok-admin", "GET", "/groups"))).groups.map((x: { name: string }) => x.name)).not.toContain("Infra");
  });
});
