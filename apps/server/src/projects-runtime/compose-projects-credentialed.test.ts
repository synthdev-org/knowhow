// Inertness law of Phase 8 (R9) at the composition level: flag off builds nothing and reads no key; flag on wires one
// protector shared with the GitHub feature, an opener that opens under the right kind, and no visible type until 8B-8D.
import { describe, expect, it } from "vitest";

import type { ProjectStore, SourceTypeDescriptor } from "@knowhow/projects";

import { loadProjectsCredentialedConfig } from "../config/projects-credentialed.config.js";
import { loadProjectsGithubConfig } from "../config/projects-github.config.js";
import { composeProjectsCredentialed, composeProjectsProtector } from "./compose-projects-credentialed.js";

const KEY = Buffer.alloc(32, 6).toString("base64");
const off = { enabled: false };
const credentialedOn = loadProjectsCredentialedConfig({ enabled: true }, { PROJECTS_CREDENTIALED_SOURCES_ENABLED: "true", PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY });
const githubOff = loadProjectsGithubConfig(off, {});
const credentialedOff = loadProjectsCredentialedConfig(off, {});
const store = (sealed?: unknown) => ({ getSourceSecret: async () => sealed }) as unknown as Pick<ProjectStore, "getSourceSecret">;

describe("composeProjectsProtector", () => {
  it("builds nothing when no key feature is on", () => {
    expect(composeProjectsProtector({ github: githubOff, credentialed: credentialedOff })).toBeUndefined();
  });

  it("serves either feature, and one instance serves both when both are on", async () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn })!;
    const sealed = await protector.seal("v", { tenantId: "t", recordId: "r", kind: "slack_bot_token" });
    expect(await protector.open(sealed, { tenantId: "t", recordId: "r", kind: "slack_bot_token" })).toBe("v");
    const both = composeProjectsProtector({ github: loadProjectsGithubConfig({ enabled: true }, { PROJECTS_GITHUB_PAT_ENABLED: "true", PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY, PROJECTS_MIRROR_ROOT: "/m" }), credentialed: credentialedOn })!;
    expect(await both.open(sealed, { tenantId: "t", recordId: "r", kind: "slack_bot_token" })).toBe("v");
  });
});

describe("composeProjectsCredentialed", () => {
  it("flag off: undefined, even with a protector present (nothing is wired, no descriptor registered)", () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn });
    expect(composeProjectsCredentialed({ config: credentialedOff, protector, projectStore: store() })).toBeUndefined();
  });

  it("flag on but no protector is a wiring bug, refused loudly", () => {
    expect(() => composeProjectsCredentialed({ config: credentialedOn, protector: undefined, projectStore: store() })).toThrow(/credential key is required/);
  });

  it("flag on: no source type is visible until a descriptor is registered", () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn });
    const w = composeProjectsCredentialed({ config: credentialedOn, protector, projectStore: store() })!;
    expect(w.capabilities).toEqual({ confluence: false, slack: false, github: false });
    expect(w.descriptors.size).toBe(0);
  });

  it("capabilities follow the registered descriptors, and the opener opens under the source type's kind", async () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn })!;
    const sealed = await protector.seal("xoxb-tok", { tenantId: "t", recordId: "s1", kind: "slack_bot_token" });
    const slack = { source: "slack", validate: async () => ({ containerKey: "C", config: {} }) } satisfies SourceTypeDescriptor;
    const w = composeProjectsCredentialed({ config: credentialedOn, protector, projectStore: store(sealed), descriptors: new Map([["slack", slack]]) })!;
    expect(w.capabilities).toEqual({ confluence: false, slack: true, github: false });
    expect(await w.credentialOpener.open({ tenantId: "t", id: "s1", source: "slack" })).toBe("xoxb-tok");
    await expect(w.credentialOpener.open({ tenantId: "t", id: "s1", source: "confluence" })).rejects.toThrow();
  });

  it("a slack probe registers the slack descriptor, whose token check goes through one per-tenant limiter", async () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn });
    let calls = 0;
    const w = composeProjectsCredentialed({
      config: credentialedOn, protector, projectStore: store(), now: () => 0,
      probes: { slack: async () => (calls++, "ok" as const) },
    })!;
    expect(w.capabilities.slack).toBe(true);
    const slack = w.descriptors.get("slack")!;
    const attempt = () => slack.validate({ channelId: "C0123456789", token: "xoxb-1234567890-abcdef" }, { tenantId: "t", takenKeys: new Set() });
    for (let i = 0; i < 20; i++) await attempt();
    await expect(attempt()).rejects.toMatchObject({ reason: "target_unreachable" });
    expect(calls).toBe(20);
  });

  it("a confluence probe registers the confluence descriptor, which shares the per-tenant limiter with slack and checks the host first", async () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn });
    const seen: string[] = [];
    const w = composeProjectsCredentialed({
      config: credentialedOn, protector, projectStore: store(), now: () => 0,
      probes: {
        slack: async () => "ok" as const,
        confluence: { isAllowedHost: async (url) => url.hostname === "wiki.example.test", probe: async (t) => (seen.push(t.containerKey), "ok" as const) },
      },
    })!;
    expect(w.capabilities).toEqual({ confluence: true, slack: true, github: false });
    const conf = w.descriptors.get("confluence")!;
    const input = (baseUrl: string) => ({ baseUrl, spaceKey: "eng", token: "atl-token-1234567890" });
    const ctx = { tenantId: "t", takenKeys: new Set<string>() };
    await expect(conf.validate(input("https://127.0.0.1"), ctx)).rejects.toMatchObject({ field: "token", reason: "target_unreachable" }); // same outcome as a down host: no oracle
    expect(seen).toEqual([]);
    expect((await conf.validate(input("https://wiki.example.test"), ctx)).containerKey).toBe("ENG");
    expect(seen).toEqual(["ENG"]);
  });

  it("without a confluence probe no confluence type is visible", () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn });
    const w = composeProjectsCredentialed({ config: credentialedOn, protector, projectStore: store(), probes: { slack: async () => "ok" as const } })!;
    expect(w.capabilities.confluence).toBe(false);
  });

  it("a github probe registers the github descriptor and receives the lower-cased repository and the token", async () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn });
    const seen: string[] = [];
    const w = composeProjectsCredentialed({
      config: credentialedOn, protector, projectStore: store(), now: () => 0,
      probes: { github: async (repo, token) => (seen.push(`${repo}|${token.length}`), "ok" as const) },
    })!;
    expect(w.capabilities).toEqual({ confluence: false, slack: false, github: true });
    const out = await w.descriptors.get("github")!.validate({ repo: "Acme/Widgets", token: `github_pat_${"A".repeat(30)}` }, { tenantId: "t", takenKeys: new Set() });
    expect(out.containerKey).toBe("acme/widgets");
    expect(seen).toEqual([`acme/widgets|${"github_pat_".length + 30}`]);
  });

  it("without a github probe no github type is visible", () => {
    const protector = composeProjectsProtector({ github: githubOff, credentialed: credentialedOn });
    const w = composeProjectsCredentialed({ config: credentialedOn, protector, projectStore: store(), probes: { slack: async () => "ok" as const } })!;
    expect(w.capabilities.github).toBe(false);
  });
});
