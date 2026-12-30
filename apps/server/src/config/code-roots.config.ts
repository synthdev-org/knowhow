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

function parseJsonObject(raw: string): object {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`must be valid JSON (${(error as Error).message})`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) fail('must be a JSON object of {"<tenantId>": ["/root", ...]}');
  return parsed;
}

function parseRootEntry(entry: unknown, where: string, canonicalize: (p: string) => string): string {
  if (typeof entry !== "string" || entry.includes("\0") || !entry.startsWith("/")) fail(`${where} must be an absolute path`);
  const trimmed = entry.replace(/\/+$/, "");
  if (trimmed === "") fail(`${where} must not be the filesystem root`);
  const normalized = path.posix.normalize(trimmed);
  if (normalized !== trimmed) fail(`${where} must be a clean path (no ".", ".." or doubled slashes)`);
  return canonicalize(normalized);
}

function parseTenantRoots(tenantId: string, value: unknown, canonicalize: (p: string) => string): string[] {
  const where = `entry for tenant "${tenantId}"`;
  if (tenantId.trim() === "") fail("tenant ids must be non-empty");
  if (!Array.isArray(value) || value.length === 0) fail(`${where} must be a non-empty array of absolute paths`);
  const list: string[] = [];
  for (const [i, entry] of value.entries()) {
    const canonical = parseRootEntry(entry, `${where}[${i}]`, canonicalize);
    if (!list.includes(canonical)) list.push(canonical);
  }
  return list;
}

function assertNoCrossTenantOverlap(roots: ReadonlyMap<string, readonly string[]>): void {
  const entries = [...roots.entries()];
  for (const [i, [tenantA, rootsA]] of entries.entries()) {
    for (const [tenantB, rootsB] of entries.slice(i + 1)) {
      for (const a of rootsA) {
        for (const b of rootsB) {
          if (isNestedOrEqual(a, b)) fail(`roots "${a}" (tenant "${tenantA}") and "${b}" (tenant "${tenantB}") overlap; roots must not be shared across tenants`);
        }
      }
    }
  }
}

export function parseCodeRoots(raw: string | undefined, canonicalize: (p: string) => string = identity): CodeRootsConfig {
  const roots = new Map<string, readonly string[]>();
  if (raw === undefined || raw.trim() === "") return roots;
  for (const [tenantId, value] of Object.entries(parseJsonObject(raw))) {
    roots.set(tenantId, parseTenantRoots(tenantId, value, canonicalize));
  }
  assertNoCrossTenantOverlap(roots);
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
