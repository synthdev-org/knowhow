// ProjectAdminService with GitHub-flavoured code sources: a pasted token is sealed bound to the new source's own id,
// stored beside it, never in config; replacing seals again; removing/deleting removes the mirror; the flag-off case rejects.
import { describe, expect, it } from "vitest";

import { AesGcmSecretProtector } from "../adapters/crypto/aes-gcm-secret-protector.js";
import { ProjectAdminService } from "./project-admin-service.js";
import { CodeSourceDescriptor } from "./code-source-descriptor.js";
import { GithubRepoSourceDescriptor } from "./github-repo-source-descriptor.js";
import { FakeGithubApi, InMemoryGithubConnectionStore } from "./github-test-support.js";
import { GithubTokenService } from "./github-token-service.js";
import { fakeDiscovery, fakeRealpath, InMemoryProjectStore, RecordingContainerPolicyClearer } from "./test-support.js";

const TOKEN = "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz";
const TOKEN2 = "github_pat_22ZYXWVUT9zyxwvutsrqponmlkjihgfedcba";

function world(opts: { patEnabled?: boolean; withProtector?: boolean } = {}) {
  const connections = new InMemoryGithubConnectionStore();
  const api = new FakeGithubApi();
  const tokens = new GithubTokenService({ store: connections, api, signer: { sign: async () => "j" } });
  const github = new GithubRepoSourceDescriptor({ connections, tokens, api, isValidGlob: () => true, patEnabled: opts.patEnabled ?? true });
  const code = new CodeSourceDescriptor({ allowedRoots: () => [], realpath: fakeRealpath([]), discovery: fakeDiscovery({}), isValidGlob: () => true, github });
  const store = new InMemoryProjectStore();
  const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 8) });
  const removed: string[] = [];
  const service = new ProjectAdminService({
    store,
    descriptors: new Map([["code", code]]),
    reservedKeys: { list: async () => [] },
    containerPolicy: new RecordingContainerPolicyClearer(),
    secrets: opts.withProtector === false ? undefined : protector,
    mirrors: { remove: async (_t, id) => void removed.push(id) },
  });
  return { service, store, protector, removed, api };
}
const input = (token: string = TOKEN) => ({ source: "code", config: { origin: "github", auth: "pat", owner: "acme", repo: "widgets", token }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const });
const policy = { llmEnrichment: false };

describe("GitHub sources in ProjectAdminService", () => {
  it("seals a pasted token bound to the source's id and keeps it out of the stored source", async () => {
    const { service, store, protector } = world();
    const { project, sources } = await service.create({ tenantId: "t1", name: "p", policy, sources: [input()] });
    const source = sources[0]!;
    expect(JSON.stringify(source)).not.toContain("github_pat_");
    expect(JSON.stringify(await service.get("t1", project.id))).not.toContain("github_pat_");
    const sealed = (await store.getSourceSecret("t1", source.id))!;
    expect(JSON.stringify(sealed)).not.toContain("github_pat_");
    expect(await protector.open(sealed, { tenantId: "t1", recordId: source.id, kind: "github_pat" })).toBe(TOKEN);
    await expect(protector.open(sealed, { tenantId: "t2", recordId: source.id, kind: "github_pat" })).rejects.toThrow();
  });

  it("replaces the token on update and keeps it when the update carries none", async () => {
    const { service, store, protector } = world();
    const { project, sources } = await service.create({ tenantId: "t1", name: "p", policy, sources: [input()] });
    const id = sources[0]!.id;
    const before = await store.getSourceSecret("t1", id);
    await service.updateSource({ tenantId: "t1", projectId: project.id, sourceId: id, config: { ...input().config, token: undefined } });
    expect(await store.getSourceSecret("t1", id)).toEqual(before);
    await service.updateSource({ tenantId: "t1", projectId: project.id, sourceId: id, config: input(TOKEN2).config });
    expect(await protector.open((await store.getSourceSecret("t1", id))!, { tenantId: "t1", recordId: id, kind: "github_pat" })).toBe(TOKEN2);
  });

  it("rejects a pasted token when no protector is wired, and stores nothing", async () => {
    const { service, store } = world({ withProtector: false });
    await expect(service.create({ tenantId: "t1", name: "p", policy, sources: [input()] })).rejects.toMatchObject({ field: "sources[0].token" });
    expect(store.projects.size).toBe(0);
    expect(store.secrets.size).toBe(0);
  });

  it("rejects a classic token before anything is stored", async () => {
    const { service, store } = world();
    await expect(service.create({ tenantId: "t1", name: "p", policy, sources: [input("ghp_0123456789abcdefghijklmnopqrstuvwxyz")] })).rejects.toMatchObject({ field: "sources[0].token" });
    expect(store.sources.size).toBe(0);
  });

  it("removes the mirror when a source is removed or its project deleted, and the token goes with the source", async () => {
    const { service, store, removed } = world();
    const { project, sources } = await service.create({ tenantId: "t1", name: "p", policy, sources: [input()] });
    const second = await service.addSource({ tenantId: "t1", projectId: project.id, ...{ ...input(), config: { ...input().config, repo: "gadgets" } } }).catch(() => undefined);
    // gadgets is not a repo the fake PAT check knows, but inspectPat answers for any repo: it is added
    expect(second).toBeDefined();
    await service.removeSource("t1", project.id, second!.id);
    expect(removed).toEqual([second!.id]);
    expect(store.secrets.has(second!.id)).toBe(false);
    await service.delete("t1", project.id);
    expect(removed).toEqual([second!.id, sources[0]!.id]);
    expect(store.secrets.size).toBe(0);
  });
});
