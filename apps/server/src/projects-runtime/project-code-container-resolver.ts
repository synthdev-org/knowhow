// Code container resolution for DB-created sources (Phase 3): a repo added in the UI is fetchable on the next tick with
// no restart. The stored path is revalidated against the tenant's CURRENT roots on every resolve (S1: roots may have
// changed and a path can be swapped for a symlink after it was checked), so a stale or tampered row resolves to nothing.

import { MirrorError, type CodeContainerConfig, type CodeContainerResolver, type RepoMirror } from "@knowhow/connectors-code";
import { InstallationRevokedError, SecretOpenError, validateRepoPath, type ProjectSource, type RealPath } from "@knowhow/projects";

import { mirrorReasonText, type MirrorStatusBoard } from "./mirror-status-board.js";

export interface ProjectCodeContainerResolverDeps {
  readonly activeSources: () => Promise<readonly ProjectSource[]>;
  readonly allowedRoots: (tenantId: string) => readonly string[];
  readonly realpath: RealPath;
  /** Phase 7C: present only when PROJECTS_GITHUB_ENABLED or PROJECTS_GITHUB_PAT_ENABLED. Absent = GitHub sources resolve to nothing. */
  readonly github?: { readonly mirror: RepoMirror; readonly board: MirrorStatusBoard };
}

const strings = (v: unknown): readonly string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined);

export class ProjectCodeContainerResolver implements CodeContainerResolver {
  constructor(private readonly deps: ProjectCodeContainerResolverDeps) {}

  async resolve(tenantId: string, containerKey: string): Promise<CodeContainerConfig | undefined> {
    const source = (await this.deps.activeSources()).find((s) => s.source === "code" && s.tenantId === tenantId && s.containerKey === containerKey);
    if (!source) return undefined;
    const c = source.config;
    if (typeof c.repo !== "string" || typeof c.branch !== "string") return undefined;
    const repoPath = c.origin === "github" ? await this.mirrorPath(source) : await this.localPath(tenantId, c.path);
    if (repoPath === undefined) return undefined;
    const include = strings(c.include);
    const exclude = strings(c.exclude);
    return {
      key: source.containerKey,
      repo: c.repo,
      repoPath,
      branch: c.branch,
      ...(include ? { include } : {}),
      ...(exclude ? { exclude } : {}),
      ...(typeof c.defaultExcludes === "boolean" ? { defaultExcludes: c.defaultExcludes } : {}),
    };
  }

  private async localPath(tenantId: string, path: unknown): Promise<string | undefined> {
    const checked = await validateRepoPath(path, this.deps.allowedRoots(tenantId), this.deps.realpath);
    return checked.ok ? checked.path : undefined;
  }

  /**
   * Fetch before each sync. A failed fetch serves the last good copy (and the board says how old it is); with no copy it
   * rejects with a plain reason, which the connector reports as a transient failure of this one source.
   */
  private async mirrorPath(source: ProjectSource): Promise<string | undefined> {
    const github = this.deps.github;
    const c = source.config;
    if (!github || typeof c.owner !== "string" || typeof c.name !== "string" || typeof c.branch !== "string") return undefined;
    try {
      const result = await github.mirror.ensureUpToDate({
        tenantId: source.tenantId,
        mirrorId: source.id,
        owner: c.owner,
        repo: c.name,
        branch: c.branch,
        credentialRef: { auth: c.auth, connectionId: c.connectionId, name: c.name },
      });
      if (result.stale) {
        github.board.stale(source.id, result.fetchedAt, result.staleReason ?? "network");
        // Access was refused (revoked installation, expired or replaced token): the source FAILS with that reason rather than
        // quietly serving old content as if it were current. The copy stays on disk, so reconnecting resumes without a re-clone.
        if (result.staleReason === "auth") throw new Error(mirrorReasonText("auth"));
      } else {
        github.board.ok(source.id, result.fetchedAt);
      }
      return result.path;
    } catch (error) {
      if (error instanceof MirrorError) {
        github.board.failed(source.id, error.reason);
        throw new Error(mirrorReasonText(error.reason));
      }
      if (error instanceof InstallationRevokedError || error instanceof SecretOpenError) {
        github.board.failed(source.id, "revoked");
        throw new Error("the GitHub connection was removed or uninstalled");
      }
      throw error;
    }
  }
}

/** Env first (it wins on a collision, D8), then the project sources. A failing resolver rejects: the connector reports it as transient. */
export class CompositeCodeContainerResolver implements CodeContainerResolver {
  constructor(
    private readonly env: CodeContainerResolver,
    private readonly projects: CodeContainerResolver,
  ) {}

  async resolve(tenantId: string, containerKey: string): Promise<CodeContainerConfig | undefined> {
    return (await this.env.resolve(tenantId, containerKey)) ?? this.projects.resolve(tenantId, containerKey);
  }
}
