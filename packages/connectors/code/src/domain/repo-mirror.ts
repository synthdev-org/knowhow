// RepoMirror (plan-project-onboarding.md Phase 7C): a server-owned local copy of one GitHub repo that the `code` connector
// reads like any other repo path. Ports owned here (rule 3), plain data only (rule 10). github.com only (D19).

/** Why a fetch did not produce a fresh copy. A bounded set: it labels a metric and is shown to the admin as plain words. */
export type MirrorFailureReason = "auth" | "not_found" | "network" | "timeout" | "too_large" | "quota" | "invalid";

export interface MirrorRequest {
  readonly tenantId: string;
  /** The source's own id (a UUID): with `tenantId` it names the directory, so no user text ever reaches a path. */
  readonly mirrorId: string;
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  /** Opaque plain data handed back to `MirrorCredentials`; the mirror does not read it. */
  readonly credentialRef: Readonly<Record<string, unknown>>;
}

export interface MirrorResult {
  /** A bare git repository the connector can read. */
  readonly path: string;
  /** When this copy last matched the remote. */
  readonly fetchedAt: string;
  /** True when the fetch failed and `path` is the last good copy; `staleReason` says why. */
  readonly stale: boolean;
  readonly staleReason?: MirrorFailureReason;
}

/** Thrown when there is no copy to fall back on. Carries a bounded reason only, never git output (it can name a URL). */
export class MirrorError extends Error {
  constructor(readonly reason: MirrorFailureReason) {
    super(`repository mirror failed: ${reason}`);
    this.name = "MirrorError";
  }
}

export interface RepoMirror {
  /** Fetches (cloning the first time). On a failed fetch with a copy on disk, returns that copy marked stale; with none, throws `MirrorError`. */
  ensureUpToDate(request: MirrorRequest): Promise<MirrorResult>;
  /** Deletes the mirror of one source. Idempotent. */
  remove(tenantId: string, mirrorId: string): Promise<void>;
}

/** `MirrorCredentials.tokenFor` throws this when the credential itself is refused (revoked, unreadable). Any other throw is treated as transient. */
export class MirrorAuthRefusedError extends Error {
  constructor() {
    super("the repository credential was refused");
    this.name = "MirrorAuthRefusedError";
  }
}

/** Supplies the token for one fetch. It is held in memory for that git process only. */
export interface MirrorCredentials {
  tokenFor(request: MirrorRequest): Promise<string>;
}

export interface MirrorMetrics {
  /** `projects_mirror_fetch_total{outcome,served}`: `served` says whether the caller got a fresh copy, the last good (stale) copy, or nothing. */
  fetch(outcome: "ok" | "throttled" | MirrorFailureReason, served: "fresh" | "stale" | "none"): void;
  /** `projects_mirror_bytes{tenant}`: the tenant's current disk use, recorded after every sync attempt and every removal. */
  bytes(tenantId: string, bytes: number): void;
  /** `projects_mirror_git_duration_ms{op,outcome}`: wall time of one git process (slot wait excluded). */
  gitDuration(op: "clone" | "fetch", outcome: "ok" | MirrorFailureReason, ms: number): void;
  /** `projects_mirror_slot_waiting`: git runs queued behind `maxConcurrent`. */
  slotWaiting(count: number): void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/** Branch names that are safe as one argv element and as a ref: no leading `-`, no `..`, no `//`, no `.lock` suffix, no trailing `/`. */
export function isSafeBranch(v: unknown): v is string {
  return typeof v === "string" && BRANCH.test(v) && !v.startsWith("-") && !v.startsWith("/") && !v.endsWith("/") && !v.includes("..") && !v.includes("//") && !v.endsWith(".lock") && !v.endsWith(".");
}

/**
 * The only URL the mirror ever fetches: `<origin>/<owner>/<repo>.git`, built from parts that each passed an allowlist.
 * Returns undefined for anything else (userinfo, ports, traversal, another host cannot be expressed through these parts).
 */
export function githubRepoUrl(origin: string, owner: unknown, repo: unknown): string | undefined {
  if (typeof owner !== "string" || typeof repo !== "string") return undefined;
  if (!OWNER.test(owner) || owner.includes("--") || !REPO.test(repo) || repo === "." || repo === ".." || repo.endsWith(".git")) return undefined;
  return `${origin}/${owner}/${repo}.git`;
}
