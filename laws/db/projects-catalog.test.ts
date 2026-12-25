// lexlegis law LS3 (stateful property test, DATABASE-BACKED), plan-rag-gaps-2026-12.md Phase 3 (B3, project catalog).
// Guards: docs/specs/spec-mcp-server.md amendment 2026-12-25 ("knowhow://projects": states, field allowlist, access gate,
// tag rule A8); apps/server/src/projects-runtime/project-catalog.ts; packages/mcp-server/src/app/resources.ts.
// Invariants: INV-S7 (own tenant only, at or above the minimum level, allowlisted fields only), INV-O1 (unavailable, never an
// empty ok), plus the plan's truncated rule and the A8 tag rule.
//
// Model: the REAL ProjectAdminService and PgProjectStore on the dedicated test database inside the lexlegis pg transaction
// (rule-testing rule 10), the REAL catalog adapter and the REAL resource handler. Fakes only at ports: the filesystem and git
// inspection (as projects-law.ts) and, for the failure actions, a wrapper that makes ProjectAdmin.list throw or hang.
// Asserted, exactly: (1) denied iff rank(level) < rank(min) for every min in the four levels and the default (internal), carrying
// no project text, and BEFORE any catalog read; (2) with PROJECTS_ENABLED off, the store failing, hanging (timeout) the answer is
// `unavailable` with the right reason, never an `ok` with an empty list; a slow-but-finishing store still answers `ok`; (3) otherwise
// the answer is exactly the caller's tenant's projects, in CODE-UNIT order of name then id (not locale order; names mix case and
// punctuation to tell them apart), first `cap` of them, `truncated` true iff the project cap cut OR a returned project's tag set
// exceeded 20 (then cut to the first 20 sorted); renames are reflected; (4) each project has exactly the keys name, enabled,
// scopes; scopes are the sorted union of the project's active sources' tags (none while the project is disabled); (5) the store and
// the catalog are wrapped so every row carries SEEDED fake credentials (secret strings, a token in config, sourceIdsWithSecret,
// containerKey, a secret-presence flag): the catalog adapter's own output and the resource handler's output (fed a catalog that also
// leaks) must contain none of those values or keys, nor any source path; (6) a throwing or recording audit hook never changes the
// answer, and a recording hook sees exactly one record per read with the right outcome and count.
// LIMIT: the test DB user normally bypasses RLS (superuser); tenant isolation here is the store's explicit tenant predicates.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { expect, it } from "vitest";

import { createProjectCatalog } from "../../apps/server/src/projects-runtime/project-catalog.ts";
import { handleProjectsResource } from "../../packages/mcp-server/src/app/resources.ts";
import { PgProjectStore } from "../../packages/projects/src/adapters/postgres/pg-project-store.ts";
import { CodeSourceDescriptor } from "../../packages/projects/src/app/code-source-descriptor.ts";
import { ProjectAdminService } from "../../packages/projects/src/app/project-admin-service.ts";
import { fakeDiscovery, fakeRealpath } from "../../packages/projects/src/app/test-support.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const MIGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/projects/src/adapters/postgres/migrations/0001_create_project.sql");
const CAP = 4;
const TAGS = ["project:a", "project:b", "group:g", "eng", "env:prod", "Eng", "_x"];
const MAX_TAGS = 20; // the catalog's documented per-project tag cap
const STEMS = ["p", "P", "_p", "a", "Z"]; // code-unit order and locale order disagree on these
const cu = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const RANK = { public: 0, internal: 1, restricted: 2, confidential: 3 } as const;
const SECRET_VALUES = ["FAKE-SECRET-PROJECT", "FAKE-SECRET-SOURCE", "FAKE-TOKEN-ghp_0123456789"];
const REPOS = [["/srv/repos/a", "/srv/repos/b"], ["/srv/other/x"]] as const;
const LEVELS = ["public", "internal", "restricted", "confidential"] as const;
const fromMask = (mask: number): string[] => TAGS.filter((_, i) => (mask >> i) & 1);

interface MSource { id: string; scopes: string[]; active: boolean }
interface MProject { id: string; name: string; active: boolean; sources: MSource[] }
type Mode = "ok" | "slow" | "error" | "hang";

class PgProjectsCatalogLaw extends Law {
  tx?: Tx;
  tenants: string[] = [];
  service!: ProjectAdminService;
  model: MProject[][] = [[], []];
  enabled = true;
  mode: Mode = "ok";
  problems: string[] = [];
  seq = 0;

  override async beforeRun() {
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureSchemas(pool);
    const { rows } = await pool.query("SELECT to_regclass('public.project') IS NULL AS missing");
    if (rows[0].missing) await pool.query(readFileSync(MIGRATION, "utf-8"));
    this.tenants = [randomUUID(), randomUUID()];
    await insertTenant(pool, this.tenants[0]!, "catalog-0");
    await insertTenant(pool, this.tenants[1]!, "catalog-1");
    const store = new PgProjectStore({ pools: { default: pool }, tenantResolver: new PgTenantResolver(pool) });
    const roots = { [this.tenants[0]!]: ["/srv/repos"], [this.tenants[1]!]: ["/srv/other"] };
    const descriptor = new CodeSourceDescriptor({
      allowedRoots: (t) => roots[t] ?? [],
      realpath: fakeRealpath(["/srv/repos", "/srv/repos/a", "/srv/repos/b", "/srv/other", "/srv/other/x"]),
      discovery: fakeDiscovery({ "/srv/repos/a": { branches: ["main"] }, "/srv/repos/b": {}, "/srv/other/x": {} }),
      isValidGlob: () => true,
    });
    this.service = new ProjectAdminService({
      store,
      descriptors: new Map([["code", descriptor]]),
      reservedKeys: { list: async () => [] },
      containerPolicy: { clear: async () => undefined, restamp: async () => undefined },
    });
    this.model = [[], []];
    this.enabled = true;
    this.mode = "ok";
    this.problems = [];
    this.seq = 0;
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  given() {}
  override runs() { return 60; }
  override maxActions() { return 20; }

  /** The real service, wrapped so every row carries seeded fake credentials a leaky adapter would copy. */
  private taintedList(tenantId: string) {
    return this.service.list(tenantId).then((rows) =>
      rows.map((r) => ({
        project: { ...r.project, secret: SECRET_VALUES[0], containerKey: "/srv/repos/leak", sourceIdsWithSecret: r.sources.map((x) => x.id) },
        sources: r.sources.map((x) => ({ ...x, secret: SECRET_VALUES[1], hasSecret: true, config: { ...x.config, token: SECRET_VALUES[2] } })),
      })),
    ) as ReturnType<ProjectAdminService["list"]>;
  }

  private catalog() {
    const admin = {
      list: (tenantId: string) => {
        if (this.mode === "error") return Promise.reject(new Error("store down"));
        if (this.mode === "hang") return new Promise<never>(() => undefined);
        if (this.mode === "slow") return new Promise<Awaited<ReturnType<ProjectAdminService["list"]>>>((resolve, reject) => setTimeout(() => this.taintedList(tenantId).then(resolve, reject), 15));
        return this.taintedList(tenantId);
      },
    };
    return createProjectCatalog({ enabled: this.enabled, admin, maxProjects: CAP, timeoutMs: this.mode === "hang" ? 1 : 10_000 });
  }

  actions() {
    const t = { t: Gen.int(0, 1) };
    const pick = { p: Gen.int(0, 9) };
    const proj = (ti: number, i: number): MProject | undefined => (this.model[ti]!.length ? this.model[ti]![i % this.model[ti]!.length] : undefined);
    return [
      action("create", { ...t, n: Gen.int(1, 2), m1: Gen.int(1, 127), m2: Gen.int(1, 127), r: Gen.int(0, 1), wide: Gen.int(0, 2) }, async ({ t: ti, n, m1, m2, r, wide }) => {
        const repos = REPOS[ti]!;
        // wide === 0: two sources of 12 distinct tags each (24 > the 20-tag cap), so a project's union has to be cut and flagged.
        const lists = wide === 0 ? [0, 1].map((k) => Array.from({ length: 12 }, (_, i) => `w${ti}-${String(k * 12 + i).padStart(2, "0")}`)) : [m1, m2].slice(0, n).map(fromMask);
        const name = `t${ti}-${STEMS[this.seq % STEMS.length]}${this.seq++}`;
        try {
          const made = await this.service.create({
            tenantId: this.tenants[ti]!,
            name,
            policy: { llmEnrichment: false },
            sources: lists.map((scopes, i) => ({ source: "code", config: { path: repos[(r + i) % repos.length]! }, scopes, trustTier: 2 as const, sensitivity: "internal" as const })),
          });
          this.model[ti]!.push({ id: made.project.id, name, active: true, sources: made.sources.map((x, i) => ({ id: x.id, scopes: lists[i]!, active: true })) });
        } catch (e) {
          this.problems.push(`create failed: ${(e as Error).message}`);
        }
      }),
      action("rename", { ...t, ...pick, stem: Gen.int(0, STEMS.length - 1) }, async ({ t: ti, p, stem }) => {
        const mp = proj(ti, p);
        if (!mp) return;
        const name = `t${ti}-${STEMS[stem]}${this.seq++}`;
        try {
          await this.service.update({ tenantId: this.tenants[ti]!, projectId: mp.id, name });
          mp.name = name;
        } catch (e) {
          this.problems.push(`rename failed: ${(e as Error).message}`);
        }
      }),
      action("disableProject", { ...t, ...pick }, async ({ t: ti, p }) => {
        const mp = proj(ti, p);
        if (!mp) return;
        await this.service.disable(this.tenants[ti]!, mp.id);
        mp.active = false;
      }),
      action("disableSource", { ...t, ...pick, s: Gen.int(0, 9) }, async ({ t: ti, p, s }) => {
        const mp = proj(ti, p);
        if (!mp) return;
        const ms = mp.sources[s % mp.sources.length]!;
        try {
          await this.service.updateSource({ tenantId: this.tenants[ti]!, projectId: mp.id, sourceId: ms.id, status: "disabled" });
          ms.active = false;
        } catch {
          /* refused (for example the last active source): the model stays as it was */
        }
      }),
      action("delete", { ...t, ...pick }, async ({ t: ti, p }) => {
        const mp = proj(ti, p);
        if (!mp) return;
        await this.service.delete(this.tenants[ti]!, mp.id);
        this.model[ti] = this.model[ti]!.filter((x) => x !== mp);
      }),
      action("setProjectsEnabled", { on: Gen.choice([true, false]) }, ({ on }) => void (this.enabled = on)),
      action("setStoreMode", { m: Gen.choice<Mode>(["ok", "ok", "slow", "error", "hang"]) }, ({ m }) => void (this.mode = m)),
      action("read", { ...t, lvl: Gen.int(0, 3), min: Gen.int(0, 4), hook: Gen.int(0, 2) }, async ({ t: ti, lvl, min, hook }) => {
        const level = LEVELS[lvl]!;
        const minLevel = min === 4 ? undefined : LEVELS[min]!; // undefined = the documented default (internal)
        const records: string[] = [];
        const hooks =
          hook === 1
            ? { onProjectsResourceRead: (o: string) => void records.push(`m:${o}`), auditLog: (_e: string, f: { subject: string; outcome: string; count: number }) => void records.push(`a:${f.subject}:${f.outcome}:${f.count}`) }
            : hook === 2
              ? { onProjectsResourceRead: () => { throw new Error("metrics down"); }, auditLog: () => { throw new Error("audit down"); } }
              : {};
        const deps = { projectCatalog: this.catalog(), ...(minLevel !== undefined ? { projectsResourceMinAccessLevel: minLevel } : {}), ...hooks } as never;
        const principal = { tenantId: this.tenants[ti]!, accessLevel: level, subject: "law" };
        const out = await handleProjectsResource(principal, deps);
        const text = JSON.stringify(out);
        const expectRecord = (outcome: string, count: number) => {
          if (hook === 1 && records.join("|") !== `m:${outcome}|a:law:${outcome}:${count}`) this.problems.push(`audit records ${records.join("|")} for ${outcome}/${count}`);
        };
        // (1) denied iff rank < min; decided before anything else is read.
        const denied = RANK[level] < RANK[minLevel ?? "internal"];
        if (denied) {
          if (out.status !== "denied") this.problems.push(`${level} below ${minLevel ?? "internal"} got ${out.status}`);
          if (/t[01]-/.test(text)) this.problems.push("a denied read carried project text");
          return void expectRecord("denied", 0);
        }
        if (out.status === "denied") return void this.problems.push(`${level} at or above ${minLevel ?? "internal"} was denied`);
        if (!this.enabled) {
          if (!(out.status === "unavailable" && out.reason === "projects_disabled")) this.problems.push(`projects off gave ${text}`);
          return void expectRecord("unavailable", 0);
        }
        if (this.mode === "error" || this.mode === "hang") {
          if (!(out.status === "unavailable" && out.reason === "store_error")) this.problems.push(`store ${this.mode} gave ${text}`);
          return void expectRecord("unavailable", 0);
        }
        if (out.status !== "ok") return void this.problems.push(`healthy (${this.mode}) read gave ${text}`);
        expectRecord("ok", out.projects.length);
        const mine = [...this.model[ti]!].sort((a, b) => cu(a.name, b.name) || cu(a.id, b.id));
        const full = (m: MProject) => (m.active ? [...new Set(m.sources.filter((x) => x.active).flatMap((x) => x.scopes))].sort(cu) : []);
        if (out.projects.some((x) => !x.name.startsWith(`t${ti}-`))) this.problems.push("another tenant's project was listed");
        if (out.projects.map((x) => x.name).join() !== mine.slice(0, CAP).map((x) => x.name).join()) this.problems.push(`listed ${out.projects.map((x) => x.name)} instead of ${mine.slice(0, CAP).map((x) => x.name)}`);
        const tagCut = mine.slice(0, CAP).some((m) => full(m).length > MAX_TAGS);
        if (out.truncated !== (mine.length > CAP || tagCut)) this.problems.push(`truncated ${out.truncated} with ${mine.length} projects (cap ${CAP}) and tag overflow ${tagCut}`);
        for (const [i, x] of out.projects.entries()) {
          if (Object.keys(x).sort().join() !== "enabled,name,scopes") this.problems.push(`project keys ${Object.keys(x)}`);
          const m = mine[i]!;
          const expected = full(m).slice(0, MAX_TAGS);
          if (x.enabled !== m.active || x.scopes.join() !== expected.join()) this.problems.push(`${x.name}: enabled ${x.enabled} scopes ${x.scopes} instead of ${m.active} ${expected}`);
        }
        // (5) no seeded credential value or key, and no source detail, anywhere in the handler's output.
        const leak = (where: string, body: string) => {
          if (SECRET_VALUES.some((v) => body.includes(v))) this.problems.push(`${where}: a seeded credential value leaked: ${body.slice(0, 120)}`);
          if (/\/srv\/|containerKey|sourceIdsWithSecret|containers|config|hasSecret|"secret"|"token"/i.test(body)) this.problems.push(`${where}: a source detail or secret key leaked: ${body.slice(0, 120)}`);
        };
        leak("handler", text);
        // The adapter on its own, and the handler over a catalog that itself leaks (each layer must hold the allowlist alone).
        const direct = await this.catalog().listProjects({ tenantId: this.tenants[ti]! });
        if (direct.status === "ok") {
          leak("adapter", JSON.stringify(direct));
          if (direct.projects.some((x) => Object.keys(x).sort().join() !== "enabled,name,scopes")) this.problems.push(`adapter project keys ${direct.projects.map((x) => Object.keys(x))}`);
        } else this.problems.push(`adapter gave ${direct.status} on a healthy store`);
        const leaky = { listProjects: async () => ({ ...(direct as object), extra: "FAKE-SECRET-SOURCE", projects: (direct.status === "ok" ? direct.projects : []).map((x) => ({ ...x, containerKey: "/srv/repos/leak", secret: SECRET_VALUES[0], sourceIdsWithSecret: ["s"] })) }) };
        const viaLeaky = await handleProjectsResource(principal, { ...(deps as object), projectCatalog: leaky } as never);
        leak("handler over a leaking catalog", JSON.stringify(viaLeaky));
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
  }
}

const gate = testDatabaseGate();
// Convention (every DB law in laws/db/): a non-test database registers a visible skipped test, and `just test-laws` always sets POSTGRES_DB=knowhow_test.
if (gate.ok) {
  lawTest(() => new PgProjectsCatalogLaw());
} else {
  it.skip(`projects catalog law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {
    expect(gate.reason).toBeTruthy();
  });
}
