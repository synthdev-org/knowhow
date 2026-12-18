// Config namespace: CONNECTORS_CODE_ROOTS (architecture rule 13; read at the composition root only).
//
// `{"<tenantId>": ["/abs/root", ...], ...}`: the directories under which a tenant's admins may add local `code` sources
// in the Projects UI (spec-projects.md D4). A tenant with no entry cannot add local code sources at all, and the managed
// multi-tenant SaaS sets none. Per-tenant, never shared, so one tenant can never index another's repos (S3): roots that
// are identical or nested across DIFFERENT tenants fail boot. Nested roots within one tenant are harmless and allowed.
//
// Canonicalisation (`realpath`) at boot catches two roots that alias one directory through a symlink; a root that does
// not exist yet is kept as written. Request-time checks re-canonicalise (`validateRepoPath`), so a root changing later
// cannot widen what a tenant reaches beyond its own entry.

import { realpathSync } from "node:fs";
import path from "node:path";

export const CODE_ROOTS_ENV_VAR = "CONNECTORS_CODE_ROOTS";

export type CodeRootsConfig = ReadonlyMap<string, readonly string[]>;

function fail(message: string): never {
  throw new Error(`${CODE_ROOTS_ENV_VAR}: ${message}`);
}

const identity = (p: string): string => p;

function isNestedOrEqual(a: string, b: string): boolean {
  const inside = (child: string, parent: string) => child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
  return inside(a, b) || inside(b, a);
}

export function parseCodeRoots(raw: string | undefined, canonicalize: (p: string) => string = identity): CodeRootsConfig {
  const roots = new Map<string, readonly string[]>();
  if (raw === undefined || raw.trim() === "") return roots;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`must be valid JSON (${(error as Error).message})`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) fail('must be a JSON object of {"<tenantId>": ["/root", ...]}');

  for (const [tenantId, value] of Object.entries(parsed)) {
    const where = `entry for tenant "${tenantId}"`;
    if (tenantId.trim() === "") fail("tenant ids must be non-empty");
    if (!Array.isArray(value) || value.length === 0) fail(`${where} must be a non-empty array of absolute paths`);
    const list: string[] = [];
    for (const [i, entry] of value.entries()) {
      if (typeof entry !== "string" || entry.includes("\0") || !entry.startsWith("/")) fail(`${where}[${i}] must be an absolute path`);
      const trimmed = entry.replace(/\/+$/, "");
      if (trimmed === "") fail(`${where}[${i}] must not be the filesystem root`);
      const normalized = path.posix.normalize(trimmed);
      if (normalized !== trimmed) fail(`${where}[${i}] must be a clean path (no ".", ".." or doubled slashes)`);
      const canonical = canonicalize(normalized);
      if (!list.includes(canonical)) list.push(canonical);
    }
    roots.set(tenantId, list);
  }

  const entries = [...roots.entries()];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      for (const a of entries[i]![1]) {
        for (const b of entries[j]![1]) {
          if (isNestedOrEqual(a, b)) fail(`roots "${a}" (tenant "${entries[i]![0]}") and "${b}" (tenant "${entries[j]![0]}") overlap; roots must not be shared across tenants`);
        }
      }
    }
  }
  return roots;
}

export function loadCodeRootsConfig(env: NodeJS.ProcessEnv = process.env): CodeRootsConfig {
  return parseCodeRoots(env[CODE_ROOTS_ENV_VAR], (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  });
}

/** What the descriptor asks per request: the tenant's roots, empty when it has none. */
export function allowedRootsFor(config: CodeRootsConfig): (tenantId: string) => readonly string[] {
  return (tenantId) => config.get(tenantId) ?? [];
}
