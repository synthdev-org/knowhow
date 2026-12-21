// GitHub issues/PRs credential resolution for DB-created sources (Phase 8D); same contract as `ProjectSlackResolver`: only an
// ACTIVE `github` source of the request's tenant whose key matches (GitHub names are case-insensitive, so the canonical
// form) resolves (R15); the token is opened per call (D9); an unreadable secret rejects with a fixed message. The host is
// fixed to github.com in v1 (a stored row cannot name another), so no SSRF guard is needed. The kind of the sealed secret is
// `github_issues_token`, which the `code` source's pasted token (`github_pat`) can never open (AAD).

import type { GitHubInstanceResolver, ResolvedGitHubRepository } from "@knowhow/connectors-github";
import type { ProjectSource, SourceCredentialOpener } from "@knowhow/projects";

import { canonicalContainerKey } from "./composite-instance-source.js";

export const GITHUB_API_BASE_URL = "https://api.github.com";

export interface ProjectGitHubIssuesResolverDeps {
  readonly activeSources: () => Promise<readonly ProjectSource[]>;
  readonly opener: SourceCredentialOpener;
}

export class ProjectGitHubIssuesResolver implements GitHubInstanceResolver {
  constructor(private readonly deps: ProjectGitHubIssuesResolverDeps) {}

  async resolve(tenantId: string, repoFullName: string): Promise<ResolvedGitHubRepository | undefined> {
    const wanted = canonicalContainerKey("github", repoFullName);
    const source = (await this.deps.activeSources()).find((s) => s.source === "github" && s.tenantId === tenantId && canonicalContainerKey("github", s.containerKey) === wanted);
    if (!source) return undefined;
    try {
      return { baseUrl: GITHUB_API_BASE_URL, apiToken: await this.deps.opener.open(source) };
    } catch {
      throw new Error("the GitHub credential of this source could not be opened");
    }
  }
}

/** Env first (it wins on a collision, D8), then the project sources. */
export class CompositeGitHubInstanceResolver implements GitHubInstanceResolver {
  constructor(
    private readonly env: GitHubInstanceResolver,
    private readonly projects: GitHubInstanceResolver,
  ) {}

  async resolve(tenantId: string, repoFullName: string): Promise<ResolvedGitHubRepository | undefined> {
    return (await this.env.resolve(tenantId, repoFullName)) ?? this.projects.resolve(tenantId, repoFullName);
  }
}
