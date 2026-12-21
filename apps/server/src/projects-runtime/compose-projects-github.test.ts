import { describe, expect, it } from "vitest";

import type { TenantPoolMap } from "@knowhow/projects";

import { loadProjectsGithubConfig } from "../config/projects-github.config.js";
import { composeProjectsGithub } from "./compose-projects-github.js";

const KEY = Buffer.alloc(32, 4).toString("base64");
const base = { PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY, PROJECTS_MIRROR_ROOT: "/tmp/mirrors", PROJECTS_GITHUB_PUBLIC_BASE_URL: "https://knowhow.example.com" };
const deps = (env: Record<string, string>) => ({
  config: loadProjectsGithubConfig({ enabled: true }, env),
  pools: { default: { connect: async () => { throw new Error("no database in a unit test"); } } } as unknown as TenantPoolMap,
  tenantResolver: { resolve: async () => ({ ok: true as const, dbTarget: null }) },
  projectStore: { getSourceSecret: async () => undefined },
  isValidGlob: () => true,
});

describe("composeProjectsGithub", () => {
  it("builds nothing when both flags are off (no key is read, nothing can be wired to a route)", () => {
    expect(composeProjectsGithub(deps({}))).toBeUndefined();
  });

  it("builds the app path only when its flag is on", () => {
    const w = composeProjectsGithub(deps({ ...base, PROJECTS_GITHUB_ENABLED: "true" }))!;
    expect(w.flags).toEqual({ app: true, pat: false });
    expect(w.mirror).toBeDefined();
  });

  it("builds the pasted-token path alone, without an App public url", () => {
    const { PROJECTS_GITHUB_PUBLIC_BASE_URL: _unused, ...noUrl } = base;
    const w = composeProjectsGithub(deps({ ...noUrl, PROJECTS_GITHUB_PAT_ENABLED: "true" }))!;
    expect(w.flags).toEqual({ app: false, pat: true });
  });

  it("removes a GitHub source's mirror and forgets its status, and ignores local sources", async () => {
    const removed: string[] = [];
    const w = composeProjectsGithub(deps({ ...base, PROJECTS_GITHUB_ENABLED: "true" }))!;
    w.mirror.remove = async (_t, id) => void removed.push(id);
    w.board.ok("s1", "x");
    await w.mirrorRemover.remove("t", "s1", { origin: "github" });
    await w.mirrorRemover.remove("t", "s2", { path: "/srv/repos/a" });
    expect(removed).toEqual(["s1"]);
    expect(w.board.get("s1")).toBeUndefined();
  });
});
