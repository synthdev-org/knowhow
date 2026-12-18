// S1: an admin-supplied repository path is accepted only if its canonical form lies inside one of the tenant's allowed
// roots. Pure given an injected `realpath` (rule 2: the filesystem is an adapter). Failure reasons are bounded and carry
// no filesystem detail, so an error can never be used to probe the host's directory layout.

export type RealPath = (path: string) => Promise<string>;

export type RepoPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: "invalid_path" | "outside_roots" };

export const MAX_REPO_PATH_LENGTH = 4096;

/** Strip trailing slashes without turning "/" into "". */
function trimTrailingSlashes(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** The root itself counts as inside; `/srv/repos2` is NOT inside `/srv/repos`. */
export function isInsideRoot(canonicalPath: string, canonicalRoot: string): boolean {
  const root = trimTrailingSlashes(canonicalRoot);
  if (canonicalPath === root) return true;
  return canonicalPath.startsWith(root === "/" ? "/" : `${root}/`);
}

export async function validateRepoPath(
  candidate: unknown,
  allowedRoots: readonly string[],
  realpath: RealPath,
): Promise<RepoPathResult> {
  if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > MAX_REPO_PATH_LENGTH) {
    return { ok: false, reason: "invalid_path" };
  }
  if (candidate.includes("\0") || !candidate.startsWith("/")) return { ok: false, reason: "invalid_path" };

  let canonical: string;
  try {
    canonical = trimTrailingSlashes(await realpath(candidate));
  } catch {
    return { ok: false, reason: "invalid_path" };
  }

  for (const root of allowedRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = trimTrailingSlashes(await realpath(root));
    } catch {
      continue; // a root that does not resolve admits nothing
    }
    if (isInsideRoot(canonical, canonicalRoot)) return { ok: true, path: canonical };
  }
  return { ok: false, reason: "outside_roots" };
}
