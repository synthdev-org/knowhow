// Argument parsing for tooling/conventions-purge-cli.ts, kept apart so it is unit-testable (the CLI itself runs at import).
import type { PurgeProfilesInput } from "@knowhow/conventions";

export const PURGE_USAGE =
  "usage: conventions-purge [--dry-run] [--tenant <id>]... [--repo <repo> --branch <branch>]\n" +
  "  no flags: purge every profile of every tenant. --tenant narrows to those tenants; --repo with --branch narrows to one container.\n" +
  "  --dry-run counts what would be deleted and changes nothing.";

/** Returns the use-case input, or an error message (the caller prints it with the usage and exits 1). */
export function parsePurgeArgs(argv: readonly string[]): PurgeProfilesInput | { error: string } {
  const tenantIds: string[] = [];
  let dryRun = false;
  let repo: string | undefined;
  let branch: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string | undefined => {
      const v = argv[++i];
      return v === undefined || v.startsWith("--") ? undefined : v;
    };
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--tenant" || arg === "--repo" || arg === "--branch") {
      const v = value();
      if (v === undefined) return { error: `${arg} needs a value` };
      if (arg === "--tenant") tenantIds.push(v);
      else if (arg === "--repo") repo = v;
      else branch = v;
    } else return { error: `unknown argument ${arg}` };
  }
  if ((repo === undefined) !== (branch === undefined)) return { error: "--repo and --branch must be given together" };
  if (repo !== undefined && branch !== undefined && tenantIds.length === 0) return { error: "--repo/--branch needs at least one --tenant (a container key is only meaningful inside a tenant)" };
  return { ...(tenantIds.length > 0 && { tenantIds }), ...(repo !== undefined && branch !== undefined && { container: { repo, branch } }), dryRun };
}
