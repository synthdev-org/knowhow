// Phase 5 law (plan-project-onboarding.md "Laws"): no action by a member changes a project; no tenant changes another's.
// Always runs (no database): the REAL accounts wrappers over the REAL ProjectAdminService and in-memory store; fakes only
// at ports (the store, the container-policy admin, discovery).
//
// Model: two tenants, each with admin and member callers. After EVERY step, whatever the order of seeds, member attempts
// and cross-tenant attempts: (1) a member's call of any wrapper is Forbidden; (2) an admin acting for tenant X with an id
// that belongs to tenant Y is "not found"; (3) neither ever changes a stored project or source, writes a container
// policy, or starts a discovery walk; (4) the stored state equals what legitimate admin seeds put there.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";

import {
  AddAccountProjectSource,
  CreateAccountProject,
  DeleteAccountProject,
  DisableAccountProject,
  ListAccountRepoCandidates,
  PurgeAccountProjectData,
  RemoveAccountProjectSource,
  SetAccountProjectSourcePolicy,
  UpdateAccountProject,
  UpdateAccountProjectSource,
} from "../packages/accounts/src/app/projects.ts";
import { ForbiddenError } from "../packages/accounts/src/domain/errors.ts";
import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { ProjectAdminService } from "../packages/projects/src/app/project-admin-service.ts";
import { SlackSourceDescriptor } from "../packages/projects/src/app/slack-source-descriptor.ts";
import { codeDescriptorFixture, InMemoryProjectStore, RecordingContainerPolicyClearer } from "../packages/projects/src/app/test-support.ts";
import { ProjectNotFoundError, ProjectSourceNotFoundError } from "../packages/projects/src/domain/errors.ts";
import { lawTest } from "@quodlex/lexlegis/vitest";

const TENANTS = ["t-1", "t-2"] as const;
const REPOS = [["/srv/repos/a", "/srv/repos/b"], ["/srv/other/x"]] as const;
const SRC = (path: string) => ({ source: "code", config: { path }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const });
// Phase 8 extension: a credentialed source (pasted token) is no easier to add or re-credential than a code path.
const SLACK_TOKEN = "xoxb-0000000000-lawtoken";
const SLACK_SRC = { source: "slack", config: { channelId: "C0123456789", token: SLACK_TOKEN }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const };
const NOW = { auditLog: () => undefined };

class ProjectsManagementAuthzLaw extends Law {
  store = new InMemoryProjectStore();
  policyWrites = 0;
  discoveries = 0;
  problems: string[] = [];
  seeded: Array<{ t: number; projectId: string; sourceId: string }> = [];
  expected = "";

  private w!: {
    create: CreateAccountProject;
    update: UpdateAccountProject;
    disable: DisableAccountProject;
    add: AddAccountProjectSource;
    updateSource: UpdateAccountProjectSource;
    remove: RemoveAccountProjectSource;
    policy: SetAccountProjectSourcePolicy;
    discover: ListAccountRepoCandidates;
    del: DeleteAccountProject;
    purge: PurgeAccountProjectData;
  };

  override async beforeRun() {
    this.store = new InMemoryProjectStore();
    this.policyWrites = 0;
    this.discoveries = 0;
    this.problems = [];
    this.seeded = [];
    const admin = new ProjectAdminService({
      store: this.store,
      descriptors: new Map<string, import("../packages/projects/src/domain/ports.ts").SourceTypeDescriptor>([
        ["code", codeDescriptorFixture()],
        ["slack", new SlackSourceDescriptor({ probe: { probe: async () => "ok" } })],
      ]),
      secrets: new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 7) }),
      reservedKeys: { list: async () => [] },
      containerPolicy: new RecordingContainerPolicyClearer(),
    });
    const policyAdmin = {
      get: async () => null,
      set: async () => {
        this.policyWrites++;
        return { policy: null, stampsPending: false };
      },
    };
    this.w = {
      create: new CreateAccountProject({ admin, ...NOW }),
      update: new UpdateAccountProject({ admin, ...NOW }),
      disable: new DisableAccountProject({ admin, ...NOW }),
      add: new AddAccountProjectSource({ admin }),
      updateSource: new UpdateAccountProjectSource({ admin }),
      remove: new RemoveAccountProjectSource({ admin }),
      policy: new SetAccountProjectSourcePolicy({ admin, policyAdmin, ...NOW }),
      del: new DeleteAccountProject({ admin, ...NOW }),
      purge: new PurgeAccountProjectData({ admin, ...NOW }),
      discover: new ListAccountRepoCandidates({ discover: async () => { this.discoveries++; return []; } }),
    };
    this.expected = await this.snapshot();
  }

  given() {}
  override runs() { return 200; }
  override maxActions() { return 14; }

  private async snapshot(): Promise<string> {
    const all = await Promise.all(TENANTS.map((t) => this.store.listProjects(t)));
    return JSON.stringify(all);
  }

  /** Runs every wrapper with the given identity against `target`'s ids. */
  private attempts(role: "admin" | "member", actingTenant: string, target: { projectId: string; sourceId: string }, repo: string) {
    const who = { actingRole: role, actingUserId: "u", tenantId: actingTenant };
    return [
      () => this.w.create.execute({ ...who, name: "attempt", policy: { llmEnrichment: false }, sources: [SRC(repo)] }),
      () => this.w.update.execute({ ...who, projectId: target.projectId, name: "hijacked", policy: { llmEnrichment: true } }),
      () => this.w.disable.execute({ ...who, projectId: target.projectId }),
      () => this.w.add.execute({ ...who, projectId: target.projectId, ...SRC(repo) }),
      () => this.w.updateSource.execute({ ...who, projectId: target.projectId, sourceId: target.sourceId, status: "disabled" }),
      () => this.w.remove.execute({ ...who, projectId: target.projectId, sourceId: target.sourceId }),
      () => this.w.policy.execute({ ...who, projectId: target.projectId, sourceId: target.sourceId, llmEnrichment: true }),
      () => this.w.discover.execute({ actingRole: role, tenantId: actingTenant }),
      () => this.w.del.execute({ ...who, projectId: target.projectId, purge: true }),
      () => this.w.purge.execute({ ...who, projectId: target.projectId }),
      () => this.w.add.execute({ ...who, projectId: target.projectId, ...SLACK_SRC }),
      () => this.w.updateSource.execute({ ...who, projectId: target.projectId, sourceId: target.sourceId, config: { token: SLACK_TOKEN } }),
    ];
  }

  actions() {
    return [
      // A legitimate admin seed: the only thing allowed to change the store.
      action("adminSeeds", { t: Gen.int(0, 1), r: Gen.int(0, 3), n: Gen.int(0, 9999) }, async ({ t, r, n }) => {
        const repo = REPOS[t]![r % REPOS[t]!.length]!;
        try {
          const created = await this.w.create.execute({ actingRole: "admin", actingUserId: "u", tenantId: TENANTS[t]!, name: `seed-${n}`, policy: { llmEnrichment: false }, sources: [SRC(repo)] });
          this.seeded.push({ t, projectId: created.project.id, sourceId: created.sources[0]!.id });
        } catch {
          // a duplicate key / name is a legitimate refusal: the store is unchanged
        }
        this.expected = await this.snapshot();
      }),
      action("memberTries", { which: Gen.int(0, 9), op: Gen.int(0, 11), t: Gen.int(0, 1) }, async ({ which, op, t }) => {
        const target = this.seeded.length ? this.seeded[which % this.seeded.length]! : { t, projectId: "none", sourceId: "none" };
        const res = await this.attempts("member", TENANTS[t]!, target, REPOS[t]![0]!)[op]!().then(() => "ok", (e: unknown) => e);
        if (!(res instanceof ForbiddenError)) this.problems.push(`member op ${op} was not Forbidden: ${String(res)}`);
      }),
      action("otherTenantAdminTries", { which: Gen.int(0, 9), op: Gen.choice([1, 2, 3, 4, 5, 6, 8, 9, 10, 11]) }, async ({ which, op }) => {
        if (!this.seeded.length) return;
        const target = this.seeded[which % this.seeded.length]!;
        const intruder = TENANTS[1 - target.t]!;
        // ops 1-6, 8-11 all address an existing project/source by id: they must be "not found" for another tenant
        const res = await this.attempts("admin", intruder, target, REPOS[1 - target.t]![0]!)[op]!().then(() => "ok", (e: unknown) => e);
        if (!(res instanceof ProjectNotFoundError || res instanceof ProjectSourceNotFoundError)) {
          this.problems.push(`another tenant's admin op ${op} was not "not found": ${String(res)}`);
        }
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    c.verify((await this.snapshot()) === this.expected, "a member or another tenant changed a stored project or source");
    c.verify(this.policyWrites === 0, "a container policy was written by a member or another tenant");
    c.verify(this.discoveries === 0, "a discovery walk was started by a member");
  }
}

lawTest(() => new ProjectsManagementAuthzLaw());
