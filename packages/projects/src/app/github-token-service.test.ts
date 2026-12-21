import { describe, expect, it } from "vitest";

import { InstallationRevokedError, type TokenOutcome } from "../domain/github.js";
import { GithubTokenService } from "./github-token-service.js";
import { FakeGithubApi, InMemoryGithubConnectionStore } from "./github-test-support.js";

async function setup(status: "connected" | "pending" = "connected") {
  const store = new InMemoryGithubConnectionStore();
  await store.create({ id: "c1", tenantId: "t1", accountLogin: "acme", accountType: "organization", appId: 7, appSlug: "s", clientId: "x", sealedPrivateKey: { keyId: "k", ciphertext: "x" }, sealedClientSecret: { keyId: "k", ciphertext: "x" } });
  if (status === "connected") await store.bindInstallation("t1", "c1", 42);
  const api = new FakeGithubApi();
  const outcomes: TokenOutcome[] = [];
  const claims: Record<string, unknown>[] = [];
  const service = new GithubTokenService({
    store,
    api,
    signer: { sign: async (_ref, c) => (claims.push(c), "jwt") },
    metrics: { tokenRequest: (o) => outcomes.push(o), apiRequest: () => undefined },
    now: () => 1_700_000_000_000,
  });
  return { store, api, service, outcomes, claims };
}

describe("GithubTokenService", () => {
  it("requests one token narrowed to the single repo and signs a short-lived JWT for the app", async () => {
    const { service, api, claims, outcomes } = await setup();
    expect(await service.mint("t1", "c1", "widgets")).toBe("inst-token-1");
    expect(api.calls.find((c) => c.method === "createInstallationToken")!.args).toEqual(["jwt", 42, "widgets"]);
    expect(claims[0]).toEqual({ iss: "7", iat: 1_700_000_000 - 60, exp: 1_700_000_000 + 540 });
    expect(outcomes).toEqual(["ok"]);
  });

  it("mints a fresh token on every call (nothing is cached)", async () => {
    const { service } = await setup();
    expect(await service.mint("t1", "c1", "widgets")).not.toBe(await service.mint("t1", "c1", "widgets"));
  });

  it("marks the connection revoked when GitHub says the installation is gone", async () => {
    const { service, api, store, outcomes } = await setup();
    api.revokedInstallations.add(42);
    await expect(service.mint("t1", "c1", "widgets")).rejects.toBeInstanceOf(InstallationRevokedError);
    expect((await store.get("t1", "c1"))!.status).toBe("revoked");
    expect(outcomes).toEqual(["revoked"]);
    await expect(service.mint("t1", "c1", "widgets")).rejects.toBeInstanceOf(InstallationRevokedError);
  });

  it("refuses a connection that was never installed, or another tenant's", async () => {
    const pending = await setup("pending");
    await expect(pending.service.mint("t1", "c1")).rejects.toBeInstanceOf(InstallationRevokedError);
    const other = await setup();
    await expect(other.service.mint("t2", "c1")).rejects.toBeInstanceOf(InstallationRevokedError);
  });

  it("counts an unexpected failure as an error and does not revoke", async () => {
    const { service, api, store, outcomes } = await setup();
    api.createInstallationToken = async () => {
      throw new Error("boom");
    };
    await expect(service.mint("t1", "c1")).rejects.toThrow("boom");
    expect(outcomes).toEqual(["error"]);
    expect((await store.get("t1", "c1"))!.status).toBe("connected");
  });
});
