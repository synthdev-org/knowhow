// The GitHub flavour of the `code` source type (Phases 7B and 7D): a repo `owner/name` that knowhow mirrors locally, reached
// through a GitHub App connection (`auth: "app"`) or a pasted fine-grained token (`auth: "pat"`). Everything about github.com
// stays behind `GithubApi`; this class holds only the rules. The pasted token is returned as `secret` for the use case to seal
// and is never part of the stored config. Error text never echoes a token.

import { branchNameProblem } from "../domain/branch-name.js";
import { deriveContainerKey } from "../domain/container-key.js";
import { ValidationError } from "../domain/errors.js";
import type { GithubApi, GithubConnectionStore } from "../domain/github.js";
import type { SourceTypeDescriptor, SourceValidationContext, ValidatedSourceConfig } from "../domain/ports.js";
import { globList } from "./code-source-descriptor.js";
import { isGithubLogin } from "./github-manifest.js";
import type { GithubTokenService } from "./github-token-service.js";

export interface GithubRepoSourceDescriptorDeps {
  readonly connections: Pick<GithubConnectionStore, "get">;
  readonly tokens: Pick<GithubTokenService, "mint">;
  readonly api: Pick<GithubApi, "listInstallationRepos" | "inspectPat">;
  readonly isValidGlob: (pattern: string) => boolean;
  /** PROJECTS_GITHUB_PAT_ENABLED. Off = a pasted token is rejected. */
  readonly patEnabled: boolean;
  /** PROJECTS_GITHUB_ENABLED. Off = a GitHub App connection is not accepted (a deployment with only the token path). */
  readonly appEnabled?: boolean;
  readonly now?: () => Date;
}

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** Fine-grained personal access tokens only. Classic tokens (`ghp_…`) grant far more than one repo's contents. */
const FINE_GRAINED_PAT = /^github_pat_[A-Za-z0-9_]{20,255}$/;

export const isGithubRepoName = (value: unknown): value is string => typeof value === "string" && REPO_NAME.test(value) && value !== "." && value !== ".." && !value.endsWith(".git");

export class GithubRepoSourceDescriptor implements SourceTypeDescriptor {
  readonly source = "code";

  constructor(private readonly deps: GithubRepoSourceDescriptorDeps) {}

  async validate(config: Readonly<Record<string, unknown>>, context: SourceValidationContext): Promise<ValidatedSourceConfig> {
    const { owner, repo } = config;
    if (!isGithubLogin(owner)) throw new ValidationError("owner", "is not a valid GitHub account name");
    if (!isGithubRepoName(repo)) throw new ValidationError("repo", "is not a valid repository name");
    const auth = config.auth ?? "app";
    if (auth !== "app" && auth !== "pat") throw new ValidationError("auth", "must be app or pat");

    const include = globList(config.include, "include", this.deps.isValidGlob);
    const exclude = globList(config.exclude, "exclude", this.deps.isValidGlob);
    if (config.defaultExcludes !== undefined && typeof config.defaultExcludes !== "boolean") throw new ValidationError("defaultExcludes", "must be a boolean");

    const access = auth === "app" ? await this.checkApp(config, context, owner, repo) : await this.checkPat(config, context, owner, repo);
    const branch = config.branch ?? access.defaultBranch;
    const problem = branchNameProblem(branch);
    if (problem) throw new ValidationError("branch", problem);

    return {
      containerKey: context.currentKey ?? deriveContainerKey(`${owner}-${repo}`, context.takenKeys),
      config: {
        origin: "github",
        auth,
        owner,
        repo: `${owner}/${repo}`,
        name: repo,
        branch: branch as string,
        ...access.extra,
        ...(include ? { include } : {}),
        ...(exclude ? { exclude } : {}),
        ...(config.defaultExcludes !== undefined ? { defaultExcludes: config.defaultExcludes } : {}),
      },
      ...(access.secret ? { secret: access.secret } : {}),
    };
  }

  private async checkApp(config: Readonly<Record<string, unknown>>, context: SourceValidationContext, owner: string, repo: string) {
    if (this.deps.appEnabled === false) throw new ValidationError("auth", "GitHub App connections are not enabled");
    const { connectionId } = config;
    if (typeof connectionId !== "string") throw new ValidationError("connectionId", "is required");
    const connection = await this.deps.connections.get(context.tenantId, connectionId);
    if (!connection || connection.status !== "connected") throw new ValidationError("connectionId", "is not a connected GitHub account of this tenant");
    // The installation decides what is reachable: the repo must be one it lists (the token is narrowed to it again on every fetch).
    const repos = await this.deps.api.listInstallationRepos(await this.deps.tokens.mint(context.tenantId, connectionId));
    const found = repos.find((r) => r.owner.toLowerCase() === owner.toLowerCase() && r.name.toLowerCase() === repo.toLowerCase());
    if (!found) throw new ValidationError("repo", "is not available to this GitHub connection");
    return { defaultBranch: found.defaultBranch, extra: { connectionId }, secret: undefined };
  }

  private async checkPat(config: Readonly<Record<string, unknown>>, context: SourceValidationContext, owner: string, repo: string) {
    if (!this.deps.patEnabled) throw new ValidationError("auth", "pasted tokens are not enabled");
    const previous = context.currentConfig;
    const token = config.token;
    if (token === undefined || token === "") {
      // Update without a new token: keep the sealed one, but only for the same repo (a token is tied to what it was checked against).
      if (previous?.auth === "pat" && previous.owner === owner && previous.name === repo) {
        return { defaultBranch: String(previous.branch), extra: previous.patExpiresAt ? { patExpiresAt: previous.patExpiresAt } : {}, secret: undefined };
      }
      throw new ValidationError("token", "is required");
    }
    if (typeof token !== "string" || token.length > 300) throw new ValidationError("token", "is not a fine-grained token");
    if (token.startsWith("ghp_") || token.startsWith("gho_") || token.startsWith("ghu_") || token.startsWith("ghs_")) {
      throw new ValidationError("token", "classic tokens are not accepted: create a fine-grained token limited to this repository");
    }
    if (!FINE_GRAINED_PAT.test(token)) throw new ValidationError("token", "is not a fine-grained token");

    const seen = await this.deps.api.inspectPat(token, owner, repo).catch(() => {
      throw new ValidationError("token", "cannot read this repository");
    });
    if (seen.expiresAt !== undefined && Date.parse(seen.expiresAt) <= (this.deps.now?.() ?? new Date()).getTime()) throw new ValidationError("token", "has expired");
    return {
      defaultBranch: seen.defaultBranch,
      extra: seen.expiresAt ? { patExpiresAt: seen.expiresAt } : {},
      secret: { kind: "github_pat" as const, value: token },
    };
  }
}
