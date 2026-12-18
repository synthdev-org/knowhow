// Config namespace: PROJECTS_GITHUB_* / PROJECTS_CREDENTIAL_* / PROJECTS_MIRROR_* (architecture rule 13; composition root only).
// Phases 7A-7D of plan-project-onboarding.md. Everything here is default-off: PROJECTS_GITHUB_ENABLED (GitHub App connections
// + repo mirror) and PROJECTS_GITHUB_PAT_ENABLED (pasted fine-grained token) each need the literal "true", and each needs
// PROJECTS_ENABLED, the credential key and a mirror volume, or boot fails (a half-configured secret store must never run).

import path from "node:path";

import type { ProjectsConfig } from "./projects.config.js";

export const CREDENTIAL_KEY_BYTES = 32;

export interface ProjectsGithubConfig {
  readonly enabled: boolean;
  readonly patEnabled: boolean;
  /** Present whenever either flag is on. */
  readonly credentialKey?: Buffer;
  readonly previousKeys: readonly Buffer[];
  /** Origin GitHub sends the admin's browser back to (this server as the browser reaches it). Present when `enabled`. */
  readonly publicBaseUrl?: string;
  /** Absolute path of the server-owned volume holding mirrors, outside CONNECTORS_CODE_ROOTS. */
  readonly mirrorRoot?: string;
  readonly mirror: {
    readonly maxRepoBytes: number;
    readonly maxTenantBytes: number;
    readonly timeoutMs: number;
    readonly maxConcurrent: number;
    readonly minFetchIntervalMs: number;
  };
}

function fail(name: string, message: string): never {
  throw new Error(`${name}: ${message}`);
}

function decodeKey(name: string, raw: string): Buffer {
  const decoded = Buffer.from(raw.trim(), "base64");
  if (decoded.length !== CREDENTIAL_KEY_BYTES) fail(name, `must decode (standard base64) to exactly ${CREDENTIAL_KEY_BYTES} bytes — generate one with \`openssl rand -base64 32\``);
  return decoded;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) fail(name, "must be a positive integer");
  return n;
}

function loadPublicBaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") fail("PROJECTS_GITHUB_PUBLIC_BASE_URL", "is required when PROJECTS_GITHUB_ENABLED=true (the https origin of this server, as the admin's browser reaches it)");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return fail("PROJECTS_GITHUB_PUBLIC_BASE_URL", "must be an absolute URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) fail("PROJECTS_GITHUB_PUBLIC_BASE_URL", "must be https (http only for localhost)");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) fail("PROJECTS_GITHUB_PUBLIC_BASE_URL", "must be an origin only: no credentials, path, query or fragment");
  return url.origin;
}

/** The sealing keys alone (also what the rewrap tool needs: it has no mirror volume or public URL). */
export function loadCredentialKeys(env: NodeJS.ProcessEnv, flag: string): { credentialKey: Buffer; previousKeys: Buffer[] } {
  const rawKey = env.PROJECTS_CREDENTIAL_ENCRYPTION_KEY;
  if (rawKey === undefined || rawKey.trim() === "") fail("PROJECTS_CREDENTIAL_ENCRYPTION_KEY", `is required when ${flag}=true — generate one with \`openssl rand -base64 32\``);
  const credentialKey = decodeKey("PROJECTS_CREDENTIAL_ENCRYPTION_KEY", rawKey);
  const previousKeys = (env.PROJECTS_CREDENTIAL_PREVIOUS_KEYS ?? "")
    .split(",")
    .filter((k) => k.trim() !== "")
    .map((k) => decodeKey("PROJECTS_CREDENTIAL_PREVIOUS_KEYS", k));
  if (previousKeys.some((k) => k.equals(credentialKey))) fail("PROJECTS_CREDENTIAL_PREVIOUS_KEYS", "must not contain the current key");
  return { credentialKey, previousKeys };
}

export function loadProjectsGithubConfig(projects: Pick<ProjectsConfig, "enabled">, env: NodeJS.ProcessEnv = process.env): ProjectsGithubConfig {
  const enabled = env.PROJECTS_GITHUB_ENABLED === "true";
  const patEnabled = env.PROJECTS_GITHUB_PAT_ENABLED === "true";
  const mirror = {
    maxRepoBytes: positiveInt(env, "PROJECTS_MIRROR_MAX_REPO_MB", 1024) * 1024 ** 2,
    maxTenantBytes: positiveInt(env, "PROJECTS_MIRROR_MAX_TENANT_MB", 10_240) * 1024 ** 2,
    timeoutMs: positiveInt(env, "PROJECTS_MIRROR_TIMEOUT_SEC", 600) * 1000,
    maxConcurrent: positiveInt(env, "PROJECTS_MIRROR_CONCURRENCY", 2),
    minFetchIntervalMs: positiveInt(env, "PROJECTS_MIRROR_MIN_FETCH_SEC", 30) * 1000,
  };
  if (!enabled && !patEnabled) return { enabled, patEnabled, previousKeys: [], mirror };

  const flag = enabled ? "PROJECTS_GITHUB_ENABLED" : "PROJECTS_GITHUB_PAT_ENABLED";
  if (!projects.enabled) fail(flag, "requires PROJECTS_ENABLED=true");

  const { credentialKey, previousKeys } = loadCredentialKeys(env, flag);

  const mirrorRoot = env.PROJECTS_MIRROR_ROOT?.trim();
  if (!mirrorRoot || !path.isAbsolute(mirrorRoot) || path.normalize(mirrorRoot) !== mirrorRoot.replace(/\/+$/, "")) {
    fail("PROJECTS_MIRROR_ROOT", `is required when ${flag}=true and must be a clean absolute path (a server-owned volume outside CONNECTORS_CODE_ROOTS)`);
  }
  return {
    enabled,
    patEnabled,
    credentialKey,
    previousKeys,
    ...(enabled ? { publicBaseUrl: loadPublicBaseUrl(env.PROJECTS_GITHUB_PUBLIC_BASE_URL) } : {}),
    mirrorRoot: mirrorRoot.replace(/\/+$/, ""),
    mirror,
  };
}
