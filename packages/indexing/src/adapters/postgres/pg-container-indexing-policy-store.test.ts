// Unit test (fake pg client, rule-testing rule 4: only the pool boundary is faked) for the atomic
// per-tenant policy cap in PgContainerIndexingPolicyStore.set (review pass 2 #5). The fake models
// pg_advisory_xact_lock as a per-tenant mutex released at COMMIT/ROLLBACK, and an in-memory policy table.
import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { ContainerPolicyLimitError } from "../../domain/container-indexing-policy.js";
import { PgContainerIndexingPolicyStore, RESOLVE_STATEMENT_TIMEOUT_MS } from "./pg-container-indexing-policy-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

function fakePool() {
  const policies = new Set<string>();
  const seen: string[] = [];
  const upserts: unknown[][] = [];
  let held = false;
  const waiters: Array<() => void> = [];
  const release = () => {
    held = false;
    waiters.shift()?.();
  };
  const acquire = async () => {
    while (held) await new Promise<void>((r) => waiters.push(r));
    held = true;
  };
  const connect = async () => {
    let locked = false;
    let pending: string[] = [];
    return {
      release: () => {},
      query: async (sql: string, params: unknown[] = []) => {
        // Yield so concurrent callers genuinely interleave without the lock.
        await new Promise((r) => setTimeout(r, 0));
        seen.push(sql);
        if (sql === "COMMIT" || sql === "ROLLBACK") {
          if (sql === "COMMIT") pending.forEach((k) => policies.add(k));
          pending = [];
          if (locked) release();
          locked = false;
          return { rows: [] };
        }
        if (sql.includes("pg_advisory_xact_lock")) {
          await acquire();
          locked = true;
          return { rows: [] };
        }
        if (sql.includes("SELECT 1 FROM container_indexing_policy")) {
          return { rows: policies.has(String(params[2])) ? [{}] : [] };
        }
        if (sql.includes("count(*)::int AS n FROM container_indexing_policy")) {
          return { rows: [{ n: policies.size }] };
        }
        if (sql.includes("INSERT INTO container_indexing_policy")) {
          pending.push(String(params[2]));
          upserts.push(params);
          return { rows: [{ source: "code", container_key: params[2], llm_enrichment: false, layer2_enabled: null, layer4_enabled: null, updated_at: new Date(0) }] };
        }
        if (sql.includes("SELECT llm_enrichment_default")) return { rows: [] };
        if (sql.includes("UPDATE documents")) return { rows: [{ n: 0 }] };
        return { rows: [] };
      },
    };
  };
  return { policies, upserts, seen, pools: { default: { connect } } as unknown as TenantPoolMap };
}

const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

describe("PgContainerIndexingPolicyStore.set per-tenant cap", () => {
  it("admits exactly one of several concurrent creations at cap-1 and throws the typed error for the rest", async () => {
    const { pools, policies } = fakePool();
    policies.add("a");
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { maxPoliciesPerTenant: 2 });

    const results = await Promise.allSettled(["b", "c", "d"].map((k) => store.set("t1", "code", k, { llmEnrichment: false })));

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(2);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(ContainerPolicyLimitError);
    expect(policies.size).toBe(2);
  });

  it("lets an existing policy be updated at the cap", async () => {
    const { pools, policies } = fakePool();
    policies.add("a");
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { maxPoliciesPerTenant: 1 });
    await expect(store.set("t1", "code", "a", { llmEnrichment: true })).resolves.toBeDefined();
  });
});

describe("PgContainerIndexingPolicyStore.set merge flags", () => {
  it("sends a provided-flag per field: undefined = not provided, null and booleans = provided", async () => {
    const { pools, upserts } = fakePool();
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver);
    await store.set("t1", "code", "a", { layer2Enabled: true, layer4Enabled: null });
    // [tenant, source, key, llm, l2, l4, llmProvided, l2Provided, l4Provided]
    expect(upserts[0]!.slice(3)).toEqual([null, true, null, false, true, true]);
  });

  it("does not count an all-null creation against the cap", async () => {
    const { pools, policies } = fakePool();
    policies.add("a");
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { maxPoliciesPerTenant: 1 });
    await expect(store.set("t1", "code", "new", { llmEnrichment: null })).resolves.toBeDefined();
    await expect(store.set("t1", "code", "new2", { llmEnrichment: false })).rejects.toBeInstanceOf(ContainerPolicyLimitError);
  });
});

describe("PgContainerIndexingPolicyStore.resolve statement_timeout (review pass 4 #9)", () => {
  it("sets a transaction-local statement_timeout below the 5 s race BEFORE the resolve statement", async () => {
    const { pools, seen } = fakePool();
    await new PgContainerIndexingPolicyStore(pools, tenantResolver).resolve({ tenantId: "t1", source: "slack", containerKey: "k" });
    const timeoutAt = seen.findIndex((q) => q.includes("set_config('statement_timeout'"));
    const resolveAt = seen.findIndex((q) => q.includes("FROM (SELECT 1) one"));
    expect(timeoutAt).toBeGreaterThanOrEqual(0);
    expect(timeoutAt).toBeLessThan(resolveAt);
    expect(RESOLVE_STATEMENT_TIMEOUT_MS).toBeLessThan(5000);
  });
});
