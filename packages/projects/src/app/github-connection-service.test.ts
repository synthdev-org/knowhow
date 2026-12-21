import { describe, expect, it } from "vitest";

import { ValidationError } from "../domain/errors.js";
import { AesGcmSecretProtector } from "../adapters/crypto/aes-gcm-secret-protector.js";
import { GithubConnectionService, hashState } from "./github-connection-service.js";
import { GithubTokenService } from "./github-token-service.js";
import { FakeGithubApi, InMemoryGithubConnectionStore } from "./github-test-support.js";
import { GITHUB_APP_PERMISSIONS, buildManifest } from "./github-manifest.js";

const T1 = "tenant-1";
const T2 = "tenant-2";

function world() {
  const store = new InMemoryGithubConnectionStore();
  const api = new FakeGithubApi();
  const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 1) });
  let n = 0;
  const tokens = new GithubTokenService({
    store,
    api,
    signer: { sign: async () => "jwt" },
  });
  const service = new GithubConnectionService({
    store,
    api,
    protector,
    tokens,
    publicBaseUrl: "https://knowhow.example.com/",
    apiPath: "/api/accounts",
    newState: () => `state-${++n}`,
  });
  return { store, api, protector, service, tokens };
}

/** Runs the whole happy path for one tenant/session and returns the connection id. */
async function connect(w: ReturnType<typeof world>, tenantId = T1, session = "s1", account = "acme", installationId = 42) {
  const started = await w.service.start({ tenantId, bindingId: session, accountLogin: account, accountType: "organization" });
  if (started.step !== "register") throw new Error("expected register");
  w.api.manifest = { ...w.api.manifest, ownerLogin: account, slug: `knowhow-${account}` };
  await w.service.completeManifest({ tenantId, bindingId: session, code: "manifest-code", state: started.state });
  const [pending] = (await w.store.list(tenantId)).filter((c) => c.accountLogin === account);
  const install = [...w.store.states.entries()].find(([k, v]) => k.startsWith(tenantId) && v.state.purpose === "install" && v.state.connectionId === pending!.id)!;
  // recover the raw install state: states are deterministic in this world (state-N), find the one whose hash matches
  const raw = Array.from({ length: 50 }, (_, i) => `state-${i + 1}`).find((s) => `${tenantId}\0${hashState(s)}` === install[0])!;
  w.api.userInstallations.set("user-code", [installationId]);
  return { connectionId: pending!.id, installState: raw };
}

describe("manifest", () => {
  it("asks for exactly contents:read and metadata:read, no events, inactive webhook", () => {
    const m = buildManifest({ accountLogin: "acme", publicBaseUrl: "https://k.example/", apiPath: "/api/accounts" }) as Record<string, any>;
    expect(m.default_permissions).toEqual({ contents: "read", metadata: "read" });
    expect(GITHUB_APP_PERMISSIONS).toEqual({ contents: "read", metadata: "read" });
    expect(m.default_events).toEqual([]);
    expect(m.hook_attributes.active).toBe(false);
    expect(m.public).toBe(false);
    expect(m.redirect_url).toBe("https://k.example/api/accounts/github/manifest-callback");
  });
});

describe("GithubConnectionService", () => {
  it("registers by manifest, seals the key and secret, and sends the admin to the install page", async () => {
    const w = world();
    const started = await w.service.start({ tenantId: T1, bindingId: "s1", accountLogin: "acme", accountType: "organization" });
    expect(started).toMatchObject({ step: "register", postUrl: expect.stringContaining("https://github.com/organizations/acme/settings/apps/new?state=") });
    const done = await w.service.completeManifest({ tenantId: T1, bindingId: "s1", code: "c", state: (started as { state: string }).state });
    expect(done.installUrl).toContain("https://github.com/apps/knowhow-acme/installations/new?state=");
    const row = [...w.store.rows.values()][0]!;
    expect(JSON.stringify(row.sealedPrivateKey)).not.toContain("PEM");
    expect(JSON.stringify(row.sealedClientSecret)).not.toContain("client-secret-value");
    expect(row.conn.status).toBe("pending");
  });

  it("uses a user account's own settings page for a personal account", async () => {
    const w = world();
    const r = await w.service.start({ tenantId: T1, bindingId: "s1", accountLogin: "octocat", accountType: "user" });
    expect(r).toMatchObject({ postUrl: expect.stringMatching(/^https:\/\/github\.com\/settings\/apps\/new\?state=/) });
  });

  it("rejects an account name that is not a GitHub login", async () => {
    const w = world();
    for (const bad of ["../x", "a b", "-lead", "", "a".repeat(40), "x?y"]) {
      await expect(w.service.start({ tenantId: T1, bindingId: "s", accountLogin: bad, accountType: "organization" })).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it("rejects a replayed state", async () => {
    const w = world();
    const started = (await w.service.start({ tenantId: T1, bindingId: "s1", accountLogin: "acme", accountType: "organization" })) as { state: string };
    await w.service.completeManifest({ tenantId: T1, bindingId: "s1", code: "c", state: started.state });
    await expect(w.service.completeManifest({ tenantId: T1, bindingId: "s1", code: "c", state: started.state })).rejects.toMatchObject({ field: "state" });
  });

  it("rejects a state used from another session, and does not spend it", async () => {
    const w = world();
    const started = (await w.service.start({ tenantId: T1, bindingId: "s1", accountLogin: "acme", accountType: "organization" })) as { state: string };
    await expect(w.service.completeManifest({ tenantId: T1, bindingId: "attacker", code: "c", state: started.state })).rejects.toMatchObject({ field: "state" });
    await expect(w.service.completeManifest({ tenantId: T1, bindingId: "s1", code: "c", state: started.state })).resolves.toBeDefined();
  });

  it("rejects a state minted by another tenant", async () => {
    const w = world();
    const started = (await w.service.start({ tenantId: T1, bindingId: "s1", accountLogin: "acme", accountType: "organization" })) as { state: string };
    await expect(w.service.completeManifest({ tenantId: T2, bindingId: "s1", code: "c", state: started.state })).rejects.toMatchObject({ field: "state" });
  });

  it("rejects an app registered under a different account than the one asked for", async () => {
    const w = world();
    const started = (await w.service.start({ tenantId: T1, bindingId: "s1", accountLogin: "acme", accountType: "organization" })) as { state: string };
    w.api.manifest = { ...w.api.manifest, ownerLogin: "someone-else" };
    await expect(w.service.completeManifest({ tenantId: T1, bindingId: "s1", code: "c", state: started.state })).rejects.toMatchObject({ field: "account" });
    expect(w.store.rows.size).toBe(0);
  });

  it("binds an installation only when the installing user can reach it", async () => {
    const w = world();
    const { connectionId, installState } = await connect(w);
    const bound = await w.service.completeInstall({ tenantId: T1, bindingId: "s1", installationId: 42, code: "user-code", state: installState });
    expect(bound).toMatchObject({ id: connectionId, status: "connected", installationId: 42 });
  });

  it("rejects a spoofed installation id the user cannot reach", async () => {
    const w = world();
    const { installState } = await connect(w);
    await expect(w.service.completeInstall({ tenantId: T1, bindingId: "s1", installationId: 999, code: "user-code", state: installState })).rejects.toMatchObject({ field: "installation_id" });
    expect((await w.store.list(T1))[0]!.status).toBe("pending");
  });

  it("never stores or returns the user access token", async () => {
    const w = world();
    const { installState } = await connect(w);
    const bound = await w.service.completeInstall({ tenantId: T1, bindingId: "s1", installationId: 42, code: "user-code", state: installState });
    expect(JSON.stringify(bound)).not.toContain("user-token");
    expect(JSON.stringify([...w.store.rows.values()])).not.toContain("user-token");
  });

  it("does not let a second tenant claim an installation another tenant proved", async () => {
    const w = world();
    const a = await connect(w, T1, "s1", "acme", 42);
    await w.service.completeInstall({ tenantId: T1, bindingId: "s1", installationId: 42, code: "user-code", state: a.installState });
    const b = await connect(w, T2, "s2", "other", 42);
    await expect(w.service.completeInstall({ tenantId: T2, bindingId: "s2", installationId: 42, code: "user-code", state: b.installState })).rejects.toMatchObject({ reason: "duplicate" });
  });

  it("resumes at the install page for an account whose app exists but is not installed, and refuses a connected one", async () => {
    const w = world();
    const first = await connect(w);
    const resumed = await w.service.start({ tenantId: T1, bindingId: "s1", accountLogin: "acme", accountType: "organization" });
    expect(resumed.step).toBe("install");
    await w.service.completeInstall({ tenantId: T1, bindingId: "s1", installationId: 42, code: "user-code", state: first.installState });
    await expect(w.service.start({ tenantId: T1, bindingId: "s1", accountLogin: "acme", accountType: "organization" })).rejects.toMatchObject({ reason: "duplicate" });
  });

  it("disconnect removes that connection only", async () => {
    const w = world();
    const a = await connect(w, T1, "s1", "acme", 42);
    await w.service.completeInstall({ tenantId: T1, bindingId: "s1", installationId: 42, code: "user-code", state: a.installState });
    const b = await connect(w, T1, "s1", "other", 43);
    w.api.userInstallations.set("user-code", [43]);
    await w.service.completeInstall({ tenantId: T1, bindingId: "s1", installationId: 43, code: "user-code", state: b.installState });
    await w.service.disconnect(T1, a.connectionId);
    expect((await w.service.list(T1)).map((c) => c.accountLogin)).toEqual(["other"]);
    expect(await w.store.getSealedPrivateKey(T1, a.connectionId)).toBeUndefined();
    expect(await w.store.getSealedPrivateKey(T1, b.connectionId)).toBeDefined();
  });

  it("lists repositories through an installation token and rejects a foreign connection id", async () => {
    const w = world();
    const a = await connect(w);
    await w.service.completeInstall({ tenantId: T1, bindingId: "s1", installationId: 42, code: "user-code", state: a.installState });
    expect(await w.service.listRepositories(T1, a.connectionId)).toEqual(w.api.repos);
    await expect(w.service.listRepositories(T2, a.connectionId)).rejects.toMatchObject({ field: "connectionId" });
  });
});
