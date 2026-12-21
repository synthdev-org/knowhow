import { describe, expect, it } from "vitest";

import type { SourceCredentialOpener } from "@knowhow/projects";

import { CompositeSlackInstanceResolver, ProjectSlackResolver } from "./project-slack-resolver.js";
import { projectSource, T1, T2 } from "./test-support.js";

const slack = (over: Parameters<typeof projectSource>[0]) => projectSource({ source: "slack", config: { channelId: over.containerKey }, ...over });
const opener = (tokens: Record<string, string>): SourceCredentialOpener => ({
  open: async (s) => {
    const t = tokens[`${s.tenantId}/${s.id}`];
    if (t === undefined) throw new Error("SecretOpenError with xoxb-detail");
    return t;
  },
});

describe("ProjectSlackResolver", () => {
  const make = (sources = [slack({ containerKey: "C0123456789", config: { channelId: "C0123456789", digestGranularity: "week" } })]) =>
    new ProjectSlackResolver({ activeSources: async () => sources, opener: opener({ [`${T1}/s-C0123456789`]: "xoxb-mine" }) });

  it("resolves an active slack source to its opened token and digest granularity", async () => {
    expect(await make().resolve(T1, "C0123456789")).toEqual({ botToken: "xoxb-mine", digestGranularity: "week" });
  });

  it("never matches another tenant's source with the same channel id, a non-slack source, or an unknown channel", async () => {
    expect(await make().resolve(T2, "C0123456789")).toBeUndefined();
    expect(await make([projectSource({ containerKey: "C0123456789", source: "confluence" })]).resolve(T1, "C0123456789")).toBeUndefined();
    expect(await make().resolve(T1, "C9999999999")).toBeUndefined();
  });

  it("an unreadable secret rejects with a fixed message that carries none of the opener's text", async () => {
    const r = new ProjectSlackResolver({ activeSources: async () => [slack({ containerKey: "C0123456789" })], opener: opener({}) });
    const error = await r.resolve(T1, "C0123456789").catch((e: Error) => e);
    expect((error as Error).message).not.toContain("xoxb");
    expect((error as Error).message).toMatch(/could not be opened/);
  });

  it("ignores a stored granularity that is not one of the three", async () => {
    const out = await make([slack({ containerKey: "C0123456789", config: { channelId: "C0123456789", digestGranularity: "year" } })]).resolve(T1, "C0123456789");
    expect(out).toEqual({ botToken: "xoxb-mine" });
  });
});

describe("CompositeSlackInstanceResolver", () => {
  it("env wins on a collision, projects answer the rest", async () => {
    const env = { resolve: async (_t: string, k: string) => (k === "C1" ? { botToken: "env" } : undefined) };
    const projects = { resolve: async () => ({ botToken: "proj" }) };
    const c = new CompositeSlackInstanceResolver(env, projects);
    expect(await c.resolve(T1, "C1")).toEqual({ botToken: "env" });
    expect(await c.resolve(T1, "C2")).toEqual({ botToken: "proj" });
  });
});
