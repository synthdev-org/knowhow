// Argument parsing for tooling/conventions-run-cli.ts, kept apart so it is unit-testable (the CLI itself runs at import).
export const RUN_USAGE =
  "usage: conventions-run (--tenant <id>... | --all) [--repo <repo> --branch <branch>] [--exclude <regex>]... [--dry-run]\n" +
  "  --tenant   regenerate for this tenant (repeatable). --all: every tenant in CONVENTIONS_TENANT_IDS.\n" +
  "  --repo with --branch narrows to one container (needs exactly one --tenant).\n" +
  "  --exclude  a path regex the reader skips inside SQL (repeatable); the built-in sensitive-name rules always apply.\n" +
  "  --dry-run  prints the profile and publishes nothing. Both CONVENTIONS_ENABLED=true and the tenant being in CONVENTIONS_TENANT_IDS are required, dry run included.";

export interface RunArgs {
  /** Empty with `all`: the allowlist decides. */
  tenantIds: string[];
  all: boolean;
  container?: { repo: string; branch: string };
  excludePathRegexes: string[];
  dryRun: boolean;
}

/** Returns the parsed arguments, or an error message (the caller prints it with the usage and exits 1). */
export function parseRunArgs(argv: readonly string[]): RunArgs | { error: string } {
  const tenantIds: string[] = [];
  const excludePathRegexes: string[] = [];
  let all = false;
  let dryRun = false;
  let repo: string | undefined;
  let branch: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--all") all = true;
    else if (arg === "--tenant" || arg === "--repo" || arg === "--branch" || arg === "--exclude") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return { error: `${arg} needs a value` };
      if (arg === "--tenant") tenantIds.push(v);
      else if (arg === "--repo") repo = v;
      else if (arg === "--branch") branch = v;
      else {
        try {
          new RegExp(v);
        } catch {
          return { error: `--exclude is not a valid regex: ${v}` };
        }
        excludePathRegexes.push(v);
      }
    } else return { error: `unknown argument ${arg}` };
  }
  if (all && tenantIds.length > 0) return { error: "--all and --tenant are exclusive" };
  if (!all && tenantIds.length === 0) return { error: "give --tenant <id> or --all (there is no implicit run for every tenant)" };
  if ((repo === undefined) !== (branch === undefined)) return { error: "--repo and --branch must be given together" };
  if (repo !== undefined && branch !== undefined && tenantIds.length !== 1) return { error: "--repo/--branch needs exactly one --tenant (a container key is only meaningful inside a tenant)" };
  return { tenantIds, all, ...(repo !== undefined && branch !== undefined && { container: { repo, branch } }), excludePathRegexes, dryRun };
}
