import { describe, expect, it } from "vitest";

import type { SourceCredentialOpener } from "@knowhow/projects";

import { CompositeGitHubInstanceResolver, ProjectGitHubIssuesResolver } from "./project-github-issues-resolver.js";
import { projectSource, T1, T2 } from "./test-support.js";

const gh = (over: Parameters<typeof projectSource>[0]) => projectSource({ source: "github", config: { repo: over.containerKey }, ...over });
const opener = (tokens: Record<string, string>): SourceCredentialOpener => ({
  open: async (s) => {
    const t = tokens[`${s.tenantId}/${s.id}`];
    if (t === undefined) throw new Error("SecretOpenError with github_pat_detail");
    return t;
  },
});

describe("ProjectGitHubIssuesResolver", () => {
  const make = (sources = [gh({ containerKey: "acme/widgets" })]) =>
    new ProjectGitHubIssuesResolver({ activeSources: async () => sources, opener: opener({ [`${T1}/s-acme/widgets`]: "github_pat_mine" }) });

  it("resolves an active github source to github.com and its opened token", async () => {
    expect(await make().resolve(T1, "acme/widgets")).toEqual({ baseUrl: "https://api.github.com", apiToken: "github_pat_mine" });
  });

  it("matches the repository case-insensitively", async () => {
    expect((await make().resolve(T1, "ACME/Widgets"))?.apiToken).toBe("github_pat_mine");
  });

  it("never matches another tenant's source with the same repo, a non-github source, or an unknown repo", async () => {
    expect(await make().resolve(T2, "acme/widgets")).toBeUndefined();
    expect(await make([projectSource({ containerKey: "acme/widgets", source: "code" })]).resolve(T1, "acme/widgets")).toBeUndefined();
    expect(await make().resolve(T1, "acme/other")).toBeUndefined();
  });

  it("an unreadable secret rejects with a fixed message that carries none of the opener's text", async () => {
    const r = new ProjectGitHubIssuesResolver({ activeSources: async () => [gh({ containerKey: "acme/widgets" })], opener: opener({}) });
    const error = await r.resolve(T1, "acme/widgets").catch((e: Error) => e);
    expect((error as Error).message).not.toContain("github_pat");
    expect((error as Error).message).toMatch(/could not be opened/);
  });
});

describe("CompositeGitHubInstanceResolver", () => {
  it("env wins on a collision, projects answer the rest", async () => {
    const env = { resolve: async (_t: string, k: string) => (k === "a/b" ? { baseUrl: "e", apiToken: "env" } : undefined) };
    const projects = { resolve: async () => ({ baseUrl: "p", apiToken: "proj" }) };
    const c = new CompositeGitHubInstanceResolver(env, projects);
    expect(await c.resolve(T1, "a/b")).toEqual({ baseUrl: "e", apiToken: "env" });
    expect(await c.resolve(T1, "a/c")).toEqual({ baseUrl: "p", apiToken: "proj" });
  });
});
