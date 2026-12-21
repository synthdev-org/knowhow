import { describe, expect, it } from "vitest";

import { GithubRepoSourceDescriptor } from "./github-repo-source-descriptor.js";
import { FakeGithubApi, InMemoryGithubConnectionStore } from "./github-test-support.js";
import { GithubTokenService } from "./github-token-service.js";

const TOKEN = "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz";

async function setup(over: { patEnabled?: boolean } = {}) {
  const connections = new InMemoryGithubConnectionStore();
  await connections.create({ id: "c1", tenantId: "t1", accountLogin: "acme", accountType: "organization", appId: 7, appSlug: "s", clientId: "x", sealedPrivateKey: { keyId: "k", ciphertext: "x" }, sealedClientSecret: { keyId: "k", ciphertext: "x" } });
  await connections.bindInstallation("t1", "c1", 42);
  const api = new FakeGithubApi();
  const tokens = new GithubTokenService({ store: connections, api, signer: { sign: async () => "jwt" } });
  const descriptor = new GithubRepoSourceDescriptor({ connections, tokens, api, isValidGlob: (g) => !g.includes("[["), patEnabled: over.patEnabled ?? true, now: () => new Date("2026-06-01T00:00:00Z") });
  return { api, descriptor };
}
const ctx = { tenantId: "t1", takenKeys: new Set<string>() };
const app = { origin: "github", auth: "app", connectionId: "c1", owner: "acme", repo: "widgets" };
const pat = { origin: "github", auth: "pat", owner: "acme", repo: "widgets", token: TOKEN };

describe("GithubRepoSourceDescriptor: app connection", () => {
  it("accepts a repo the installation lists, defaulting to its default branch", async () => {
    const { descriptor } = await setup();
    expect(await descriptor.validate(app, ctx)).toEqual({
      containerKey: "acme-widgets",
      config: { origin: "github", auth: "app", owner: "acme", repo: "acme/widgets", name: "widgets", branch: "main", connectionId: "c1" },
    });
  });

  it("rejects a repo the installation does not list", async () => {
    const { descriptor } = await setup();
    await expect(descriptor.validate({ ...app, repo: "secret-repo" }, ctx)).rejects.toMatchObject({ field: "repo" });
  });

  it("rejects another tenant's or an unconnected connection", async () => {
    const { descriptor } = await setup();
    await expect(descriptor.validate({ ...app, connectionId: "nope" }, ctx)).rejects.toMatchObject({ field: "connectionId" });
    await expect(descriptor.validate(app, { ...ctx, tenantId: "t2" })).rejects.toMatchObject({ field: "connectionId" });
  });

  it("rejects hostile owner, repo and branch values", async () => {
    const { descriptor } = await setup();
    for (const owner of ["a/b", "..", "user:pw@evil", "a b"]) await expect(descriptor.validate({ ...app, owner }, ctx)).rejects.toMatchObject({ field: "owner" });
    for (const repo of ["a/b", "..", ".", "x.git", "a b", "x?y=1", ""]) await expect(descriptor.validate({ ...app, repo }, ctx)).rejects.toMatchObject({ field: "repo" });
    await expect(descriptor.validate({ ...app, branch: "--output=/etc/x" }, ctx)).rejects.toMatchObject({ field: "branch" });
  });

  it("keeps the key stable on update and derives a free one on create", async () => {
    const { descriptor } = await setup();
    expect((await descriptor.validate(app, { ...ctx, takenKeys: new Set(["acme-widgets"]) })).containerKey).toBe("acme-widgets-2");
    expect((await descriptor.validate(app, { ...ctx, currentKey: "kept" })).containerKey).toBe("kept");
  });
});

describe("GithubRepoSourceDescriptor: pasted fine-grained token", () => {
  it("returns the token as a secret and keeps it out of the config", async () => {
    const { descriptor } = await setup();
    const out = await descriptor.validate(pat, ctx);
    expect(out.secret).toEqual({ kind: "github_pat", value: TOKEN });
    expect(JSON.stringify(out.config)).not.toContain("github_pat_");
    expect(out.config).toMatchObject({ auth: "pat", patExpiresAt: "2099-01-01T00:00:00.000Z" });
  });

  it("rejects a classic token without calling GitHub, and never echoes it", async () => {
    const { descriptor, api } = await setup();
    const error = await descriptor.validate({ ...pat, token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }, ctx).catch((e: Error) => e);
    expect(error).toMatchObject({ field: "token" });
    expect(String(error)).not.toContain("ghp_");
    expect(api.calls).toEqual([]);
  });

  it("rejects anything that is not a fine-grained token", async () => {
    const { descriptor } = await setup();
    for (const token of ["hunter2", "github_pat_short", 42, "github_pat_" + "x".repeat(400)]) {
      await expect(descriptor.validate({ ...pat, token }, ctx)).rejects.toMatchObject({ field: "token" });
    }
  });

  it("rejects a token that cannot read the repo or has expired", async () => {
    const { descriptor, api } = await setup();
    api.pat = new Error("401");
    await expect(descriptor.validate(pat, ctx)).rejects.toMatchObject({ field: "token" });
    api.pat = { defaultBranch: "main", expiresAt: "2026-05-01T00:00:00.000Z" };
    await expect(descriptor.validate(pat, ctx)).rejects.toMatchObject({ field: "token" });
  });

  it("is rejected when the pasted-token flag is off", async () => {
    const { descriptor } = await setup({ patEnabled: false });
    await expect(descriptor.validate(pat, ctx)).rejects.toMatchObject({ field: "auth" });
  });

  it("on update without a token keeps the sealed one for the same repo only", async () => {
    const { descriptor, api } = await setup();
    const created = await descriptor.validate(pat, ctx);
    const without = { ...pat, token: undefined };
    const kept = await descriptor.validate(without, { ...ctx, currentKey: "k", currentConfig: created.config });
    expect(kept.secret).toBeUndefined();
    expect(kept.config).toMatchObject({ patExpiresAt: "2099-01-01T00:00:00.000Z" });
    await expect(descriptor.validate({ ...without, repo: "other" }, { ...ctx, currentKey: "k", currentConfig: created.config })).rejects.toMatchObject({ field: "token" });
    expect(api.calls.filter((c) => c.method === "inspectPat")).toHaveLength(1);
  });
});
