// Unit test (fake pg client, rule-testing rule 4: only the pool boundary is faked) for the atomic
// per-tenant policy cap in PgContainerIndexingPolicyStore.set (review pass 2 #5). The fake models
// pg_advisory_xact_lock as a per-tenant mutex released at COMMIT/ROLLBACK, and an in-memory policy table.
import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { ContainerPolicyLimitError } from "../../domain/container-indexing-policy.js";
import { PgContainerIndexingPolicyStore, RESOLVE_STATEMENT_TIMEOUT_MS } from "./pg-container-indexing-policy-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

function fakePool(containerRow?: { llm_enrichment: boolean | null }, failTenantDefaultBatch = false) {
  const policies = new Set<string>();
  const seen: string[] = [];
  const upserts: unknown[][] = [];
  const updates: Array<{ sql: string; params: unknown[] }> = [];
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
        if (sql.includes("UPDATE documents")) {
          if (failTenantDefaultBatch && params.length === 6) throw new Error("batch down");
          updates.push({ sql, params });
          return { rows: [{ n: 0 }] };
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
        if (containerRow && sql.includes("FROM container_indexing_policy") && sql.includes("SELECT source, container_key")) {
          return { rows: [{ source: "code", container_key: params[2], layer2_enabled: null, layer4_enabled: null, updated_at: new Date(0), ...containerRow }] };
        }
        if (sql.includes("SELECT llm_enrichment_default")) return { rows: [] };
        return { rows: [] };
      },
    };
  };
  return { policies, upserts, updates, seen, pools: { default: { connect } } as unknown as TenantPoolMap };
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

describe("PgContainerIndexingPolicyStore re-stamping honours the project tier (plan-project-onboarding.md Phase 4)", () => {
  const OFF = { llmEnrichment: false };
  const lookupOf = (project: { llmEnrichment: boolean } | null, off: Array<{ source: string; containerKey: string }> = [], on: Array<{ source: string; containerKey: string }> = []) => ({
    lookup: async () => project,
    llmOnContainers: async () => on,
    llmOffContainers: async () => off,
  });
  const flipsOn = (updates: Array<{ sql: string; params: unknown[] }>) =>
    updates.filter((u) => u.sql.includes("SET llm_enrichment = $4") && u.params[3] === true);
  const stampsOffContainer = (updates: Array<{ sql: string }>) => updates.filter((u) => /SET llm_enrichment = false\s+WHERE tenant_id = \$1 AND source/.test(u.sql));

  it("set(container on) under a project that is off stamps the container OFF and never flips it ON", async () => {
    const { pools, updates } = fakePool();
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: lookupOf(OFF) });
    await store.set("t1", "code", "k", { llmEnrichment: true });
    expect(stampsOffContainer(updates)).toHaveLength(1);
    expect(flipsOn(updates)).toEqual([]);
  });

  it("delete() under a project that is off does not re-stamp ON although the tenant default is on", async () => {
    const { pools, updates } = fakePool();
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: lookupOf(OFF) });
    await store.delete("t1", "code", "k");
    expect(flipsOn(updates)).toEqual([]);
    expect(stampsOffContainer(updates)).toHaveLength(1);
  });

  it("control: without a project the same delete() re-stamps ON (tenant default on)", async () => {
    const { pools, updates } = fakePool();
    await new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: lookupOf(null) }).delete("t1", "code", "k");
    expect(flipsOn(updates).length).toBeGreaterThan(0);
  });

  it("restamp() under a project that is off stamps OFF strictly in the tx and issues no ON batch", async () => {
    const { pools, updates, seen } = fakePool();
    await new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: lookupOf(OFF) }).restamp("t1", "code", "k");
    expect(stampsOffContainer(updates)).toHaveLength(1);
    expect(flipsOn(updates)).toEqual([]);
    expect(seen.indexOf("COMMIT")).toBeGreaterThan(seen.findIndex((q) => q.includes("SET llm_enrichment = false")));
  });

  it("restamp() under a project that is on re-stamps ON in batches; a container row of false narrows it OFF (D15)", async () => {
    const on = fakePool();
    await new PgContainerIndexingPolicyStore(on.pools, tenantResolver, { projectPolicy: lookupOf({ llmEnrichment: true }) }).restamp("t1", "code", "k");
    expect(flipsOn(on.updates).length).toBeGreaterThan(0);
    const narrowed = fakePool({ llm_enrichment: false });
    await new PgContainerIndexingPolicyStore(narrowed.pools, tenantResolver, { projectPolicy: lookupOf({ llmEnrichment: true }) }).restamp("t1", "code", "k");
    expect(stampsOffContainer(narrowed.updates)).toHaveLength(1);
    expect(flipsOn(narrowed.updates)).toEqual([]);
  });

  it("restamp() without a project falls back to the tenant default (on)", async () => {
    const { pools, updates } = fakePool();
    await new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: lookupOf(null) }).restamp("t1", "code", "k");
    expect(flipsOn(updates).length).toBeGreaterThan(0);
  });

  it("delete({restamp:false}) deletes the row and touches no document", async () => {
    const { pools, updates, seen } = fakePool();
    const r = await new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: lookupOf(OFF) }).delete("t1", "code", "k", { restamp: false });
    expect(r).toEqual({ stampsPending: false });
    expect(updates).toEqual([]);
    expect(seen.some((q) => q.includes("DELETE FROM container_indexing_policy"))).toBe(true);
  });

  it("a failing project lookup aborts restamp before any write", async () => {
    const { pools, seen } = fakePool();
    const failing = { lookup: async () => Promise.reject(new Error("projects down")), llmOnContainers: async () => [], llmOffContainers: async () => [] };
    await expect(new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: failing }).restamp("t1", "code", "k")).rejects.toThrow("projects down");
    expect(seen).toEqual([]);
  });

  it("a failing project lookup aborts set/delete/setTenantDefault(on) before any write", async () => {
    const { pools, seen } = fakePool();
    const failing = { lookup: async () => Promise.reject(new Error("projects down")), llmOnContainers: async () => [], llmOffContainers: async () => Promise.reject(new Error("projects down")) };
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: failing });
    await expect(store.set("t1", "code", "k", { llmEnrichment: true })).rejects.toThrow("projects down");
    await expect(store.delete("t1", "code", "k")).rejects.toThrow("projects down");
    await expect(store.setTenantDefault("t1", true)).rejects.toThrow("projects down");
    expect(seen).toEqual([]);
  });

  it("setTenantDefault(on) excludes the containers of LLM-off projects from the re-stamp", async () => {
    const { pools, updates } = fakePool();
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, {
      projectPolicy: lookupOf(null, [{ source: "code", containerKey: "a" }, { source: "code", containerKey: "b" }]),
    });
    await store.setTenantDefault("t1", true);
    const batch = updates.find((u) => u.sql.includes("unnest($4::text[], $5::text[])"))!;
    expect(batch.params.slice(3)).toEqual([["code", "code"], ["a", "b"], ["conventions", "agent-notes", "agent-beliefs"]]);
  });

  it("setTenantDefault(on) never re-stamps a derived source (conventions) back on", async () => {
    const { pools, updates } = fakePool();
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { projectPolicy: lookupOf(null, []) });
    await store.setTenantDefault("t1", true);
    const batch = updates.find((u) => u.sql.includes("d.source = ANY($6::text[])"))!;
    expect(batch.params[5]).toEqual(["conventions", "agent-notes", "agent-beliefs"]);
  });

  it("setTenantDefault(off) leaves the containers of LLM-on projects stamped on (the project wins over the default)", async () => {
    const { pools, updates } = fakePool();
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, {
      projectPolicy: lookupOf(null, [], [{ source: "code", containerKey: "a" }]),
    });
    await store.setTenantDefault("t1", false);
    const stamp = updates.find((u) => u.sql.includes("unnest($2::text[], $3::text[])"))!;
    expect(stamp.params).toEqual(["t1", ["code"], ["a"]]);
  });
});

describe("PgContainerIndexingPolicyStore onStampError (indexing_policy_stamp_errors_total)", () => {
  it("reports scope=container with the container for the log, and the write still succeeds", async () => {
    const { pools } = fakePool();
    const seen: Array<{ error: unknown; ctx: unknown }> = [];
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { onStampError: (error, ctx) => void seen.push({ error, ctx }) });
    store.stampBatch = async () => {
      throw new Error("boom");
    };
    const result = await store.restamp("t1", "code", "k");
    expect(result.stampsPending).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.ctx).toEqual({ scope: "container", tenantId: "t1", source: "code", containerKey: "k" });
  });

  it("reports scope=tenant_default when the tenant-default re-stamp stops", async () => {
    const { pools } = fakePool(undefined, true);
    const scopes: string[] = [];
    const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { onStampError: (_e, ctx) => void scopes.push(ctx.scope) });
    expect(await store.setTenantDefault("t1", true)).toEqual({ llmEnrichmentDefault: true, stampsPending: true });
    expect(scopes).toEqual(["tenant_default"]);
  });
});
