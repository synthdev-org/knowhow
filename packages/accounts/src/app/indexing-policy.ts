// accounts/app's thin authorize-then-delegate wrappers around indexing/'s
// ContainerIndexingPolicyAdmin port (docs/plans/plan-container-indexing-policy.md
// Phase 4): `read IndexingPolicy` for both roles, `manage IndexingPolicy`
// admin-only. They validate (source, containerKey, per-tenant row cap) before
// any port call, never take a caller-supplied tenant, and every write emits one
// structured audit-style log line (who/tenant/source/containerKey/before/after —
// a log line, not an audit capability; spec-licensing.md records none exists).
import type { ContainerIndexingPolicyAdmin, ContainerIndexingPolicyInput, ContainerIndexingPolicyView } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { ValidationError } from "../domain/errors.js";
import { MAX_CONTAINER_KEY_LENGTH } from "../domain/indexing-policy-limits.js";
import type { Role } from "../domain/role.js";

/** Same set indexing/'s dedup.ts treats as known (`documents.source` itself is unconstrained). */
export const INDEXING_POLICY_SOURCES: readonly string[] = ["confluence", "github", "slack", "code", "webhook", "notion"];
export { MAX_CONTAINER_KEY_LENGTH };

export type IndexingPolicyAuditLog = (entry: Record<string, unknown>) => void;
// eslint-disable-next-line no-console
const defaultAuditLog: IndexingPolicyAuditLog = (entry) => console.log("accounts: indexing policy write", JSON.stringify(entry));

function validateSource(source: string): void {
  if (!INDEXING_POLICY_SOURCES.includes(source)) {
    throw new ValidationError("source", `must be one of ${INDEXING_POLICY_SOURCES.join(", ")}`);
  }
}

/** Trimmed, non-empty, length-capped — the exact key stored (A10). */
export function normalizeIndexingPolicyContainerKey(containerKey: string): string {
  const key = containerKey.trim();
  if (key === "" || key.length > MAX_CONTAINER_KEY_LENGTH) {
    throw new ValidationError("containerKey", `must be 1-${MAX_CONTAINER_KEY_LENGTH} characters after trimming`);
  }
  return key;
}

// Duck-typed (accounts only type-imports indexing/): indexing's ContainerPolicyLimitError.
function isPolicyLimitError(error: unknown): error is Error {
  return error instanceof Error && (error as { code?: unknown }).code === "CONTAINER_POLICY_LIMIT";
}

type PolicyRow = ContainerIndexingPolicyView & { matchedDocumentCount: number };

export interface GetIndexingPoliciesResult {
  policies: PolicyRow[];
  /** Distinct stamped (source, containerKey), capped (see `stampedContainersTruncated`); `documentCount` is a lower bound (capped at 1000). Key suggestions + "source has stamped documents" check. */
  stampedContainers: Array<{ source: string; containerKey: string; documentCount: number }>;
  /** True when more stamped containers exist than are listed. */
  stampedContainersTruncated: boolean;
  unstampedDocumentCounts: Record<string, number>;
}

export class GetIndexingPolicies {
  constructor(private readonly deps: { admin: Pick<ContainerIndexingPolicyAdmin, "list" | "countStampedForContainers" | "listStampedContainers" | "countUnstampedBySource"> }) {}

  async execute(input: { actingRole: Role; tenantId: string }): Promise<GetIndexingPoliciesResult> {
    assertCan(defineAbilityFor(input.actingRole), "read", "IndexingPolicy");
    const { admin } = this.deps;
    const list = await admin.list(input.tenantId);
    // Counts are bounded: exact only for this tenant's policy pairs, a capped list for suggestions.
    const [policyCounts, stamped, counts] = await Promise.all([
      admin.countStampedForContainers(input.tenantId, list.map((p) => ({ source: p.source, containerKey: p.containerKey }))),
      admin.listStampedContainers(input.tenantId),
      admin.countUnstampedBySource(input.tenantId),
    ]);
    const matched = new Map(policyCounts.map((c) => [`${c.source}\u0000${c.containerKey}`, c.documentCount]));
    return {
      policies: list.map((p) => ({ ...p, matchedDocumentCount: matched.get(`${p.source}\u0000${p.containerKey}`) ?? 0 })),
      stampedContainers: stamped.containers,
      stampedContainersTruncated: stamped.truncated,
      unstampedDocumentCounts: Object.fromEntries(INDEXING_POLICY_SOURCES.map((s) => [s, counts[s] ?? 0])),
    };
  }
}

/** MERGE semantics (review pass 3 #1): a field left `undefined` keeps its stored value, `null` clears it to inherit. */
export interface SetContainerIndexingPolicyInput extends ContainerIndexingPolicyInput {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
  source: string;
  containerKey: string;
}

export class SetContainerIndexingPolicy {
  constructor(
    private readonly deps: { admin: Pick<ContainerIndexingPolicyAdmin, "get" | "set" | "countStampedForContainer">; auditLog?: IndexingPolicyAuditLog },
  ) {}

  async execute(input: SetContainerIndexingPolicyInput): Promise<{ policy: PolicyRow | null; stampsPending: boolean }> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "IndexingPolicy");
    validateSource(input.source);
    const containerKey = normalizeIndexingPolicyContainerKey(input.containerKey);
    if (input.llmEnrichment === undefined && input.layer2Enabled === undefined && input.layer4Enabled === undefined) {
      throw new ValidationError("llmEnrichment", "at least one of llmEnrichment/layer2Enabled/layer4Enabled must be provided");
    }
    const { admin } = this.deps;
    const before = await admin.get(input.tenantId, input.source, containerKey);
    // The per-tenant cap is enforced atomically inside the store's set() (review pass 2 #5).
    const { policy, stampsPending } = await admin
      .set(input.tenantId, input.source, containerKey, {
        llmEnrichment: input.llmEnrichment,
        layer2Enabled: input.layer2Enabled,
        layer4Enabled: input.layer4Enabled,
      })
      .catch((error: unknown) => {
        if (isPolicyLimitError(error)) {
          throw new ValidationError("containerKey", error.message);
        }
        throw error;
      });
    (this.deps.auditLog ?? defaultAuditLog)({
      action: "set", userId: input.actingUserId, tenantId: input.tenantId, source: input.source, containerKey, before: fields(before), after: fields(policy),
    });
    // `null` = the merge left every override NULL, so the store deleted the row (nothing to show).
    if (policy === null) {
      return { policy: null, stampsPending };
    }
    const matchedDocumentCount = await admin.countStampedForContainer(input.tenantId, policy.source, policy.containerKey);
    return { policy: { ...policy, matchedDocumentCount }, stampsPending };
  }
}

export class DeleteContainerIndexingPolicy {
  constructor(private readonly deps: { admin: Pick<ContainerIndexingPolicyAdmin, "get" | "delete">; auditLog?: IndexingPolicyAuditLog }) {}

  async execute(input: { actingRole: Role; actingUserId: string; tenantId: string; source: string; containerKey: string }): Promise<{ stampsPending: boolean }> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "IndexingPolicy");
    validateSource(input.source);
    const containerKey = normalizeIndexingPolicyContainerKey(input.containerKey);
    const before = await this.deps.admin.get(input.tenantId, input.source, containerKey);
    const result = await this.deps.admin.delete(input.tenantId, input.source, containerKey);
    (this.deps.auditLog ?? defaultAuditLog)({
      action: "delete", userId: input.actingUserId, tenantId: input.tenantId, source: input.source, containerKey, before: fields(before), after: null,
    });
    return result;
  }
}

export class GetTenantIndexingDefault {
  constructor(private readonly deps: { admin: Pick<ContainerIndexingPolicyAdmin, "getTenantDefault"> }) {}

  async execute(input: { actingRole: Role; tenantId: string }): Promise<{ llmEnrichmentDefault: boolean }> {
    assertCan(defineAbilityFor(input.actingRole), "read", "IndexingPolicy");
    return await this.deps.admin.getTenantDefault(input.tenantId);
  }
}

export class SetTenantIndexingDefault {
  constructor(private readonly deps: { admin: Pick<ContainerIndexingPolicyAdmin, "getTenantDefault" | "setTenantDefault">; auditLog?: IndexingPolicyAuditLog }) {}

  async execute(input: { actingRole: Role; actingUserId: string; tenantId: string; llmEnrichmentDefault: boolean }): Promise<{ llmEnrichmentDefault: boolean; stampsPending: boolean }> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "IndexingPolicy");
    const before = await this.deps.admin.getTenantDefault(input.tenantId);
    const after = await this.deps.admin.setTenantDefault(input.tenantId, input.llmEnrichmentDefault);
    (this.deps.auditLog ?? defaultAuditLog)({
      action: "set-tenant-default", userId: input.actingUserId, tenantId: input.tenantId, before, after: { llmEnrichmentDefault: after.llmEnrichmentDefault },
    });
    return after;
  }
}

function fields(p: ContainerIndexingPolicyView | null): Pick<ContainerIndexingPolicyView, "llmEnrichment" | "layer2Enabled" | "layer4Enabled"> | null {
  return p && { llmEnrichment: p.llmEnrichment, layer2Enabled: p.layer2Enabled, layer4Enabled: p.layer4Enabled };
}
