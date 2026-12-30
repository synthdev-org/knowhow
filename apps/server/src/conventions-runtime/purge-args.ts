// Argument parsing for tooling/conventions-purge-cli.ts, kept apart so it is unit-testable (the CLI itself runs at import).
import type { PurgeProfilesInput } from "@knowhow/conventions";

export const PURGE_USAGE =
  "usage: conventions-purge [--dry-run] [--tenant <id>]... [--repo <repo> --branch <branch>]\n" +
  "  no flags: purge every profile of every tenant. --tenant narrows to those tenants; --repo with --branch narrows to one container.\n" +
  "  --dry-run counts what would be deleted and changes nothing.";

const VALUE_FLAGS = new Set(["--tenant", "--repo", "--branch"]);

/** Returns the use-case input, or an error message (the caller prints it with the usage and exits 1). */
export function parsePurgeArgs(argv: readonly string[]): PurgeProfilesInput | { error: string } {
  const tenantIds: string[] = [];
  const single = new Map<string, string>();
  let dryRun = false;
  const queue = [...argv];
  for (let arg = queue.shift(); arg !== undefined; arg = queue.shift()) {
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (!VALUE_FLAGS.has(arg)) return { error: `unknown argument ${arg}` };
    const v = queue.shift();
    if (v === undefined || v.startsWith("--")) return { error: `${arg} needs a value` };
    if (arg === "--tenant") tenantIds.push(v);
    else single.set(arg, v);
  }
  return buildPurgeInput(tenantIds, single.get("--repo"), single.get("--branch"), dryRun);
}

// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- Codacy cannot resolve this type, which makes the union collapse to any
function buildPurgeInput(tenantIds: string[], repo: string | undefined, branch: string | undefined, dryRun: boolean): PurgeProfilesInput | { error: string } {
  if (repo === undefined || branch === undefined) {
    if (repo !== branch) return { error: "--repo and --branch must be given together" };
    return { ...(tenantIds.length > 0 && { tenantIds }), dryRun };
  }
  if (tenantIds.length === 0) return { error: "--repo/--branch needs at least one --tenant (a container key is only meaningful inside a tenant)" };
  return { tenantIds, container: { repo, branch }, dryRun };
}
