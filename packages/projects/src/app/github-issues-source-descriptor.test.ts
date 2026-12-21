import { describe, expect, it } from "vitest";

import type { ProbeOutcome, SourceProbe } from "../domain/ports.js";
import { GithubIssuesSourceDescriptor } from "./github-issues-source-descriptor.js";

const TOKEN = "github_pat_11ABCDEFG0abcdefghijklmnop_qrstuvwxyz0123456789";
const REPO = "acme/widgets";

function setup(outcome: ProbeOutcome = "ok") {
  const calls: Array<Parameters<SourceProbe["probe"]>[0]> = [];
  const descriptor = new GithubIssuesSourceDescriptor({ probe: { probe: async (r) => (calls.push(r), outcome) } });
  return { descriptor, calls };
}
const ctx = { tenantId: "t1", takenKeys: new Set<string>() };

describe("GithubIssuesSourceDescriptor", () => {
  it("accepts a repo and token, keeps the token out of the config and returns it as a github_issues_token secret", async () => {
    const { descriptor, calls } = setup();
    const out = await descriptor.validate({ repo: REPO, token: TOKEN }, ctx);
    expect(out).toEqual({ containerKey: REPO, config: { repo: REPO }, secret: { kind: "github_issues_token", value: TOKEN } });
    expect(JSON.stringify(out.config)).not.toContain(TOKEN);
    expect(calls).toEqual([{ tenantId: "t1", source: "github", target: { repo: REPO }, token: TOKEN }]);
  });

  it("lower-cases the container key", async () => {
    expect((await setup().descriptor.validate({ repo: "Acme/Widgets", token: TOKEN }, ctx)).containerKey).toBe(REPO);
  });

  it.each(["acme", "acme/widgets/extra", "/widgets", "acme/", "acme/..", "acme/w.git", "ac me/w", "-acme/w", "acme/w?x=1", "", 5, undefined])("rejects repo %j", async (repo) => {
    await expect(setup().descriptor.validate({ repo, token: TOKEN }, ctx)).rejects.toMatchObject({ field: "repo" });
  });

  it("requires a token on create", async () => {
    await expect(setup().descriptor.validate({ repo: REPO }, ctx)).rejects.toMatchObject({ field: "token", reason: "credential_required" });
  });

  it.each(["ghp_" + "a".repeat(36), "gho_" + "a".repeat(36), "ghs_" + "a".repeat(36), "github_pat_short", "x".repeat(301), 42])("rejects a token that is not fine-grained (%j) without echoing it and without probing", async (token) => {
    const { descriptor, calls } = setup();
    const error = await descriptor.validate({ repo: REPO, token }, ctx).catch((e: Error) => e);
    expect(error).toMatchObject({ field: "token", reason: "invalid_credential" });
    if (typeof token === "string") expect((error as Error).message).not.toContain(token.slice(4));
    expect(calls).toEqual([]);
  });

  it("maps a refused or unreachable probe to generic errors and stores nothing", async () => {
    await expect(setup("refused").descriptor.validate({ repo: REPO, token: TOKEN }, ctx)).rejects.toMatchObject({ field: "token", reason: "credential_refused" });
    await expect(setup("unreachable").descriptor.validate({ repo: REPO, token: TOKEN }, ctx)).rejects.toMatchObject({ field: "token", reason: "target_unreachable" });
  });

  it("rejects a repo another source of the tenant already uses, whatever its case", async () => {
    await expect(setup().descriptor.validate({ repo: REPO, token: TOKEN }, { ...ctx, takenKeys: new Set(["Acme/Widgets"]) })).rejects.toMatchObject({ field: "repo", reason: "duplicate" });
  });

  it("rejects unknown keys (strict)", async () => {
    await expect(setup().descriptor.validate({ repo: REPO, token: TOKEN, baseUrl: "https://evil" }, ctx)).rejects.toMatchObject({ field: "baseUrl" });
  });

  describe("update", () => {
    const upd = { ...ctx, currentKey: REPO, currentConfig: { repo: REPO } };
    it("a blank token keeps the stored one without probing", async () => {
      const { descriptor, calls } = setup();
      for (const blank of [{}, { token: "" }, { repo: "ACME/widgets" }]) {
        const out = await descriptor.validate(blank, upd);
        expect(out.secret).toBeUndefined();
        expect(out.containerKey).toBe(REPO);
      }
      expect(calls).toEqual([]);
    });

    it("a new token is probed against the existing repo and replaces the secret", async () => {
      const { descriptor, calls } = setup();
      const out = await descriptor.validate({ token: TOKEN }, upd);
      expect(out.secret?.value).toBe(TOKEN);
      expect(calls[0]?.target).toEqual({ repo: REPO });
    });

    it("the repo cannot change, with or without a new token", async () => {
      await expect(setup().descriptor.validate({ repo: "acme/other" }, upd)).rejects.toMatchObject({ field: "repo" });
      await expect(setup().descriptor.validate({ repo: "acme/other", token: TOKEN }, upd)).rejects.toMatchObject({ field: "repo" });
    });
  });
});
