// Unit tests for the Project wrappers (rule-testing rule 4: only the ProjectAdmin / ContainerIndexingPolicyAdmin ports are faked).
import { describe, expect, it, vi } from "vitest";

import type { ProjectWithSources } from "@knowhow/projects";

import { ForbiddenError, ValidationError } from "../domain/errors.js";
import {
  AddAccountProjectSource,
  CreateAccountProject,
  DeleteAccountProject,
  DisableAccountProject,
  PurgeAccountProjectData,
  GetAccountProject,
  GetAccountProjectSourceStatus,
  ListAccountProjects,
  ListAccountRepoCandidates,
  ListAccountSourcesWithCredential,
  MAX_REPO_CANDIDATES,
  RemoveAccountProjectSource,
  SetAccountProjectSourcePolicy,
  UpdateAccountProject,
  UpdateAccountProjectSource,
} from "./projects.js";

const POLICY = { llmEnrichment: false };
const PROJECT = { id: "p1", tenantId: "t1", name: "n", status: "active", policy: POLICY, createdAt: "", updatedAt: "" } as const;
const SOURCE = { id: "s1", projectId: "p1", tenantId: "t1", source: "code", containerKey: "repo", config: {}, scopes: ["eng"], trustTier: 2, sensitivity: "internal", status: "active", createdAt: "", updatedAt: "" } as const;
const WITH: ProjectWithSources = { project: PROJECT, sources: [SOURCE] };

function admin() {
  return {
    create: vi.fn(async () => WITH),
    update: vi.fn(async () => ({ ...PROJECT, policy: { llmEnrichment: true } })),
    disable: vi.fn(async () => PROJECT),
    addSource: vi.fn(async () => SOURCE),
    updateSource: vi.fn(async () => SOURCE),
    removeSource: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    purge: vi.fn(async () => ({ documentsDeleted: 2, sourcesSkipped: 0 })),
    list: vi.fn(async () => [WITH]),
    get: vi.fn(async () => WITH),
  };
}
const as = (role: "admin" | "member") => ({ actingRole: role, actingUserId: "u1", tenantId: "t1" });
const SRC_INPUT = { source: "code", config: { path: "/x" }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const };

describe("lifecycle wrappers", () => {
  it("delete retains data unless purge is asked for, and audits it", async () => {
    const a = admin();
    const log = vi.fn();
    await new DeleteAccountProject({ admin: a, auditLog: log }).execute({ ...as("admin"), projectId: "p1" });
    await new DeleteAccountProject({ admin: a, auditLog: log }).execute({ ...as("admin"), projectId: "p1", purge: true });
    expect(a.delete.mock.calls).toEqual([["t1", "p1", { purge: false }], ["t1", "p1", { purge: true }]]);
    expect(log.mock.calls.map(([e]) => [e.event, e.purged])).toEqual([["project_deleted", false], ["project_deleted", true]]);
  });
  it("purge returns the port's result and audits it", async () => {
    const log = vi.fn();
    expect(await new PurgeAccountProjectData({ admin: admin(), auditLog: log }).execute({ ...as("admin"), projectId: "p1" })).toEqual({ documentsDeleted: 2, sourcesSkipped: 0 });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "project_purged", documentsDeleted: 2 }));
  });
});

describe("mutating wrappers", () => {
  const cases: Array<[string, (a: ReturnType<typeof admin>, role: "admin" | "member") => Promise<unknown>, keyof ReturnType<typeof admin>]> = [
    ["create", (a, r) => new CreateAccountProject({ admin: a, auditLog: () => undefined }).execute({ ...as(r), name: "n", policy: POLICY, sources: [SRC_INPUT] }), "create"],
    ["update", (a, r) => new UpdateAccountProject({ admin: a, auditLog: () => undefined }).execute({ ...as(r), projectId: "p1", name: "m" }), "update"],
    ["disable", (a, r) => new DisableAccountProject({ admin: a, auditLog: () => undefined }).execute({ ...as(r), projectId: "p1" }), "disable"],
    ["addSource", (a, r) => new AddAccountProjectSource({ admin: a }).execute({ ...as(r), projectId: "p1", ...SRC_INPUT }), "addSource"],
    ["updateSource", (a, r) => new UpdateAccountProjectSource({ admin: a }).execute({ ...as(r), projectId: "p1", sourceId: "s1", scopes: ["a"] }), "updateSource"],
    ["delete", (a, r) => new DeleteAccountProject({ admin: a, auditLog: () => undefined }).execute({ ...as(r), projectId: "p1" }), "delete"],
    ["purge", (a, r) => new PurgeAccountProjectData({ admin: a, auditLog: () => undefined }).execute({ ...as(r), projectId: "p1" }), "purge"],
    ["removeSource", (a, r) => new RemoveAccountProjectSource({ admin: a }).execute({ ...as(r), projectId: "p1", sourceId: "s1" }), "removeSource"],
  ];
  it.each(cases)("%s: 403 for a member, port untouched", async (_n, run, method) => {
    const a = admin();
    await expect(run(a, "member")).rejects.toBeInstanceOf(ForbiddenError);
    for (const fn of Object.values(a)) expect(fn).not.toHaveBeenCalled();
    expect(method).toBeTruthy();
  });
  it.each(cases)("%s: an admin delegates exactly once with the session tenant", async (_n, run, method) => {
    const a = admin();
    await run(a, "admin");
    expect(a[method]).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(a[method].mock.calls[0])).toContain("t1");
  });
});

describe("audit lines", () => {
  it("project_created records actor, tenant, project and policy", async () => {
    const log = vi.fn();
    await new CreateAccountProject({ admin: admin(), auditLog: log }).execute({ ...as("admin"), name: "n", policy: POLICY, sources: [SRC_INPUT] });
    expect(log).toHaveBeenCalledWith({ event: "project_created", userId: "u1", tenantId: "t1", projectId: "p1", previous: null, policy: POLICY });
  });
  it("a policy edit records previous -> new; a rename alone logs nothing and reads nothing", async () => {
    const log = vi.fn();
    const a = admin();
    await new UpdateAccountProject({ admin: a, auditLog: log }).execute({ ...as("admin"), projectId: "p1", name: "x" });
    expect(log).not.toHaveBeenCalled();
    expect(a.get).not.toHaveBeenCalled();
    await new UpdateAccountProject({ admin: a, auditLog: log }).execute({ ...as("admin"), projectId: "p1", policy: { llmEnrichment: true } });
    expect(log).toHaveBeenCalledWith({ event: "project_policy_changed", userId: "u1", tenantId: "t1", projectId: "p1", previous: POLICY, policy: { llmEnrichment: true } });
  });
});

describe("source audit lines (Phase 8, R10): actor, tenant, project, source type; the credential only as a yes/no", () => {
  const SECRET = "xoxb-never-in-a-log-line";
  it("add, update (credential replaced) and remove each write one line and none holds the value", async () => {
    const log = vi.fn();
    const a = admin();
    await new AddAccountProjectSource({ admin: a, auditLog: log }).execute({ ...as("admin"), projectId: "p1", ...SRC_INPUT, config: { token: SECRET, channel: "C1" } });
    await new UpdateAccountProjectSource({ admin: a, auditLog: log }).execute({ ...as("admin"), projectId: "p1", sourceId: "s1", config: { token: SECRET } });
    await new UpdateAccountProjectSource({ admin: a, auditLog: log }).execute({ ...as("admin"), projectId: "p1", sourceId: "s1", scopes: ["x"] });
    await new RemoveAccountProjectSource({ admin: a, auditLog: log }).execute({ ...as("admin"), projectId: "p1", sourceId: "s1" });
    expect(log.mock.calls.map(([e]) => [e.event, e.credentialSet ?? e.credentialReplaced])).toEqual([
      ["project_source_added", true],
      ["project_source_updated", true],
      ["project_source_updated", false],
      ["project_source_removed", undefined],
    ]);
    expect(log.mock.calls[0]![0]).toMatchObject({ userId: "u1", tenantId: "t1", projectId: "p1", sourceId: "s1", sourceType: "code" });
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  });
  it("a refused write (member) writes no line", async () => {
    const log = vi.fn();
    await expect(new AddAccountProjectSource({ admin: admin(), auditLog: log }).execute({ ...as("member"), projectId: "p1", ...SRC_INPUT })).rejects.toBeInstanceOf(ForbiddenError);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("ListAccountSourcesWithCredential", () => {
  it("answers an admin from the port and a member with nothing, without touching the port", async () => {
    const port = { sourceIdsWithSecret: vi.fn(async () => new Set(["s1"])) };
    expect([...(await new ListAccountSourcesWithCredential({ admin: port }).execute({ actingRole: "admin", tenantId: "t1" }))]).toEqual(["s1"]);
    expect((await new ListAccountSourcesWithCredential({ admin: port }).execute({ actingRole: "member", tenantId: "t1" })).size).toBe(0);
    expect(port.sourceIdsWithSecret).toHaveBeenCalledTimes(1);
    expect(port.sourceIdsWithSecret).toHaveBeenCalledWith("t1");
  });
});

describe("read wrappers", () => {
  it("let a member read", async () => {
    const a = admin();
    await expect(new ListAccountProjects({ admin: a }).execute({ actingRole: "member", tenantId: "t1" })).resolves.toEqual([WITH]);
    await expect(new GetAccountProject({ admin: a }).execute({ actingRole: "member", tenantId: "t1", projectId: "p1" })).resolves.toEqual(WITH);
    const statuses = { execute: vi.fn(async () => [{ projectId: "p1", sourceId: "s1", status: "healthy" as const }]) };
    await expect(new GetAccountProjectSourceStatus({ statuses }).execute({ actingRole: "member", tenantId: "t1" })).resolves.toHaveLength(1);
    expect(statuses.execute).toHaveBeenCalledWith("t1");
  });
});

describe("ListAccountRepoCandidates", () => {
  it("is admin-only and never discovers for a member", async () => {
    const discover = vi.fn(async () => []);
    await expect(new ListAccountRepoCandidates({ discover }).execute({ actingRole: "member", tenantId: "t1" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(discover).not.toHaveBeenCalled();
  });
  it("caps the result and flags truncation", async () => {
    const many = Array.from({ length: MAX_REPO_CANDIDATES + 5 }, (_, i) => ({ path: `/r/${i}`, name: `${i}` }));
    const out = await new ListAccountRepoCandidates({ discover: async () => many }).execute({ actingRole: "admin", tenantId: "t1" });
    expect(out.repos).toHaveLength(MAX_REPO_CANDIDATES);
    expect(out.truncated).toBe(true);
  });
});

describe("SetAccountProjectSourcePolicy", () => {
  const policyAdmin = () => ({
    get: vi.fn(async () => null),
    set: vi.fn(async () => ({ policy: { source: "code", containerKey: "repo", llmEnrichment: false, layer2Enabled: null, layer4Enabled: null, updatedAt: "" }, stampsPending: false })),
  });
  const base = { ...as("admin"), projectId: "p1", sourceId: "s1" };

  it("is forbidden for a member", async () => {
    const p = policyAdmin();
    await expect(new SetAccountProjectSourcePolicy({ admin: admin(), policyAdmin: p }).execute({ ...base, actingRole: "member", llmEnrichment: false })).rejects.toBeInstanceOf(ForbiddenError);
    expect(p.set).not.toHaveBeenCalled();
  });
  it("resolves the container from the project's own source and logs the change", async () => {
    const p = policyAdmin();
    const log = vi.fn();
    const out = await new SetAccountProjectSourcePolicy({ admin: admin(), policyAdmin: p, auditLog: log }).execute({ ...base, llmEnrichment: false });
    expect(p.set).toHaveBeenCalledWith("t1", "code", "repo", { llmEnrichment: false, layer2Enabled: undefined, layer4Enabled: undefined });
    expect(out).toEqual({ stampsPending: false });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "project_policy_changed", sourceId: "s1", previous: null }));
  });
  it("rejects an empty edit and a source that is not in the project, without writing", async () => {
    const p = policyAdmin();
    const uc = new SetAccountProjectSourcePolicy({ admin: admin(), policyAdmin: p });
    await expect(uc.execute(base)).rejects.toBeInstanceOf(ValidationError);
    await expect(uc.execute({ ...base, sourceId: "other", llmEnrichment: false })).rejects.toBeInstanceOf(ValidationError);
    expect(p.set).not.toHaveBeenCalled();
  });
});
