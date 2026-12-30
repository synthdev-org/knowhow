// The `github` source type (Phase 8D): the issues and pull requests of one repository (the issues connector, NOT the Phase 7
// `code` source with `origin: "github"`), read with a pasted fine-grained token. The token goes to the fixed host github.com
// only, and the repository is the container key and cannot change, so a blank token on update always keeps the stored one
// (R3: there is no editable target to redirect it to). The key is the LOWER-CASE `owner/repo` (names are case-insensitive;
// `deriveContainerKey` would strip the slash, A5). Classic tokens are refused: they can read every repo the user can.
// Error text never echoes the token (R2).

import { ValidationError } from "../domain/errors.js";
import type { SourceProbe, SourceTypeDescriptor, SourceValidationContext, ValidatedSourceConfig } from "../domain/ports.js";
import { isGithubRepoName } from "./github-repo-source-descriptor.js";
import { isGithubLogin } from "./github-manifest.js";

export interface GithubIssuesSourceDescriptorDeps {
  readonly probe: SourceProbe;
}

const FINE_GRAINED_PAT = /^github_pat_[A-Za-z0-9_]{20,255}$/;
const KEYS: ReadonlySet<string> = new Set(["repo", "token"]);

/** `Owner/Repo` -> `owner/repo`, or undefined when it is not a GitHub repository name. */
export function normalizeGithubIssuesRepo(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const [owner, repo, ...rest] = value.split("/");
  if (rest.length > 0 || !isGithubLogin(owner) || !isGithubRepoName(repo)) return undefined;
  return `${owner}/${repo}`.toLowerCase();
}

export class GithubIssuesSourceDescriptor implements SourceTypeDescriptor {
  readonly source = "github";

  constructor(private readonly deps: GithubIssuesSourceDescriptorDeps) {}

  async validate(config: Readonly<Record<string, unknown>>, context: SourceValidationContext): Promise<ValidatedSourceConfig> {
    for (const key of Object.keys(config)) {
      if (!KEYS.has(key)) throw new ValidationError(key, "is not a supported setting");
    }
    const repo = resolveRepo(config, context);
    const out = { containerKey: repo, config: { repo } };
    const token = config.token;
    if (token === undefined || token === "") {
      if (context.currentKey === undefined) throw new ValidationError("token", "is required", "credential_required");
      return out;
    }
    assertFineGrainedToken(token);
    const outcome = await this.deps.probe.probe({ tenantId: context.tenantId, source: "github", target: { repo }, token });
    if (outcome === "refused") throw new ValidationError("token", "was refused, or cannot read the issues of this repository", "credential_refused");
    if (outcome === "unreachable") throw new ValidationError("token", "could not be checked right now: try again", "target_unreachable");
    return { ...out, secret: { kind: "github_issues_token", value: token } };
  }
}

function resolveRepo(config: Readonly<Record<string, unknown>>, context: SourceValidationContext): string {
  const repo = normalizeGithubIssuesRepo(config.repo ?? context.currentKey);
  if (repo === undefined) throw new ValidationError("repo", "must be a GitHub repository such as acme/widgets");
  if (context.currentKey !== undefined && repo !== context.currentKey) throw new ValidationError("repo", "cannot be changed: add a new source instead");
  if (context.currentKey === undefined && [...context.takenKeys].some((k) => k.toLowerCase() === repo)) {
    throw new ValidationError("repo", "is already used by another source", "duplicate");
  }
  return repo;
}

function assertFineGrainedToken(token: unknown): asserts token is string {
  if (typeof token !== "string" || token.length > 300) throw new ValidationError("token", "is not a fine-grained token", "invalid_credential");
  if (/^gh[pous]_/.test(token)) {
    throw new ValidationError("token", "classic tokens are not accepted: create a fine-grained token limited to this repository", "invalid_credential");
  }
  if (!FINE_GRAINED_PAT.test(token)) throw new ValidationError("token", "is not a fine-grained token", "invalid_credential");
}
