// Write-time validation shared by the use cases (spec-projects.md: "All validation at write time" via the descriptor).

import { ValidationError } from "../domain/errors.js";
import { randomUUID } from "node:crypto";

import type { SourceInput } from "../domain/project-admin.js";
import type { SecretKind, SecretProtector } from "../domain/secrets.js";
import type { ProjectPolicy, ProjectSensitivity, ProjectTrustTier } from "../domain/project.js";
import {
  NOOP_LOGGER,
  NOOP_METRICS,
  type NewProjectSource,
  type ContainerPolicyClearer,
  type SourceDocumentPurger,
  type SyncStateForgetter,
  type ProjectStore,
  type ProjectsLogger,
  type ProjectsMetrics,
  type ReservedContainerKeys,
  type SourceMirrorRemover,
  type SyncRetrier,
  type SourceTypeDescriptor,
} from "../domain/ports.js";

/** S7: generous soft ceilings, so one tenant cannot create unbounded sync load. Configurable per deployment. */
export const DEFAULT_MAX_PROJECTS_PER_TENANT = 100;
export const DEFAULT_MAX_SOURCES_PER_TENANT = 500;

const MAX_NAME_LENGTH = 100;
const MAX_SCOPES = 20;
const MAX_SCOPE_LENGTH = 100;
const TRUST_TIERS: ReadonlySet<number> = new Set([1, 2, 3]);
const SENSITIVITIES: ReadonlySet<string> = new Set(["public", "internal", "restricted", "confidential"]);

export interface ProjectsDeps {
  readonly store: ProjectStore;
  readonly descriptors: ReadonlyMap<string, SourceTypeDescriptor>;
  readonly reservedKeys: ReservedContainerKeys;
  /** Required, not optional: a source must never go live inheriting a stale container override. */
  readonly containerPolicy: ContainerPolicyClearer;
  /** Phase 6: forgets a deleted source's sync state. Absent = nothing lingers to forget (no runtime wired). */
  readonly syncState?: SyncStateForgetter;
  /** Phase 6: purgers by source type. A type with none is skipped by a purge (it joins in Phase 8). */
  readonly purgers?: ReadonlyMap<string, SourceDocumentPurger>;
  /** Phase 7C: removes a GitHub source's mirror when the source goes. */
  readonly mirrors?: SourceMirrorRemover;
  /** Phase 8 (R14): after a credential is replaced, clears the container's quarantine and retries. Absent = the admin presses "Retry sync". */
  readonly retrier?: SyncRetrier;
  /** Phase 7D: seals a pasted token. Absent = sources carrying one are rejected (the flag is off). */
  readonly secrets?: SecretProtector;
  readonly metrics?: ProjectsMetrics;
  readonly logger?: ProjectsLogger;
  readonly maxProjectsPerTenant?: number;
  readonly maxSourcesPerTenant?: number;
}

export function validateName(name: unknown): string {
  // eslint-disable-next-line no-control-regex
  if (typeof name !== "string" || name.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new ValidationError("name", "must be a non-empty string without control characters");
  }
  const trimmed = name.trim();
  if (trimmed.length > MAX_NAME_LENGTH) throw new ValidationError("name", `must be at most ${MAX_NAME_LENGTH} characters`);
  return trimmed;
}

export function validatePolicy(policy: ProjectPolicy | undefined): ProjectPolicy {
  // D9: the LLM choice is explicit, never defaulted here.
  if (typeof policy?.llmEnrichment !== "boolean") throw new ValidationError("policy.llmEnrichment", "must be an explicit true or false");
  for (const field of ["layer2Enabled", "layer4Enabled"] as const) {
    if (policy[field] !== undefined && typeof policy[field] !== "boolean") {
      throw new ValidationError(`policy.${field}`, "must be a boolean when present");
    }
  }
  return { llmEnrichment: policy.llmEnrichment, layer2Enabled: policy.layer2Enabled, layer4Enabled: policy.layer4Enabled };
}

export interface ContextFields {
  readonly scopes: readonly string[];
  readonly trustTier: ProjectTrustTier;
  readonly sensitivity: ProjectSensitivity;
}

function validateScopes(scopes: unknown): readonly string[] {
  const valid =
    Array.isArray(scopes) &&
    scopes.length > 0 &&
    scopes.length <= MAX_SCOPES &&
    scopes.every((s) => typeof s === "string" && s.trim().length > 0 && s.length <= MAX_SCOPE_LENGTH);
  if (!valid) throw new ValidationError("scopes", `must be 1-${MAX_SCOPES} non-empty strings`);
  return (scopes as string[]).map((s) => s.trim());
}

export function validateContextFields(input: Partial<ContextFields>, required: boolean): Partial<ContextFields> {
  const out: { scopes?: readonly string[]; trustTier?: ProjectTrustTier; sensitivity?: ProjectSensitivity } = {};
  if (input.scopes !== undefined || required) out.scopes = validateScopes(input.scopes);
  if (input.trustTier !== undefined || required) {
    if (!TRUST_TIERS.has(input.trustTier as number)) throw new ValidationError("trustTier", "must be 1, 2, or 3");
    out.trustTier = input.trustTier;
  }
  if (input.sensitivity !== undefined || required) {
    if (!SENSITIVITIES.has(input.sensitivity as string)) {
      throw new ValidationError("sensitivity", "must be one of public, internal, restricted, confidential");
    }
    out.sensitivity = input.sensitivity;
  }
  return out;
}

export function descriptorFor(deps: ProjectsDeps, source: unknown): SourceTypeDescriptor {
  const descriptor = typeof source === "string" ? deps.descriptors.get(source) : undefined;
  if (!descriptor) throw new ValidationError("source", "is not a known source type");
  return descriptor;
}

export async function takenKeysFor(deps: ProjectsDeps, tenantId: string, source: string): Promise<Set<string>> {
  const [stored, reserved] = await Promise.all([deps.store.listContainerKeys(tenantId, source), deps.reservedKeys.list(tenantId, source)]);
  return new Set([...stored, ...reserved]);
}

function lengthClass(value: unknown): string {
  const n = typeof value === "string" ? value.length : 0;
  if (n === 0) return "empty";
  if (n >= 256) return "long";
  return n >= 64 ? "medium" : "short";
}

/** Counts and logs a rejection: the field name and a length class of the path, never its content (plan Phase 2). */
export function recordRejection(deps: ProjectsDeps, error: ValidationError, config?: Readonly<Record<string, unknown>>): void {
  (deps.metrics ?? NOOP_METRICS).sourceRejected(error.reason);
  (deps.logger ?? NOOP_LOGGER).warn("project_source_rejected", {
    field: error.field,
    reason: error.reason,
    pathLength: lengthClass(config?.path),
  });
}

/** Validates one source through its descriptor. `taken` is extended so several sources in one request cannot collide. */
export async function buildSource(
  deps: ProjectsDeps,
  tenantId: string,
  input: SourceInput,
  taken: Map<string, Set<string>>,
): Promise<NewProjectSource> {
  try {
    const descriptor = descriptorFor(deps, input.source);
    const context = validateContextFields(input, true) as ContextFields;
    let keys = taken.get(input.source);
    if (!keys) {
      keys = await takenKeysFor(deps, tenantId, input.source);
      taken.set(input.source, keys);
    }
    const validated = await descriptor.validate(input.config ?? {}, { tenantId, takenKeys: keys });
    keys.add(validated.containerKey);
    const id = randomUUID();
    const sealedSecret = validated.secret ? await sealSecret(deps, tenantId, id, validated.secret) : undefined;
    return { id, source: input.source, containerKey: validated.containerKey, config: validated.config, ...(sealedSecret ? { sealedSecret } : {}), ...context };
  } catch (error) {
    if (error instanceof ValidationError) recordRejection(deps, error, input.config);
    throw error;
  }
}

/** Seals a credential bound to (tenant, source id, kind). No protector wired = the feature is off: reject, never store plaintext. */
export async function sealSecret(deps: ProjectsDeps, tenantId: string, sourceId: string, secret: { kind: SecretKind; value: string }) {
  if (!deps.secrets) throw new ValidationError("token", "pasted credentials are not enabled");
  return deps.secrets.seal(secret.value, { tenantId, recordId: sourceId, kind: secret.kind });
}

export async function assertWithinCeilings(deps: ProjectsDeps, tenantId: string, newProjects: number, newSources: number): Promise<void> {
  const counts = await deps.store.counts(tenantId);
  if (counts.projects + newProjects > (deps.maxProjectsPerTenant ?? DEFAULT_MAX_PROJECTS_PER_TENANT)) {
    throw new ValidationError("name", "this tenant has reached its project limit");
  }
  if (counts.sources + newSources > (deps.maxSourcesPerTenant ?? DEFAULT_MAX_SOURCES_PER_TENANT)) {
    throw new ValidationError("sources", "this tenant has reached its source limit");
  }
}
