// Config namespace: PROJECTS_* (architecture rule 13; read at the composition root only).
//
// PROJECTS_ENABLED is default-off and on only for the literal string "true" (A5: new surface ships dark). Off, the
// runtime sees exactly the env instances. PROJECTS_INSTANCE_CACHE_TTL_MS bounds how stale a replica's view of project
// sources may be (D7), default 30 s.

export interface ProjectsConfig {
  readonly enabled: boolean;
  readonly instanceCacheTtlMs: number;
}

export const DEFAULT_PROJECTS_INSTANCE_CACHE_TTL_MS = 30_000;

export function loadProjectsConfig(env: NodeJS.ProcessEnv = process.env): ProjectsConfig {
  const raw = env.PROJECTS_INSTANCE_CACHE_TTL_MS;
  let ttl = DEFAULT_PROJECTS_INSTANCE_CACHE_TTL_MS;
  if (raw !== undefined && raw.trim() !== "") {
    ttl = Number(raw);
    if (!Number.isInteger(ttl) || ttl < 0) throw new Error("PROJECTS_INSTANCE_CACHE_TTL_MS: must be a non-negative integer (milliseconds)");
  }
  return { enabled: env.PROJECTS_ENABLED === "true", instanceCacheTtlMs: ttl };
}
