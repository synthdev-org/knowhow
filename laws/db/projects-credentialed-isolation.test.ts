// Phase 8 isolation law, DATABASE-BACKED (plan-projects-phase8.md "Laws", Isolation): a credential sealed for tenant A /
// source X is never readable, openable, replaceable or removable by tenant B, a sealed value copied to another tenant, source
// or kind does not open, and RLS on project_source_secret hides other tenants' rows from a role that does not bypass it.
// The REAL PgProjectStore, PgSealedSecretStore, AesGcmSecretProtector and ProjectSourceCredentialOpener run over real
// Postgres. Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts. Without one it registers a
// skipped test and never connects. Everything lives in the lexlegis outer transaction and is rolled back.
//
// Model: per tenant, the live sources {projectId, sourceId, type, key, token}. After every step each source opens to exactly
// its own current token under its own (tenant, source, kind); every other (tenant, record, kind) context fails on the same
// stored bytes; tenant B's store calls on A's ids find nothing, change nothing and leave A's value intact; the raw table never
// holds a plaintext token; a role subject to RLS sees only the rows of the tenant it is scoped to.
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { PgGithubConnectionStore, PgSealedSecretStore } from "../../packages/projects/src/adapters/postgres/pg-github-connection-store.ts";
import { PgProjectStore } from "../../packages/projects/src/adapters/postgres/pg-project-store.ts";
import { AesGcmSecretProtector } from "../../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { ProjectSourceCredentialOpener } from "../../packages/projects/src/app/source-credential-opener.ts";
import { ProjectSourceNotFoundError } from "../../packages/projects/src/domain/errors.ts";
import { SOURCE_SECRET_KIND, type SealedSecret, type SecretKind } from "../../packages/projects/src/domain/secrets.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/projects/src/adapters/postgres/migrations");
const TYPES = ["confluence", "slack", "github"] as const;
type Type = (typeof TYPES)[number];
const ALL_KINDS: readonly SecretKind[] = ["github_app_private_key", "github_app_client_secret", "github_pat", "confluence_api_token", "slack_bot_token", "github_issues_token"];
const keyOf = (type: Type, n: number) => (type === "confluence" ? `K${n}` : type === "slack" ? `C${String(n).padStart(9, "0")}` : `acme/r${n}`);

interface Live { projectId: string; sourceId: string; type: Type; token: string }

class PgCredentialedIsolationLaw extends Law {
  tx?: Tx;
  tenants: [string, string] = ["", ""];
  store!: PgProjectStore;
  sealed!: PgSealedSecretStore;
  protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 3) });
  opener!: ProjectSourceCredentialOpener;
  live: [Live[], Live[]] = [[], []];
  tokens: string[] = [];
  n = 0;
  problems: string[] = [];

  override async beforeRun() {
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureSchemas(pool);
    for (const [sentinel, file] of [["public.project", "0001_create_project.sql"], ["public.project_source_secret", "0003_create_github_and_source_secrets.sql"]] as const) {
      const { rows } = await pool.query("SELECT to_regclass($1) IS NULL AS missing", [sentinel]);
      if (rows[0].missing) await pool.query(readFileSync(path.join(MIGRATIONS, file), "utf-8"));
    }
    this.tenants = [randomUUID(), randomUUID()];
    await insertTenant(pool, this.tenants[0], "isolation-0");
    await insertTenant(pool, this.tenants[1], "isolation-1");
    const deps = { pools: { default: pool }, tenantResolver: new PgTenantResolver(pool) };
    this.store = new PgProjectStore(deps);
    this.sealed = new PgSealedSecretStore(new PgGithubConnectionStore(deps));
    this.opener = new ProjectSourceCredentialOpener({ store: this.store, protector: this.protector });
    this.live = [[], []];
    this.tokens = [];
    this.n = 0;
    this.problems = [];
  }
  override async afterRun() {
    await this.tx?.rollback();
  }

  given() {}
  override runs() { return 25; }
  override maxActions() { return 12; }

  private fresh() { const t = `tok-LAW-${++this.n}-${randomUUID()}`; this.tokens.push(t); return t; }
  private pick(t: number, i: number) { const l = this.live[t]!; return l.length ? l[i % l.length] : undefined; }
  private async seal(t: number, type: Type, sourceId: string, token: string) {
    return this.protector.seal(token, { tenantId: this.tenants[t]!, recordId: sourceId, kind: SOURCE_SECRET_KIND[type]! });
  }
  private async threw(f: () => Promise<unknown>) { return f().then(() => false, () => true); }

  actions() {
    const t = Gen.int(0, 1);
    const i = Gen.int(0, 9);
    return [
      action("create", { t, type: Gen.int(0, 2) }, async ({ t, type }) => {
        const ty = TYPES[type]!;
        const sourceId = randomUUID();
        const token = this.fresh();
        const made = await this.store.createProject({
          tenantId: this.tenants[t]!,
          name: `p${++this.n}`,
          policy: { llmEnrichment: false },
          sources: [{ id: sourceId, source: ty, containerKey: keyOf(ty, this.n), config: {}, scopes: ["eng"], trustTier: 2, sensitivity: "internal", sealedSecret: await this.seal(t, ty, sourceId, token) }],
        });
        this.live[t]!.push({ projectId: made.project.id, sourceId, type: ty, token });
      }),
      action("replaceOwn", { t, i }, async ({ t, i }) => {
        const l = this.pick(t, i);
        if (!l) return;
        const token = this.fresh();
        await this.store.updateSource(this.tenants[t]!, l.projectId, l.sourceId, { sealedSecret: await this.seal(t, l.type, l.sourceId, token) });
        l.token = token;
      }),
      // tenant B (the other one) tries to reach A's source with A's own ids
      action("foreignTouch", { t, i, how: Gen.int(0, 2) }, async ({ t, i, how }) => {
        const l = this.pick(t, i);
        if (!l) return;
        const b = 1 - t;
        const attacker = this.tenants[b]!;
        const planted = await this.protector.seal("attacker-chosen", { tenantId: attacker, recordId: l.sourceId, kind: SOURCE_SECRET_KIND[l.type]! });
        if (how === 0) {
          await this.store.updateSource(attacker, l.projectId, l.sourceId, { sealedSecret: planted }).then(() => this.problems.push("a tenant replaced another tenant's credential through the store"), (e: unknown) => {
            if (!(e instanceof ProjectSourceNotFoundError)) this.problems.push(`foreign replace failed with an unexpected error: ${String(e)}`);
          });
        } else if (how === 1) {
          const done = await this.sealed.replace(attacker, { kind: SOURCE_SECRET_KIND[l.type]!, recordId: l.sourceId }, (await this.store.getSourceSecret(this.tenants[t]!, l.sourceId))!, planted);
          if (done) this.problems.push("a tenant rewrapped (replaced) another tenant's sealed secret");
        } else {
          await this.store.removeSource(attacker, l.projectId, l.sourceId).then(() => this.problems.push("a tenant removed another tenant's source"), () => undefined);
        }
      }),
      // a sealed value copied to a place it was not sealed for: another tenant's source, or another kind in the same tenant
      action("copyAcross", { t, i, j: Gen.int(0, 9), crossTenant: Gen.bool() }, async ({ t, i, j, crossTenant }) => {
        const from = this.pick(t, i);
        const dst = crossTenant ? this.pick(1 - t, j) : this.pick(t, j);
        if (!from || !dst || from.sourceId === dst.sourceId) return;
        const dt = crossTenant ? 1 - t : t;
        if (!crossTenant && from.type === dst.type) return; // same tenant and same kind but another record still must not open: covered below
        const copy = (await this.store.getSourceSecret(this.tenants[t]!, from.sourceId))!;
        await this.store.updateSource(this.tenants[dt]!, dst.projectId, dst.sourceId, { sealedSecret: copy });
        const opened = await this.opener.open({ tenantId: this.tenants[dt]!, id: dst.sourceId, source: dst.type }).then((v) => v, () => undefined);
        if (opened !== undefined) this.problems.push("a sealed value copied to another source opened");
        // restore the destination so the model stays true
        await this.store.updateSource(this.tenants[dt]!, dst.projectId, dst.sourceId, { sealedSecret: await this.seal(dt, dst.type, dst.sourceId, dst.token) });
      }),
      action("remove", { t, i }, async ({ t, i }) => {
        const l = this.pick(t, i);
        if (!l) return;
        await this.store.removeSource(this.tenants[t]!, l.projectId, l.sourceId);
        this.live[t] = this.live[t]!.filter((x) => x !== l);
        if (await this.store.getSourceSecret(this.tenants[t]!, l.sourceId)) this.problems.push("removing a source left its sealed credential behind");
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    const pool = this.tx!.pool as any;
    for (let t = 0; t < 2; t++) {
      const own = this.tenants[t]!;
      const other = this.tenants[1 - t]!;
      for (const l of this.live[t]!) {
        const kind = SOURCE_SECRET_KIND[l.type]!;
        c.verify((await this.opener.open({ tenantId: own, id: l.sourceId, source: l.type })) === l.token, "a source did not open to its own current token");
        // the other tenant cannot read, list or open it
        c.verify((await this.store.getSourceSecret(other, l.sourceId)) === undefined, "another tenant read a sealed credential");
        c.verify(!(await this.store.sourceIdsWithSecret(other)).has(l.sourceId), "another tenant sees a credential's presence");
        c.verify(await this.threw(() => this.opener.open({ tenantId: other, id: l.sourceId, source: l.type })), "another tenant opened a credential");
        c.verify(!(await this.sealed.list(other)).some((r) => r.recordId === l.sourceId), "another tenant's rewrap listing exposes a credential");
        // the same stored bytes under any other (tenant, record, kind) context do not open
        const sealed = (await this.store.getSourceSecret(own, l.sourceId)) as SealedSecret;
        const contexts = [
          ...ALL_KINDS.filter((k) => k !== kind).map((k) => ({ tenantId: own, recordId: l.sourceId, kind: k })),
          { tenantId: other, recordId: l.sourceId, kind },
          { tenantId: own, recordId: randomUUID(), kind },
        ];
        for (const ctx of contexts) c.verify(await this.threw(() => this.protector.open(sealed, ctx)), `a sealed credential opened under another context (${ctx.kind})`);
        c.verify((await this.protector.open(sealed, { tenantId: own, recordId: l.sourceId, kind })) === l.token, "the own context did not open");
      }
    }
    // no plaintext token at rest, and RLS (for a role that does not bypass it) shows a tenant only its own rows
    const raw = await pool.query("SELECT sealed::text AS s, tenant_id FROM project_source_secret");
    for (const row of raw.rows) for (const tok of this.tokens) c.verify(!row.s.includes(tok), "a plaintext token is stored");
    const role = `law_rls_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await pool.query(`CREATE ROLE ${role} NOLOGIN`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON project_source_secret TO ${role}`);
    try {
      for (let t = 0; t < 2; t++) {
        await pool.query(`SET LOCAL ROLE ${role}`);
        await pool.query("SELECT set_config('app.tenant_id', $1, true)", [this.tenants[t]]);
        const seen = await pool.query("SELECT tenant_id FROM project_source_secret");
        c.verify(seen.rows.every((r: { tenant_id: string }) => r.tenant_id === this.tenants[t]), "RLS let a tenant read another tenant's secret rows");
        c.verify(seen.rows.length === this.live[t]!.length, "RLS hid a tenant's own secret rows");
        const hit = await pool.query("UPDATE project_source_secret SET updated_at = now() WHERE tenant_id = $1", [this.tenants[1 - t]]);
        c.verify(hit.rowCount === 0, "RLS let a tenant update another tenant's secret rows");
        const gone = await pool.query("DELETE FROM project_source_secret WHERE tenant_id = $1", [this.tenants[1 - t]]);
        c.verify(gone.rowCount === 0, "RLS let a tenant delete another tenant's secret rows");
        await pool.query("RESET ROLE");
      }
    } finally {
      await pool.query("RESET ROLE");
    }
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new PgCredentialedIsolationLaw());
} else {
  it.skip(`projects credentialed isolation law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
