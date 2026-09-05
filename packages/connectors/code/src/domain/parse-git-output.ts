// Pure parsers for the `git` CLI's plumbing-command text output. No I/O —
// the adapter (`adapters/git-cli.ts`) does the actual process spawning and
// hands these functions raw stdout; unit-tested directly against recorded
// output fixtures, mirroring confluence/'s `normalize-html.ts` (a pure
// transform of a recorded source payload).

export interface TreeEntry {
  readonly path: string;
}

/**
 * Parses `git ls-tree -r <ref>` output — one entry per line,
 * `<mode> <type> <sha>\t<path>` — keeping only ordinary-file `blob` entries.
 * Submodule gitlinks (`type: 'commit'`) carry no content of their own to
 * index and are dropped; `-r` already means no `tree` (folder) entries
 * appear. A symlink is ALSO reported as `type: blob` — git distinguishes it
 * from a real file only via `mode` (`120000` vs `100644`/`100755`) — so mode
 * `120000` is excluded too: `readFile`'s `git show <ref>:<path>` on a
 * symlink blob returns the literal link-target string (e.g. "../README.md"),
 * not real file content, and indexing that string as a document's body would
 * pollute search results with garbage masquerading as real content.
 */
export function parseLsTreeOutput(output: string): TreeEntry[] {
  const entries: TreeEntry[] = [];

  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const tabIndex = line.indexOf("\t");
    if (tabIndex === -1) continue;

    const meta = line.slice(0, tabIndex).trim().split(/\s+/);
    const mode = meta[0];
    const type = meta[1];
    const path = line.slice(tabIndex + 1);

    if (type === "blob" && mode !== "120000") entries.push({ path });
  }

  return entries;
}

export type DiffStatus = "A" | "M" | "D" | "T";

export interface DiffEntry {
  readonly status: DiffStatus;
  readonly path: string;
}

/**
 * Parses `git diff --no-renames --name-status <from> <to>` output — one
 * entry per line, `<status>\t<path>`. `--no-renames` guarantees every status
 * is exactly `A`/`M`/`D`/`T`, so this connector never has to reconcile an
 * `R`(rename)/`C`(copy) pair into an add+delete itself. `T` (typechange —
 * e.g. a regular file replaced by a symlink, or vice versa) is a real,
 * distinct status `--no-renames` does NOT suppress; the adapter resolves the
 * entry's *new* mode (`GitCli.statMode`) before deciding upsert vs. delete,
 * since `--name-status` alone never reports old/new modes.
 */
export function parseDiffNameStatus(output: string): DiffEntry[] {
  const entries: DiffEntry[] = [];

  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const [status, path] = line.split("\t");
    if (status === "A" || status === "M" || status === "D" || status === "T") {
      entries.push({ status, path });
    }
  }

  return entries;
}

/** Regular-file blob modes — anything else (symlink `120000`, gitlink/
 *  submodule `160000`) carries no real file content to index, mirroring
 *  `parseLsTreeOutput`'s own inclusion rule. */
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

/**
 * Parses `git ls-tree <ref> -- <path>` output for a single path and returns
 * that entry's mode, or `null` if the path doesn't exist at `ref` at all.
 * Used to resolve a `T` diff entry's new type after a typechange.
 */
export function parseSingleLsTreeMode(output: string): string | null {
  const line = output.split("\n").find((candidate) => candidate.trim().length > 0);
  if (!line) return null;
  const tabIndex = line.indexOf("\t");
  const meta = (tabIndex === -1 ? line : line.slice(0, tabIndex)).trim().split(/\s+/);
  return meta[0] ?? null;
}

/** True when `mode` (as resolved by `parseSingleLsTreeMode`) is a plain,
 *  indexable file — false for `null` (path vanished), a symlink, or a
 *  submodule gitlink. */
export function isRegularFileMode(mode: string | null): boolean {
  return mode !== null && REGULAR_FILE_MODES.has(mode);
}
