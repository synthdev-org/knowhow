// lexlegis law (stateful property test), DATABASE-BACKED: authorization of EVERY mutating management use
// case of accounts/app (spec-accounts.md "Authorization model"), over the real use cases and the real
// Postgres adapters of accounts, identity, connectors, indexing and wiki. Two tenants. Each actor is a
// real session: role and tenant come from ResolveSession, as in the HTTP layer, so a demoted or removed
// admin acts with what the server would see now. Any id of either tenant may be passed.
//
// The oracle is the database itself: every row (with its ctid, so a rewrite shows) of every table these
// use cases write, grouped by tenant.
// Properties, per action:
//  - an actor whose role is member (demoted included) gets ForbiddenError and NO tenant's rows change and
//    no background remediation starts;
//  - an admin's action never changes a row of another tenant, nor starts remediation for it.
// Faked: the IdP, ciphers, password hasher, email sender, and the background work behind "retry sync"
// and "redeliver" (only which tenant it was started for is recorded).
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import * as accounts from "./management-use-cases.ts";
import type { Targets } from "./management-use-cases.ts";
import { ensureManagementSchemas, testDatabaseGate } from "./db-support.ts";
import { FakeIdp, muteSsoAuditLog, openSso, type Sso } from "./sso-support.ts";

type Role = "admin" | "member";
interface Actor { token: string }
const T = [0, 1];
const TABLES = [
  "accounts.user", "accounts.session", "accounts.invitation", "accounts.oidc_config",
  "identity.api_key", "identity.webhook_token", "identity.oauth_client",
  "webhook_container", "connector_sync_state", "connector_push_inbox",
  "wiki.confluence_export_config",
  "documents", "fact_context", "fact_conflicts", "fact_supersessions",
  "enrichment_layer_config", "container_indexing_policy", "tenant_indexing_default",
];
const SNAPSHOT_SQL = TABLES.map((t) => `SELECT tenant_id::text AS tenant, '${t}' || x.ctid::text || to_jsonb(x)::text AS row FROM ${t} x WHERE tenant_id = ANY($1::uuid[])`).join(" UNION ALL ");

class AuthorizationLaw extends Law {
  s!: Sso;
  m!: accounts.Management;
  idp = new FakeIdp();
  unmute?: () => void;
  tag = "";
  tenants: Targets[] = [];
  actors: Actor[] = [];
  problems: string[] = [];

  override async beforeRun() {
    this.unmute = muteSsoAuditLog();
    const { error } = console;
    console.error = () => {}; // the faked background work "fails" on purpose
    const unmuteSso = this.unmute;
    this.unmute = () => { console.error = error; unmuteSso(); };

    this.idp = new FakeIdp();
    this.s = await openSso(this.idp.client);
    await ensureManagementSchemas(this.s.pool);
    this.tag = randomUUID();
    this.tenants = [];
    this.actors = [];
    this.problems = [];
    for (const t of T) {
      const id = await this.s.tenant(`authz-${t}`);
      const target: Targets = { id, userIds: [], invitationIds: [], keyIds: [], hookIds: [], clientIds: [], containerIds: [], conflictIds: [] };
      this.tenants.push(target);
    }
    this.m = accounts.wire(this.s, this.idp, this.tenants.map((t) => t.id));
    for (const t of T) await this.seed(t);
  }

  async seed(t: number) {
    const target = this.tenants[t]!;
    const tenantId = target.id;
    for (const [i, role] of (["admin", "admin", "member"] as Role[]).entries()) {
      const email = `u${i}@co${t}-${this.tag}.test`;
      const u = await this.s.users.insert({ tenantId, email, passwordHash: "h:correct-horse", role });
      target.userIds.push(u.id);
      const res = await this.s.login.execute({ email, password: "correct-horse" });
      if (!res.ok) throw new Error("law setup: login failed");
      this.actors.push({ token: res.token });
    }
    // One of everything another tenant's admin could try to touch.
    const admin = { role: "admin" as const, userId: target.userIds[0]!, tenantId };
    for (const name of accounts.SEEDED) await accounts.OPS[name]!(this.m, admin, target, this.domain(t));
    target.conflictIds = await this.m.seedIndexing(tenantId);
  }

  override async afterRun() {
    await this.s?.tx.rollback();
    this.unmute?.();
  }

  override runs() { return 30; }
  override maxActions() { return 25; }

  given() {}

  domain(t: number) { return `co${t}-${this.tag}.test`; }

  async snapshot(): Promise<Map<string, string>> {
    const { rows } = await this.s.pool.query(SNAPSHOT_SQL, [this.tenants.map((t) => t.id)]);
    const by = new Map<string, string[]>(this.tenants.map((t) => [t.id, []]));
    for (const r of rows as { tenant: string; row: string }[]) by.get(r.tenant)!.push(r.row);
    return new Map([...by].map(([k, v]) => [k, v.sort().join("\n")]));
  }

  actions() {
    return [
      // The seeded admins and members both act; changeRole is among the ops, so roles move during a run.
      action("manage", { actor: Gen.int(0, 5), target: Gen.int(0, 1), op: Gen.choice(Object.keys(accounts.OPS)) }, async ({ actor, target, op }) => {
        const session = await this.m.resolveSession.execute({ token: this.actors[actor]!.token });
        if (!session.ok) return; // removed or revoked: the server answers 401 before any use case
        const { rows } = await this.s.pool.query("SELECT role FROM accounts.user WHERE id = $1", [session.userId]);
        if (rows[0].role !== session.role) this.problems.push(`session says ${session.role}, the user is now ${rows[0].role}`);

        const before = await this.snapshot();
        this.m.background.length = 0;
        let thrown = "";
        try {
          await accounts.OPS[op]!(this.m, session, this.tenants[target]!, this.domain(target));
        } catch (e) {
          thrown = (e as Error).name;
        }
        await new Promise((resolve) => setImmediate(resolve));
        const after = await this.snapshot();

        const who = `${op} by ${session.role} of t${this.tenants.findIndex((t) => t.id === session.tenantId)} at t${target}`;
        if (session.role === "member" && thrown !== "ForbiddenError") this.problems.push(`${who}: expected ForbiddenError, got ${thrown || "success"}`);
        for (const t of this.tenants) {
          const mayChange = session.role === "admin" && t.id === session.tenantId;
          if (mayChange) continue;
          if (before.get(t.id) !== after.get(t.id)) this.problems.push(`${who}: changed rows of t${this.tenants.indexOf(t)}`);
          if (this.m.background.includes(t.id)) this.problems.push(`${who}: started background work for t${this.tenants.indexOf(t)}`);
        }
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new AuthorizationLaw());
} else {
  it.skip(`authorization law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
