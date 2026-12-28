// Config namespace: AGENT_NOTES_* only (architecture rule 13; read at the composition root only).
//
// AGENT_NOTES_ENABLED is default-OFF and on only for the literal string "true" (the inverse of the
// `enabledUnlessLiterallyFalse` convention the always-on surfaces use; the new surface ships dark). Off, the
// listener is not started (R17), but the runtime registration, the parked purge and the drain keep running so
// already-queued notes still index. Read once at boot; toggling needs a restart.
//
// The listener port defaults to 3680, not the spec's first pick of 3670: Doppler's dev config sets
// POSTGRES_PORT=3670. 3680 is inside the repo's reserved 3600-3700 block.
//
// AGENT_NOTES_TRUSTED_PROXY_COUNT fails closed (D9): 0 (the default) means the socket address is the client IP and
// X-Forwarded-For is never read. Set it to the number of proxies in front of this process behind TLS termination.

import { MAX_TTL_DAYS } from "@knowhow/agent-notes";
import { parseOptionalNonNegativeInteger, parseOptionalNumber, parseOptionalPositiveInteger } from "./parse-number.js";
import { parseOptionalPort } from "./parse-port.js";

export const DEFAULT_AGENT_NOTES_HTTP_PORT = 3680;

export interface AgentNotesBucketConfig {
  readonly capacity: number;
  readonly refillPerSecond: number;
}

export interface AgentNotesConfig {
  readonly enabled: boolean;
  /** AGENT_NOTES_PRIVATE_ENABLED: new notes default to `private` (write side only; reads always filter). Literal "true" only. */
  readonly privateEnabled: boolean;
  /** AGENT_NOTES_MCP_WRITE_ENABLED: registers the four memory tools on /mcp. Literal "true" only; requires `privateEnabled` (config load throws otherwise); independent of `enabled`. */
  readonly mcpWriteEnabled: boolean;
  /** OBSERVATIONS_ADMIN_ENABLED: mounts the per-tenant memory costing settings routes and admin screen (plan-agent-memory.md Phase 4). Literal "true" only; requires `enabled` (config load throws otherwise). */
  readonly observationsAdminEnabled: boolean;
  /** OBSERVATIONS_JOB_ENABLED: runs the scheduled beliefs job (plan-agent-memory.md Phase 5, P5-D1). Literal "true" only; requires OBSERVATIONS_ADMIN_ENABLED (the settings that gate it) and `enabled`; off constructs no scheduler and starts no timer. */
  readonly observationsJobEnabled: boolean;
  /** OBSERVATIONS_JOB_INTERVAL_MS: time between job ticks; each tenant's own `minIntervalMinutes` still applies per run. */
  readonly observationsJobIntervalMs: number;
  readonly port: number;
  readonly trustedProxyCount: number;
  /** AGENT_NOTES_KEY_TTL_DAYS, handed to the agent-key issuer (R7). */
  readonly keyTtlDays: number;
  /** AGENT_NOTES_DEFAULT_TTL_DAYS: default note lifetime in days; unset = never expires. */
  readonly defaultTtlDays?: number;
  /** AGENT_NOTES_EXPIRY_ENABLED: runs the expiry sweep scheduler. Literal "true" only; needs `enabled` too; off constructs no scheduler and starts no timer. */
  readonly expiryEnabled: boolean;
  /** AGENT_NOTES_EXPIRY_INTERVAL_MS: time between sweep ticks. */
  readonly expiryIntervalMs: number;
  /** AGENT_NOTES_EXPIRY_BATCH: max deletes queued per tenant per tick. */
  readonly expiryBatch: number;
  readonly tenantCap: number;
  readonly authorCap: number;
  readonly inboxMax: number;
  /** Body cap in characters (R3, R20a): lowered from the spec's first value so one rendered note is one chunk. */
  readonly bodyMaxChars: number;
  readonly credentialBucket: AgentNotesBucketConfig;
  readonly tenantBucket: AgentNotesBucketConfig;
  /** Authentication failures per client IP (R9c). */
  readonly failureBucket: AgentNotesBucketConfig;
  readonly headersTimeoutMs: number;
  readonly requestTimeoutMs: number;
}

// eslint-disable-next-line security/detect-object-injection -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
const num = (env: NodeJS.ProcessEnv, name: string, fallback: number): number => parseOptionalPositiveInteger(name, env[name]) ?? fallback;
const optionalTtl = (env: NodeJS.ProcessEnv): { defaultTtlDays?: number } => {
  const v = parseOptionalPositiveInteger("AGENT_NOTES_DEFAULT_TTL_DAYS", env.AGENT_NOTES_DEFAULT_TTL_DAYS);
  if (v !== undefined && v > MAX_TTL_DAYS) throw new Error(`AGENT_NOTES_DEFAULT_TTL_DAYS must be at most ${MAX_TTL_DAYS}`);
  return v === undefined ? {} : { defaultTtlDays: v };
};
const rate = (env: NodeJS.ProcessEnv, name: string, capacity: number, refill: number): AgentNotesBucketConfig => {
  const refillPerSecond = parseOptionalNumber(`${name}_REFILL_PER_SEC`, env[`${name}_REFILL_PER_SEC`]) ?? refill;
  if (!(refillPerSecond > 0)) throw new Error(`${name}_REFILL_PER_SEC must be greater than 0`);
  return { capacity: num(env, `${name}_CAPACITY`, capacity), refillPerSecond };
};

export function loadAgentNotesConfig(env: NodeJS.ProcessEnv = process.env): AgentNotesConfig {
  const headersTimeoutMs = num(env, "AGENT_NOTES_HEADERS_TIMEOUT_MS", 10_000);
  // Without private notes every remember is org-visible while the tool text promises "private until shared": refuse to boot.
  if (env.AGENT_NOTES_MCP_WRITE_ENABLED === "true" && env.AGENT_NOTES_PRIVATE_ENABLED !== "true") {
    throw new Error("AGENT_NOTES_MCP_WRITE_ENABLED=true requires AGENT_NOTES_PRIVATE_ENABLED=true (memory tools promise private-until-shared)");
  }
  if (env.OBSERVATIONS_ADMIN_ENABLED === "true" && env.AGENT_NOTES_ENABLED !== "true") {
    throw new Error("OBSERVATIONS_ADMIN_ENABLED=true requires AGENT_NOTES_ENABLED=true (the costing settings govern agent notes)");
  }
  if (env.OBSERVATIONS_JOB_ENABLED === "true" && (env.OBSERVATIONS_ADMIN_ENABLED !== "true" || env.AGENT_NOTES_ENABLED !== "true")) {
    throw new Error("OBSERVATIONS_JOB_ENABLED=true requires OBSERVATIONS_ADMIN_ENABLED=true and AGENT_NOTES_ENABLED=true (the job runs only under the per-tenant costing settings)");
  }
  // Review S3: a default TTL stamps expires_at on every note, so with no sweep the stamp promises a retention that nothing enforces
  // (reads hide an expired note, but the rows and chunks would stay forever). Fail closed.
  if (env.AGENT_NOTES_DEFAULT_TTL_DAYS !== undefined && env.AGENT_NOTES_DEFAULT_TTL_DAYS !== "" && env.AGENT_NOTES_EXPIRY_ENABLED !== "true") {
    throw new Error("AGENT_NOTES_DEFAULT_TTL_DAYS requires AGENT_NOTES_EXPIRY_ENABLED=true (an expiry stamp with no sweep never deletes anything)");
  }
  return {
    enabled: env.AGENT_NOTES_ENABLED === "true",
    privateEnabled: env.AGENT_NOTES_PRIVATE_ENABLED === "true",
    mcpWriteEnabled: env.AGENT_NOTES_MCP_WRITE_ENABLED === "true",
    observationsAdminEnabled: env.OBSERVATIONS_ADMIN_ENABLED === "true",
    observationsJobEnabled: env.OBSERVATIONS_JOB_ENABLED === "true",
    observationsJobIntervalMs: num(env, "OBSERVATIONS_JOB_INTERVAL_MS", 3_600_000),
    port: parseOptionalPort("AGENT_NOTES_HTTP_PORT", env.AGENT_NOTES_HTTP_PORT) ?? DEFAULT_AGENT_NOTES_HTTP_PORT,
    trustedProxyCount: parseOptionalNonNegativeInteger("AGENT_NOTES_TRUSTED_PROXY_COUNT", env.AGENT_NOTES_TRUSTED_PROXY_COUNT) ?? 0,
    keyTtlDays: num(env, "AGENT_NOTES_KEY_TTL_DAYS", 90),
    ...optionalTtl(env),
    expiryEnabled: env.AGENT_NOTES_EXPIRY_ENABLED === "true",
    expiryIntervalMs: num(env, "AGENT_NOTES_EXPIRY_INTERVAL_MS", 3_600_000),
    expiryBatch: num(env, "AGENT_NOTES_EXPIRY_BATCH", 100),
    tenantCap: num(env, "AGENT_NOTES_TENANT_CAP", 5000),
    authorCap: num(env, "AGENT_NOTES_AUTHOR_CAP", 500),
    inboxMax: num(env, "AGENT_NOTES_INBOX_MAX", 1000),
    bodyMaxChars: num(env, "AGENT_NOTES_BODY_MAX_CHARS", 900),
    credentialBucket: rate(env, "AGENT_NOTES_RATE_CREDENTIAL", 30, 1),
    tenantBucket: rate(env, "AGENT_NOTES_RATE_TENANT", 120, 2),
    failureBucket: rate(env, "AGENT_NOTES_RATE_FAILURE_IP", 10, 1),
    headersTimeoutMs,
    // Node needs requestTimeout >= headersTimeout.
    requestTimeoutMs: Math.max(num(env, "AGENT_NOTES_REQUEST_TIMEOUT_MS", 30_000), headersTimeoutMs),
  };
}
