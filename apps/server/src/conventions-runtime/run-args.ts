// Argument parsing for tooling/conventions-run-cli.ts, kept apart so it is unit-testable (the CLI itself runs at import).
export const RUN_USAGE =
  "usage: conventions-run (--tenant <id>... | --all) [--repo <repo> --branch <branch>] [--exclude <regex>]... [--dry-run] [--include-experimental]\n" +
  "  --tenant   regenerate for this tenant (repeatable). --all: every tenant in CONVENTIONS_TENANT_IDS.\n" +
  "  --repo with --branch narrows to one container (needs exactly one --tenant).\n" +
  "  --exclude  a path regex the reader skips inside SQL (repeatable); the built-in sensitive-name rules always apply.\n" +
  "  --include-experimental  also runs measure modules whose status is experimental (evaluation only; they are hidden from every published profile otherwise).\n" +
  "  --dry-run  prints the profile and publishes nothing. Both CONVENTIONS_ENABLED=true and the tenant being in CONVENTIONS_TENANT_IDS are required, dry run included.";

export interface RunArgs {
  /** Empty with `all`: the allowlist decides. */
  tenantIds: string[];
  all: boolean;
  container?: { repo: string; branch: string };
  excludePathRegexes: string[];
  dryRun: boolean;
  /** Run `experimental` measure modules too (the evaluation harness; never set by the scheduler). */
  includeExperimental: boolean;
}

interface Scan {
  tenantIds: string[];
  excludePathRegexes: string[];
  all: boolean;
  dryRun: boolean;
  includeExperimental: boolean;
  repo?: string;
  branch?: string;
}

const VALUE_FLAGS = new Set(["--tenant", "--repo", "--branch", "--exclude"]);

/** Applies one value-taking flag to the scan; returns an error message or undefined. */
function applyValueFlag(scan: Scan, flag: string, v: string): string | undefined {
  if (flag === "--tenant") scan.tenantIds.push(v);
  else if (flag === "--repo") scan.repo = v;
  else if (flag === "--branch") scan.branch = v;
  else {
    try {
      new RegExp(v);
    } catch {
      return `--exclude is not a valid regex: ${v}`;
    }
    scan.excludePathRegexes.push(v);
  }
  return undefined;
}

/** Applies a boolean flag to the scan; false when `arg` is not one. */
function applyBooleanFlag(scan: Scan, arg: string): boolean {
  if (arg === "--dry-run") scan.dryRun = true;
  else if (arg === "--include-experimental") scan.includeExperimental = true;
  else if (arg === "--all") scan.all = true;
  else return false;
  return true;
}

function scanArgs(argv: readonly string[]): Scan | { error: string } {
  const scan: Scan = { tenantIds: [], excludePathRegexes: [], all: false, dryRun: false, includeExperimental: false };
  const queue = [...argv];
  for (let arg = queue.shift(); arg !== undefined; arg = queue.shift()) {
    if (applyBooleanFlag(scan, arg)) continue;
    if (VALUE_FLAGS.has(arg)) {
      const v = queue.shift();
      if (v === undefined || v.startsWith("--")) return { error: `${arg} needs a value` };
      const error = applyValueFlag(scan, arg, v);
      if (error !== undefined) return { error };
    } else return { error: `unknown argument ${arg}` };
  }
  return scan;
}

function validateScan(s: Scan): string | undefined {
  if (s.includeExperimental && !s.dryRun) return "--include-experimental needs --dry-run (experimental items are never published)";
  if (s.all && s.tenantIds.length > 0) return "--all and --tenant are exclusive";
  if (!s.all && s.tenantIds.length === 0) return "give --tenant with an id, or --all (there is no implicit run for every tenant)";
  if ((s.repo === undefined) !== (s.branch === undefined)) return "--repo and --branch must be given together";
  if (s.repo !== undefined && s.tenantIds.length !== 1) return "--repo/--branch needs exactly one --tenant (a container key is only meaningful inside a tenant)";
  return undefined;
}

/** Returns the parsed arguments, or an error message (the caller prints it with the usage and exits 1). */
export function parseRunArgs(argv: readonly string[]): RunArgs | { error: string } {
  const scan = scanArgs(argv);
  if ("error" in scan) return scan;
  const error = validateScan(scan);
  if (error !== undefined) return { error };
  const { tenantIds, all, repo, branch, excludePathRegexes, dryRun, includeExperimental } = scan;
  return { tenantIds, all, ...(repo !== undefined && branch !== undefined && { container: { repo, branch } }), excludePathRegexes, dryRun, includeExperimental };
}
