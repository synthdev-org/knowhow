// Phase 8 purge law (plan-projects-phase8.md "Laws", Purge; always runs, no database): for the credentialed source types
// (confluence, slack, github issues), a purge deletes ONLY the documents of the purged project, never an env-declared
// instance's, another project's (not even one that now holds a channel/repo the first used to hold), another tenant's, or
// another repo that merely shares a name prefix; and it is safe to repeat and to resume after a crash. The REAL
// ProjectAdminService, the three REAL descriptors, the REAL AesGcmSecretProtector and the three REAL purgers run over the
// in-memory store and a fake index (fakes only at ports: the probe and indexing's list/delete).
//
// Oracle (independent of the purgers' prefix logic): every document carries structured ownership {tenant, type, owner,
// key}. A purge of P may delete exactly the documents owned by P whose type P still has a source of (confluence documents
// carry no space, so any confluence source covers all of them; slack/github documents need their channel/repo still held
// by P). Documents of P for a channel or repo it no longer holds survive (removing a source never deletes data).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ConfluenceDocumentPurger } from "../apps/server/src/projects-runtime/confluence-document-purger.ts";
import { GitHubIssuesDocumentPurger } from "../apps/server/src/projects-runtime/github-issues-document-purger.ts";
import { SlackDocumentPurger } from "../apps/server/src/projects-runtime/slack-document-purger.ts";
import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { ConfluenceSourceDescriptor } from "../packages/projects/src/app/confluence-source-descriptor.ts";
import { GithubIssuesSourceDescriptor } from "../packages/projects/src/app/github-issues-source-descriptor.ts";
import { ProjectAdminService } from "../packages/projects/src/app/project-admin-service.ts";
import { SlackSourceDescriptor } from "../packages/projects/src/app/slack-source-descriptor.ts";
import { InMemoryProjectStore } from "../packages/projects/src/app/test-support.ts";
import { projectInstanceKey } from "../packages/projects/src/domain/project.ts";

const TENANTS = ["t-0", "t-1"] as const;
const TYPES = ["confluence", "slack", "github"] as const;
type Type = (typeof TYPES)[number];
// Containers per type; "acme/widgets" and "acme/widgets-extra" share a prefix, "ENG"/"ENGX" too.
const KEYS: Record<Type, readonly string[]> = {
  confluence: ["ENG", "ENGX", "OPS"],
  slack: ["C0123456789", "C0123456780", "G0123456789"],
  github: ["acme/widgets", "acme/widgets-extra", "acme/other"],
};
const sourceInput = (type: Type, key: string) => ({
  source: type,
  config:
    type === "confluence" ? { baseUrl: "https://wiki.example.test", spaceKey: key, token: "atl-token-aaaaaaaaaaaa" }
    : type === "slack" ? { channelId: key, token: "xoxb-1234567890-abcdef" }
    : { repo: key, token: `github_pat_${"a".repeat(30)}` },
  scopes: ["eng"],
  trustTier: 2 as const,
  sensitivity: "internal" as const,
});

interface Doc { tenant: string; type: Type; id: string; owner: string; key: string }

class CredentialedPurgeLaw extends Law {
  service!: ProjectAdminService;
  docs = new Map<string, Doc>(); // `${tenant}|${type}|${id}` -> doc
  /** deletions allowed before the fake index "crashes"; -1 = never */
  failAfter = -1;
  seq = 0;
  problems: string[] = [];

  override async beforeRun() {
    const probe = { probe: async () => "ok" as const };
    const open = async () => true;
    const slot = (t: string, type: Type) => [...this.docs.values()].filter((d) => d.tenant === t && d.type === type);
    const index = {
      listRefs: async (t: string, type: string) => slot(t, type as Type).map((d) => ({ sourceID: d.id })),
      deleteDocument: async (t: string, type: string, id: string) => {
        if (this.failAfter === 0) throw new Error("index down");
        if (this.failAfter > 0) this.failAfter--;
        this.docs.delete(`${t}|${type}|${id}`);
      },
    };
    this.service = new ProjectAdminService({
      store: new InMemoryProjectStore(),
      descriptors: new Map<string, any>([
        ["confluence", new ConfluenceSourceDescriptor({ probe, isAllowedHost: open })],
        ["slack", new SlackSourceDescriptor({ probe })],
        ["github", new GithubIssuesSourceDescriptor({ probe })],
      ]),
      reservedKeys: { list: async () => [] },
      containerPolicy: { clear: async () => undefined, restamp: async () => undefined },
      secrets: new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 5) }),
      purgers: new Map<string, any>([
        ["confluence", new ConfluenceDocumentPurger(index)],
        ["slack", new SlackDocumentPurger(index)],
        ["github", new GitHubIssuesDocumentPurger(index)],
      ]),
    } as ConstructorParameters<typeof ProjectAdminService>[0]);
    this.docs = new Map();
    this.failAfter = -1;
    this.seq = 0;
    this.problems = [];
  }

  given() {}
  override runs() { return 500; }
  override maxActions() { return 18; }

  private async projectAt(t: number, p: number) {
    const all = await this.service.list(TENANTS[t]!);
    return all.length ? all[p % all.length]! : undefined;
  }
  private put(tenant: string, type: Type, owner: string, key: string, id: string) {
    this.docs.set(`${tenant}|${type}|${id}`, { tenant, type, id, owner, key });
  }
  private idFor(type: Type, owner: string, key: string, n: number) {
    const inst = owner === "env" ? `env-${type}` : projectInstanceKey(owner, type);
    return type === "confluence" ? `${inst}:${1000 + n}` : type === "slack" ? `${inst}:${key}:17000000${n}.0001` : `${inst}:${key}#issue/${n}`;
  }
  private keys() { return new Set([...this.docs.keys()]); }
  private same(a: ReadonlySet<string>, b: ReadonlySet<string>) { return a.size === b.size && [...a].every((x) => b.has(x)); }

  actions() {
    const where = { t: Gen.int(0, 1), p: Gen.int(0, 9) };
    const pick = { type: Gen.int(0, 2), k: Gen.int(0, 2) };
    return [
      action("create", { t: Gen.int(0, 1), ...pick, name: Gen.int(0, 999) }, async ({ t, type, k, name }) => {
        await this.service.create({ tenantId: TENANTS[t]!, name: `p${name}`, policy: { llmEnrichment: false }, sources: [sourceInput(TYPES[type]!, KEYS[TYPES[type]!][k]!)] }).catch(() => undefined);
      }),
      action("addSource", { ...where, ...pick }, async ({ t, p, type, k }) => {
        const pr = await this.projectAt(t, p);
        if (pr) await this.service.addSource(TENANTS[t]!, pr.project.id, sourceInput(TYPES[type]!, KEYS[TYPES[type]!][k]!)).catch(() => undefined);
      }),
      action("removeSource", { ...where, s: Gen.int(0, 9) }, async ({ t, p, s }) => {
        const pr = await this.projectAt(t, p);
        if (pr?.sources.length) await this.service.removeSource(TENANTS[t]!, pr.project.id, pr.sources[s % pr.sources.length]!.id).catch(() => undefined);
      }),
      action("sync", { ...where, s: Gen.int(0, 9), n: Gen.int(0, 3) }, async ({ t, p, s, n }) => {
        const pr = await this.projectAt(t, p);
        const src = pr?.sources[s % Math.max(pr.sources.length, 1)];
        if (pr && src) this.put(TENANTS[t]!, src.source as Type, pr.project.id, src.containerKey, this.idFor(src.source as Type, pr.project.id, src.containerKey, n));
      }),
      // documents of an env-declared instance for the very containers projects use
      action("syncEnv", { t: Gen.int(0, 1), ...pick, n: Gen.int(0, 3) }, async ({ t, type, k, n }) => {
        const ty = TYPES[type]!;
        this.put(TENANTS[t]!, ty, "env", KEYS[ty][k]!, this.idFor(ty, "env", KEYS[ty][k]!, n));
      }),
      // documents of a project for a container it may not (or no longer) hold
      action("syncAnyContainer", { ...where, ...pick, n: Gen.int(0, 3) }, async ({ t, p, type, k, n }) => {
        const pr = await this.projectAt(t, p);
        const ty = TYPES[type]!;
        if (pr) this.put(TENANTS[t]!, ty, pr.project.id, KEYS[ty][k]!, this.idFor(ty, pr.project.id, KEYS[ty][k]!, n));
      }),
      action("purge", { ...where, crashAfter: Gen.int(-1, 3), thenDelete: Gen.bool() }, async ({ t, p, crashAfter, thenDelete }) => {
        const tenant = TENANTS[t]!;
        const pr = await this.projectAt(t, p);
        if (!pr) return;
        const id = pr.project.id;
        const holds = (type: Type, key?: string) => pr.sources.some((s) => s.source === type && (key === undefined || s.containerKey === key));
        const mine = (d: Doc) => d.tenant === tenant && d.owner === id && (d.type === "confluence" ? holds("confluence") : holds(d.type, d.key));
        const before = this.keys();
        const doomed = new Set([...this.docs].filter(([, d]) => mine(d)).map(([k]) => k));
        const run = () => (thenDelete ? this.service.delete(tenant, id, { purge: true }) : this.service.purge(tenant, id));

        this.failAfter = crashAfter;
        const first = await run().then(() => true, () => false);
        this.failAfter = -1;
        if (!first) {
          for (const k of before) if (!this.docs.has(k) && !doomed.has(k)) this.problems.push("a crashed purge removed a document that is not the project's");
          if (!(await this.service.list(tenant)).some((x) => x.project.id === id)) this.problems.push("a crashed purge lost the project, so it cannot resume");
          await run();
        }
        const expected = new Set([...before].filter((k) => !doomed.has(k)));
        if (!this.same(expected, this.keys())) this.problems.push("purge deleted the wrong documents (env, other project, other tenant, other repo or a container the project no longer holds)");
        if (!thenDelete) {
          const again = this.keys();
          await this.service.purge(tenant, id);
          if (!this.same(again, this.keys())) this.problems.push("a repeated purge changed the index");
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
  }
}

lawTest(() => new CredentialedPurgeLaw());
