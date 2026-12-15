// Unit tests for the IndexingPolicy wrappers (rule-testing rule 4: only the
// ContainerIndexingPolicyAdmin port is faked).
import { describe, expect, it, vi } from "vitest";

import type { ContainerIndexingPolicyView } from "@knowhow/indexing";

import { ForbiddenError, ValidationError } from "../domain/errors.js";
import {
  DeleteContainerIndexingPolicy,
  GetIndexingPolicies,
  GetTenantIndexingDefault,
  SetContainerIndexingPolicy,
  SetTenantIndexingDefault,
} from "./indexing-policy.js";

const VIEW: ContainerIndexingPolicyView = {
  source: "code", containerKey: "chaptered", llmEnrichment: false, layer2Enabled: null, layer4Enabled: null, updatedAt: "2026-11-24T00:00:00.000Z",
};

function admin(overrides: Record<string, unknown> = {}) {
  return {
    get: vi.fn(async () => null as ContainerIndexingPolicyView | null),
    list: vi.fn(async () => [] as ContainerIndexingPolicyView[]),
    set: vi.fn(async () => ({ policy: VIEW, stampsPending: false })),
    delete: vi.fn(async () => ({ stampsPending: false })),
    getTenantDefault: vi.fn(async () => ({ llmEnrichmentDefault: true })),
    setTenantDefault: vi.fn(async (_t: string, v: boolean) => ({ llmEnrichmentDefault: v, stampsPending: false })),
    countUnstampedBySource: vi.fn(async () => ({}) as Record<string, number>),
    countStampedForContainers: vi.fn(async () => [] as Array<{ source: string; containerKey: string; documentCount: number }>),
    listStampedContainers: vi.fn(async () => ({ containers: [] as Array<{ source: string; containerKey: string; documentCount: number }>, truncated: false })),
    countStampedForContainer: vi.fn(async () => 0),
    ...overrides,
  };
}

const base = { actingUserId: "u1", tenantId: "t1" };

describe("GetIndexingPolicies", () => {
  it("lets a member read and attaches matchedDocumentCount (0 when nothing matched) plus unstamped counts", async () => {
    const a = admin({
      list: vi.fn(async () => [VIEW, { ...VIEW, containerKey: "typo" }]),
      countStampedForContainers: vi.fn(async () => [{ source: "code", containerKey: "chaptered", documentCount: 7 }]),
      listStampedContainers: vi.fn(async () => ({ containers: [{ source: "code", containerKey: "chaptered", documentCount: 1000 }], truncated: true })),
      countUnstampedBySource: vi.fn(async () => ({ code: 3 })),
    });
    const result = await new GetIndexingPolicies({ admin: a }).execute({ actingRole: "member", tenantId: "t1" });
    expect(result.policies.map((p) => p.matchedDocumentCount)).toEqual([7, 0]);
    expect(result.unstampedDocumentCounts).toMatchObject({ code: 3, slack: 0 });
    expect(a.list).toHaveBeenCalledWith("t1");
    // matchedDocumentCount is asked for ONLY the tenant's policy pairs; suggestions come from the capped list.
    expect(a.countStampedForContainers).toHaveBeenCalledWith("t1", [{ source: "code", containerKey: "chaptered" }, { source: "code", containerKey: "typo" }]);
    expect(result.stampedContainers).toEqual([{ source: "code", containerKey: "chaptered", documentCount: 1000 }]);
    expect(result.stampedContainersTruncated).toBe(true);
    // ONE grouped query, not one per source (review pass 2 #6).
    expect(a.countUnstampedBySource).toHaveBeenCalledTimes(1);
  });
});

describe("SetContainerIndexingPolicy", () => {
  it("is forbidden for a member and never touches the port", async () => {
    const a = admin();
    await expect(new SetContainerIndexingPolicy({ admin: a }).execute({ ...base, actingRole: "member", source: "code", containerKey: "x", llmEnrichment: false })).rejects.toBeInstanceOf(ForbiddenError);
    expect(a.set).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown source", { source: "nope", containerKey: "x", llmEnrichment: false }, "source"],
    ["blank key", { source: "code", containerKey: "   ", llmEnrichment: false }, "containerKey"],
    ["over-long key", { source: "code", containerKey: "k".repeat(513), llmEnrichment: false }, "containerKey"],
    ["no fields", { source: "code", containerKey: "x" }, "llmEnrichment"],
  ])("rejects %s with ValidationError", async (_n, input, field) => {
    const a = admin();
    const err = await new SetContainerIndexingPolicy({ admin: a }).execute({ ...base, actingRole: "admin", ...input }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).field).toBe(field);
    expect(a.set).not.toHaveBeenCalled();
  });

  it("maps the store's atomic per-tenant cap error to ValidationError and does not list rows itself", async () => {
    const limit = Object.assign(new Error("at most 1000 container policies per tenant"), { code: "CONTAINER_POLICY_LIMIT", limit: 1000 });
    const a = admin({ set: vi.fn(async () => { throw limit; }) });
    const err = await new SetContainerIndexingPolicy({ admin: a }).execute({ ...base, actingRole: "admin", source: "code", containerKey: "new", llmEnrichment: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).field).toBe("containerKey");
    expect(a.list).not.toHaveBeenCalled();
  });

  it("rethrows unrelated store errors unchanged", async () => {
    const boom = new Error("db down");
    const a = admin({ set: vi.fn(async () => { throw boom; }) });
    await expect(new SetContainerIndexingPolicy({ admin: a }).execute({ ...base, actingRole: "admin", source: "code", containerKey: "x", llmEnrichment: false })).rejects.toBe(boom);
  });

  it("trims the key, returns matchedDocumentCount and logs who/before/after", async () => {
    const auditLog = vi.fn();
    const a = admin({
      get: vi.fn(async () => ({ ...VIEW, llmEnrichment: true })),
      countStampedForContainer: vi.fn(async () => 4),
    });
    const result = await new SetContainerIndexingPolicy({ admin: a, auditLog }).execute({ ...base, actingRole: "admin", source: "code", containerKey: " chaptered ", llmEnrichment: false });
    expect(a.set).toHaveBeenCalledWith("t1", "code", "chaptered", { llmEnrichment: false, layer2Enabled: undefined, layer4Enabled: undefined });
    expect(result.policy?.matchedDocumentCount).toBe(4);
    // Filtered count for ONE container, never the grouped full scan (review pass 3 #9).
    expect(a.countStampedForContainer).toHaveBeenCalledWith("t1", "code", "chaptered");
    expect(a.countStampedForContainers).not.toHaveBeenCalled();
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: "set", userId: "u1", tenantId: "t1", source: "code", containerKey: "chaptered",
      before: { llmEnrichment: true, layer2Enabled: null, layer4Enabled: null },
      after: { llmEnrichment: false, layer2Enabled: null, layer4Enabled: null },
    }));
  });
});

describe("SetContainerIndexingPolicy merge/clear semantics", () => {
  it("passes undefined (keep) and null (clear) through to the port distinctly", async () => {
    const a = admin();
    await new SetContainerIndexingPolicy({ admin: a }).execute({ ...base, actingRole: "admin", source: "code", containerKey: "x", layer2Enabled: true, layer4Enabled: null });
    expect(a.set).toHaveBeenCalledWith("t1", "code", "x", { llmEnrichment: undefined, layer2Enabled: true, layer4Enabled: null });
  });

  it("accepts an explicit-null-only body, and returns policy null (skipping the count) when the store deleted the all-NULL row", async () => {
    const a = admin({ set: vi.fn(async () => ({ policy: null, stampsPending: true })) });
    const result = await new SetContainerIndexingPolicy({ admin: a }).execute({ ...base, actingRole: "admin", source: "code", containerKey: "x", llmEnrichment: null });
    expect(result).toEqual({ policy: null, stampsPending: true });
    expect(a.countStampedForContainer).not.toHaveBeenCalled();
  });
});

describe("DeleteContainerIndexingPolicy", () => {
  it("is forbidden for a member", async () => {
    await expect(new DeleteContainerIndexingPolicy({ admin: admin() }).execute({ ...base, actingRole: "member", source: "code", containerKey: "x" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("rejects an unknown source, then deletes and logs the before state", async () => {
    const auditLog = vi.fn();
    const a = admin({ get: vi.fn(async () => VIEW) });
    const useCase = new DeleteContainerIndexingPolicy({ admin: a, auditLog });
    await expect(useCase.execute({ ...base, actingRole: "admin", source: "bad", containerKey: "x" })).rejects.toBeInstanceOf(ValidationError);
    await useCase.execute({ ...base, actingRole: "admin", source: "code", containerKey: "chaptered" });
    expect(a.delete).toHaveBeenCalledWith("t1", "code", "chaptered");
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "delete", after: null, before: expect.objectContaining({ llmEnrichment: false }) }));
  });
});

describe("tenant default wrappers", () => {
  it("lets a member read the default but not set it", async () => {
    const a = admin();
    await expect(new GetTenantIndexingDefault({ admin: a }).execute({ actingRole: "member", tenantId: "t1" })).resolves.toEqual({ llmEnrichmentDefault: true });
    await expect(new SetTenantIndexingDefault({ admin: a }).execute({ ...base, actingRole: "member", llmEnrichmentDefault: false })).rejects.toBeInstanceOf(ForbiddenError);
    expect(a.setTenantDefault).not.toHaveBeenCalled();
  });

  it("sets the default for an admin and logs before/after", async () => {
    const auditLog = vi.fn();
    const result = await new SetTenantIndexingDefault({ admin: admin(), auditLog }).execute({ ...base, actingRole: "admin", llmEnrichmentDefault: false });
    expect(result).toEqual({ llmEnrichmentDefault: false, stampsPending: false });
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "set-tenant-default", before: { llmEnrichmentDefault: true }, after: { llmEnrichmentDefault: false } }));
  });
});
