// The `code` source type (D3/D4): a git repo under one of the tenant's operator-configured allowed roots. Everything
// environment-specific is injected (roots, realpath, git inspection, glob validation), so this stays pure app logic and
// projects/ never imports connectors/code. The stored path is the canonical one; the runtime revalidates it at sync time
// with `validateRepoPath` (roots may change, and a path can be swapped for a symlink after this check: TOCTOU).

import { branchNameProblem } from "../domain/branch-name.js";
import { deriveContainerKey } from "../domain/container-key.js";
import { ValidationError } from "../domain/errors.js";
import type { GitRepoDiscovery, SourceTypeDescriptor, SourceValidationContext, ValidatedSourceConfig } from "../domain/ports.js";
import { validateRepoPath, type RealPath } from "../domain/validate-repo-path.js";

export interface CodeSourceDescriptorDeps {
  /** The tenant's allowed roots (`CONNECTORS_CODE_ROOTS`); empty = this tenant cannot add code sources (S3). */
  readonly allowedRoots: (tenantId: string) => readonly string[];
  readonly realpath: RealPath;
  readonly discovery: Pick<GitRepoDiscovery, "inspect">;
  /** connectors/code's `isValidGlobPattern`, injected so projects/ has no connector dependency. */
  readonly isValidGlob: (pattern: string) => boolean;
  /** Phase 7B/7D: handles `config.origin === "github"`. Absent = GitHub sources are off (PROJECTS_GITHUB_ENABLED). */
  readonly github?: SourceTypeDescriptor;
}

const MAX_GLOBS = 50;
const MAX_GLOB_LENGTH = 200;
const MAX_LABEL_LENGTH = 100;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function globList(value: unknown, field: string, isValid: (p: string) => boolean): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > MAX_GLOBS ||
    !value.every((g) => typeof g === "string" && g.length > 0 && g.length <= MAX_GLOB_LENGTH && isValid(g))
  ) {
    throw new ValidationError(field, `must be at most ${MAX_GLOBS} valid glob patterns`);
  }
  return value as readonly string[];
}

/** The branch is chosen from the repo's own branches, defaulting to the current HEAD branch. */
function validateBranch(branch: unknown, branches: readonly string[]): string {
  const problem = branchNameProblem(branch);
  if (problem) throw new ValidationError("branch", problem);
  if (!branches.includes(branch as string)) throw new ValidationError("branch", "is not a branch of this repository");
  return branch as string;
}

function validateLabel(label: unknown): string {
  if (typeof label !== "string" || label.trim().length === 0 || label.length > MAX_LABEL_LENGTH || CONTROL_CHARS.test(label)) {
    throw new ValidationError("repo", "must be a short label without control characters");
  }
  return label.trim();
}

export class CodeSourceDescriptor implements SourceTypeDescriptor {
  readonly source = "code";

  constructor(private readonly deps: CodeSourceDescriptorDeps) {}

  async validate(config: Readonly<Record<string, unknown>>, context: SourceValidationContext): Promise<ValidatedSourceConfig> {
    if (config.origin === "github") {
      if (!this.deps.github) throw new ValidationError("origin", "GitHub sources are not enabled");
      return this.deps.github.validate(config, context);
    }
    const { path, name, inspection } = await this.inspectRepo(config.path, context.tenantId);
    const branch = validateBranch(config.branch ?? inspection.currentBranch, inspection.branches);
    const label = validateLabel(config.repo ?? name);

    const containerKey = context.currentKey ?? deriveContainerKey(name, context.takenKeys);
    return { containerKey, config: this.buildConfig(config, { path, label, branch }) };
  }

  private buildConfig(config: Readonly<Record<string, unknown>>, base: { path: string; label: string; branch: string }) {
    if (config.defaultExcludes !== undefined && typeof config.defaultExcludes !== "boolean") {
      throw new ValidationError("defaultExcludes", "must be a boolean");
    }
    const include = globList(config.include, "include", this.deps.isValidGlob);
    const exclude = globList(config.exclude, "exclude", this.deps.isValidGlob);
    return {
      path: base.path,
      repo: base.label,
      branch: base.branch,
      ...(include ? { include } : {}),
      ...(exclude ? { exclude } : {}),
      ...(config.defaultExcludes !== undefined ? { defaultExcludes: config.defaultExcludes } : {}),
    };
  }

  private async inspectRepo(rawPath: unknown, tenantId: string) {
    const roots = this.deps.allowedRoots(tenantId);
    if (roots.length === 0) {
      throw new ValidationError("path", "local folders are not enabled for this tenant", "outside_roots");
    }
    const checked = await validateRepoPath(rawPath, roots, this.deps.realpath);
    if (!checked.ok) {
      throw new ValidationError("path", checked.reason === "outside_roots" ? "is not inside an allowed folder" : "is not a usable path", checked.reason);
    }
    const inspection = await this.deps.discovery.inspect(checked.path);
    if (!inspection.isGitRepo) throw new ValidationError("path", "is not a git repository", "not_git");
    return { path: checked.path, name: checked.path.split("/").filter(Boolean).pop() ?? "repo", inspection };
  }
}
