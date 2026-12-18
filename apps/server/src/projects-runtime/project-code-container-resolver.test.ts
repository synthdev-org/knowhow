import { describe, expect, it } from "vitest";
import { MirrorError, StaticCodeContainerResolver, type MirrorRequest, type MirrorResult, type RepoMirror } from "@knowhow/connectors-code";
import { InstallationRevokedError } from "@knowhow/projects";

import { CompositeCodeContainerResolver, ProjectCodeContainerResolver } from "./project-code-container-resolver.js";
import { MirrorStatusBoard } from "./mirror-status-board.js";
import { projectSource, T1, T2 } from "./test-support.js";

const known = new Set(["/srv/repos", "/srv/repos/a", "/srv/other", "/srv/other/b", "/srv/repos/b"]);
const realpath = async (p: string) => {
  if (!known.has(p)) throw new Error("ENOENT");
  return p;
};
const make = (sources = [projectSource({ containerKey: "a", config: { path: "/srv/repos/a", repo: "a", branch: "main", include: ["src/**"], defaultExcludes: false } })], roots: Record<string, string[]> = { [T1]: ["/srv/repos"] }) =>
  new ProjectCodeContainerResolver({ activeSources: async () => sources, allowedRoots: (t) => roots[t] ?? [], realpath });

describe("ProjectCodeContainerResolver", () => {
  it("resolves an active code source to a container config", async () => {
    expect(await make().resolve(T1, "a")).toEqual({ key: "a", repo: "a", repoPath: "/srv/repos/a", branch: "main", include: ["src/**"], defaultExcludes: false });
  });

  it("does not resolve another tenant's key, an unknown key, or a non-code source", async () => {
    const r = make([projectSource({ containerKey: "a", source: "github" })]);
    expect(await r.resolve(T1, "a")).toBeUndefined();
    expect(await make().resolve(T2, "a")).toBeUndefined();
    expect(await make().resolve(T1, "nope")).toBeUndefined();
  });

  it("revalidates the stored path against the tenant's CURRENT roots", async () => {
    expect(await make(undefined, { [T1]: ["/srv/other"] }).resolve(T1, "a")).toBeUndefined();
    expect(await make(undefined, {}).resolve(T1, "a")).toBeUndefined();
  });

  it("a path that stopped existing, or a malformed config, resolves to nothing", async () => {
    expect(await make([projectSource({ containerKey: "a", config: { path: "/srv/repos/gone", repo: "a", branch: "main" } })]).resolve(T1, "a")).toBeUndefined();
    expect(await make([projectSource({ containerKey: "a", config: { path: "/srv/repos/a" } })]).resolve(T1, "a")).toBeUndefined();
  });

  it("returns the canonical path, so a path swapped for a symlink out of the roots is not followed", async () => {
    const r = new ProjectCodeContainerResolver({
      activeSources: async () => [projectSource({ containerKey: "a", config: { path: "/srv/repos/a", repo: "a", branch: "main" } })],
      allowedRoots: () => ["/srv/repos"],
      realpath: async (p) => (p === "/srv/repos/a" ? "/etc" : p),
    });
    expect(await r.resolve(T1, "a")).toBeUndefined();
  });
});

describe("CompositeCodeContainerResolver", () => {
  const env = new StaticCodeContainerResolver([{ connectorInstance: "e", tenantId: T1, containers: [{ key: "a", repo: "env-repo", repoPath: "/env", branch: "main" }] }]);

  it("env wins, then the projects", async () => {
    const c = new CompositeCodeContainerResolver(env, make([projectSource({ containerKey: "a", config: { path: "/srv/repos/a", repo: "proj", branch: "main" } }), projectSource({ containerKey: "b", config: { path: "/srv/repos/b", repo: "b", branch: "main" } })]));
    expect((await c.resolve(T1, "a"))?.repo).toBe("env-repo");
    expect((await c.resolve(T1, "b"))?.repo).toBe("b");
    expect(await c.resolve(T1, "zzz")).toBeUndefined();
  });

  it("a failing project read rejects (the connector reports it as transient); env keys still resolve", async () => {
    const failing = { resolve: () => Promise.reject(new Error("db")) };
    const c = new CompositeCodeContainerResolver(env, failing);
    await expect(c.resolve(T1, "b")).rejects.toThrow("db");
    expect((await c.resolve(T1, "a"))?.repo).toBe("env-repo");
  });
});

describe("ProjectCodeContainerResolver: GitHub sources (Phase 7C)", () => {
  const ghSource = projectSource({
    id: "src-1",
    containerKey: "acme-widgets",
    config: { origin: "github", auth: "app", connectionId: "c1", owner: "acme", repo: "acme/widgets", name: "widgets", branch: "main", include: ["src/**"] },
  });
  const mirrorOf = (impl: (r: MirrorRequest) => Promise<MirrorResult>): RepoMirror & { requests: MirrorRequest[] } => {
    const requests: MirrorRequest[] = [];
    return { requests, ensureUpToDate: (r) => (requests.push(r), impl(r)), remove: async () => undefined };
  };
  const build = (mirror: RepoMirror | undefined, board = new MirrorStatusBoard()) =>
    ({ board, resolver: new ProjectCodeContainerResolver({ activeSources: async () => [ghSource], allowedRoots: () => [], realpath, github: mirror && { mirror, board } }) });

  it("fetches before the sync and resolves to the mirror's path, labelled owner/repo", async () => {
    const mirror = mirrorOf(async () => ({ path: "/mirrors/t/src-1.git", fetchedAt: "2026-01-01T00:00:00.000Z", stale: false }));
    const { resolver, board } = build(mirror);
    expect(await resolver.resolve(T1, "acme-widgets")).toEqual({ key: "acme-widgets", repo: "acme/widgets", repoPath: "/mirrors/t/src-1.git", branch: "main", include: ["src/**"] });
    expect(mirror.requests[0]).toEqual({ tenantId: T1, mirrorId: "src-1", owner: "acme", repo: "widgets", branch: "main", credentialRef: { auth: "app", connectionId: "c1", name: "widgets" } });
    expect(board.get("src-1")).toEqual({ fetchedAt: "2026-01-01T00:00:00.000Z", stale: false });
  });

  it("serves the last good copy when a fetch failed for a transient reason, and says how old it is", async () => {
    const { resolver, board } = build(mirrorOf(async () => ({ path: "/p", fetchedAt: "2026-01-01T00:00:00.000Z", stale: true, staleReason: "network" })));
    expect((await resolver.resolve(T1, "acme-widgets"))?.repoPath).toBe("/p");
    expect(board.get("src-1")).toEqual({ fetchedAt: "2026-01-01T00:00:00.000Z", stale: true, reason: "GitHub could not be reached" });
  });

  it("FAILS the source when access was refused, instead of serving old content as current; the copy is not deleted", async () => {
    const { resolver, board } = build(mirrorOf(async () => ({ path: "/p", fetchedAt: "2026-01-01T00:00:00.000Z", stale: true, staleReason: "auth" })));
    await expect(resolver.resolve(T1, "acme-widgets")).rejects.toThrow(/refused access/);
    expect(board.get("src-1")?.stale).toBe(true);
  });

  it("fails with a plain reason, never git output or a token, when there is no copy", async () => {
    const { resolver, board } = build(mirrorOf(async () => { throw new MirrorError("not_found"); }));
    const error = await resolver.resolve(T1, "acme-widgets").catch((e: Error) => e);
    expect(String(error)).toBe("Error: GitHub could not find the repository or branch");
    expect(board.get("src-1")).toMatchObject({ stale: true, reason: "GitHub could not find the repository or branch" });
  });

  it("a revoked installation or unreadable secret fails this one source with a plain reason", async () => {
    const { resolver } = build(mirrorOf(async () => { throw new InstallationRevokedError(); }));
    await expect(resolver.resolve(T1, "acme-widgets")).rejects.toThrow("the GitHub connection was removed or uninstalled");
  });

  it("resolves to nothing when the GitHub flags are off, and never touches the filesystem path check", async () => {
    expect(await build(undefined).resolver.resolve(T1, "acme-widgets")).toBeUndefined();
  });

  it("does not resolve another tenant's GitHub source", async () => {
    expect(await build(mirrorOf(async () => ({ path: "/p", fetchedAt: "x", stale: false }))).resolver.resolve(T2, "acme-widgets")).toBeUndefined();
  });
});
