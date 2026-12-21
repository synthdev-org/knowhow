import { describe, expect, it } from "vitest";

import type { SourceCredentialOpener } from "@knowhow/projects";

import { CompositeConfluenceInstanceResolver, ProjectConfluenceResolver } from "./project-confluence-resolver.js";
import { projectSource, T1, T2 } from "./test-support.js";

const conf = (over: Parameters<typeof projectSource>[0] & { config?: Record<string, unknown> }) =>
  projectSource({ source: "confluence", config: { baseUrl: "https://acme.atlassian.net/wiki", mode: "space", spaceKey: over.containerKey, email: "a@b.co" }, ...over });
const opener = (tokens: Record<string, string>): SourceCredentialOpener => ({
  open: async (s) => {
    const t = tokens[`${s.tenantId}/${s.id}`];
    if (t === undefined) throw new Error("SecretOpenError with atl-detail");
    return t;
  },
});
const make = (sources = [conf({ containerKey: "ENG" })]) => new ProjectConfluenceResolver({ activeSources: async () => sources, opener: opener({ [`${T1}/s-ENG`]: "atl-mine", [`${T1}/s-123`]: "atl-page" }) });

describe("ProjectConfluenceResolver", () => {
  it("resolves an active space source to a restricted instance with its opened token and email", async () => {
    expect(await make().resolve(T1, "ENG")).toEqual({
      baseUrl: "https://acme.atlassian.net/wiki",
      apiToken: "atl-mine",
      email: "a@b.co",
      container: { containerKey: "ENG", mode: "space" },
      restricted: true,
    });
  });

  it("resolves a page subtree with its root page id and no email for Data Center", async () => {
    const source = projectSource({ source: "confluence", containerKey: "123", config: { baseUrl: "https://wiki.corp", mode: "page_subtree", rootPageId: "123" } });
    expect(await make([source]).resolve(T1, "123")).toMatchObject({ container: { containerKey: "123", mode: "page_subtree", rootPageId: "123" }, restricted: true });
    expect(await make([source]).resolve(T1, "123")).not.toHaveProperty("email");
  });

  it("matches a space key in any case (Confluence keys are case-insensitive)", async () => {
    expect(await make().resolve(T1, "eng")).toMatchObject({ apiToken: "atl-mine" });
  });

  it("never matches another tenant's source with the same key, a non-confluence source, or an unknown key", async () => {
    expect(await make().resolve(T2, "ENG")).toBeUndefined();
    expect(await make([projectSource({ containerKey: "ENG", source: "slack" })]).resolve(T1, "ENG")).toBeUndefined();
    expect(await make().resolve(T1, "OPS")).toBeUndefined();
  });

  it("treats a stored row that is not shaped as the descriptor writes it as unconfigured, without opening its secret", async () => {
    const opened: string[] = [];
    const r = new ProjectConfluenceResolver({ activeSources: async () => [conf({ containerKey: "ENG", config: { mode: "space" } })], opener: { open: async (s) => (opened.push(s.id), "x") } });
    expect(await r.resolve(T1, "ENG")).toBeUndefined();
    expect(opened).toEqual([]);
  });

  it("an unreadable secret rejects with a fixed message that carries none of the opener's text", async () => {
    const r = new ProjectConfluenceResolver({ activeSources: async () => [conf({ containerKey: "ENG" })], opener: opener({}) });
    const error = await r.resolve(T1, "ENG").catch((e: Error) => e);
    expect((error as Error).message).not.toContain("atl-detail");
    expect((error as Error).message).toMatch(/could not be opened/);
  });
});

describe("CompositeConfluenceInstanceResolver", () => {
  it("env wins on a collision, projects answer the rest", async () => {
    const container = { containerKey: "X", mode: "space" as const };
    const env = { resolve: async (_t: string, k: string) => (k === "A" ? { baseUrl: "env", apiToken: "env", container } : undefined) };
    const projects = { resolve: async () => ({ baseUrl: "p", apiToken: "proj", container }) };
    const c = new CompositeConfluenceInstanceResolver(env, projects);
    expect((await c.resolve(T1, "A"))?.apiToken).toBe("env");
    expect((await c.resolve(T1, "B"))?.apiToken).toBe("proj");
  });
});
