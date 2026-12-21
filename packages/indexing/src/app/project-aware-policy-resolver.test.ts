import { describe, expect, it, vi } from "vitest";

import { resolveEffectivePolicy, sourcePolicyDefault } from "../domain/container-indexing-policy.js";
import type { ContainerIndexingPolicyResolver, ProjectPolicyLookup } from "../domain/ports.js";
import { ProjectAwarePolicyResolver } from "./project-aware-policy-resolver.js";
import { resolveIndexingPolicy } from "./resolve-indexing-policy.js";

type Req = Parameters<ContainerIndexingPolicyResolver["resolve"]>[0];

/** A real resolver over fixed tenant/container layers, so the whole four-tier chain is exercised, not mocked. */
function baseWith(layers: { container?: { llmEnrichment?: boolean }; tenantLlm?: boolean }) {
  const resolve = vi.fn(async (req: Req) =>
    resolveEffectivePolicy({
      project: req.project,
      container: layers.container,
      tenant: { llmEnrichment: layers.tenantLlm },
      sourceDefault: sourcePolicyDefault(req.source, req.language),
    }),
  );
  return { resolve } satisfies ContainerIndexingPolicyResolver;
}

const req: Req = { tenantId: "t", source: "code", containerKey: "repo-a", language: null };
const resolverOver = (lookup: ProjectPolicyLookup["lookup"], base: ContainerIndexingPolicyResolver, onLookupFailure?: () => void) =>
  new ProjectAwarePolicyResolver({ base, lookup: { lookup, llmOnContainers: async () => [], llmOffContainers: async () => [] }, projectSources: new Set(["code"]), onLookupFailure });

describe("ProjectAwarePolicyResolver", () => {
  it("passes the project's policy to the base so the project tier decides (llm off beats a tenant default on)", async () => {
    const base = baseWith({ tenantLlm: true });
    const policy = await resolverOver(async () => ({ llmEnrichment: false }), base).resolve(req);
    expect(policy.llmEnrichment).toBe(false);
    expect(policy.resolvedFrom.llmEnrichment).toBe("project");
    expect(base.resolve).toHaveBeenCalledWith({ ...req, project: { llmEnrichment: false } });
  });

  it("narrow-only: a stale container 'on' row under a project 'off' stays off", async () => {
    const policy = await resolverOver(async () => ({ llmEnrichment: false }), baseWith({ container: { llmEnrichment: true } })).resolve(req);
    expect(policy.llmEnrichment).toBe(false);
  });

  it("narrow-only: a container 'off' under a project 'on' is off", async () => {
    const policy = await resolverOver(async () => ({ llmEnrichment: true }), baseWith({ container: { llmEnrichment: false } })).resolve(req);
    expect(policy.llmEnrichment).toBe(false);
    expect(policy.resolvedFrom.llmEnrichment).toBe("container");
  });

  it("no project -> falls through to the tenant default, container rows keep plain override semantics", async () => {
    const base = baseWith({ tenantLlm: false, container: { llmEnrichment: true } });
    const policy = await resolverOver(async () => null, base).resolve(req);
    expect(policy.llmEnrichment).toBe(true);
    expect(base.resolve).toHaveBeenCalledWith(req);
    expect((await resolverOver(async () => null, baseWith({ tenantLlm: false })).resolve(req)).llmEnrichment).toBe(false);
  });

  it("does not look up a key-less document or a source no project can own", async () => {
    const lookup = vi.fn(async () => ({ llmEnrichment: false }));
    const resolver = resolverOver(lookup, baseWith({}));
    await resolver.resolve({ ...req, containerKey: undefined });
    await resolver.resolve({ ...req, containerKey: "   " });
    await resolver.resolve({ ...req, source: "confluence" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("looks the container up by its normalised key", async () => {
    const lookup = vi.fn(async () => null);
    await resolverOver(lookup, baseWith({})).resolve({ ...req, containerKey: "  repo-a " });
    expect(lookup).toHaveBeenCalledWith("t", "code", "repo-a");
  });

  it("a failing lookup rethrows (never falls back to the default) and is counted", async () => {
    const base = baseWith({ tenantLlm: true });
    const onLookupFailure = vi.fn();
    const resolver = resolverOver(async () => Promise.reject(new Error("projects db down")), base, onLookupFailure);
    await expect(resolver.resolve(req)).rejects.toThrow("projects db down");
    expect(base.resolve).not.toHaveBeenCalled();
    expect(onLookupFailure).toHaveBeenCalledTimes(1);
  });

  it("a throwing failure counter does not change the outcome", async () => {
    const resolver = resolverOver(async () => Promise.reject(new Error("down")), baseWith({}), () => {
      throw new Error("meter broke");
    });
    await expect(resolver.resolve(req)).rejects.toThrow("down");
  });

  it("through resolveIndexingPolicy a failing lookup yields the all-LLM-off policy, flagged unresolved", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolver = resolverOver(async () => Promise.reject(new Error("down")), baseWith({ tenantLlm: true }));
    const { policy, unresolved } = await resolveIndexingPolicy(resolver, { tenantId: "t", source: "code", containerKey: "repo-a", language: null, documentId: "d" });
    error.mockRestore();
    expect(unresolved).toBe(true);
    expect(policy).toMatchObject({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
  });

  it("a failing lookup for a source no project can own does not matter (nothing is looked up)", async () => {
    const resolver = resolverOver(async () => Promise.reject(new Error("down")), baseWith({ tenantLlm: true }));
    expect((await resolver.resolve({ ...req, source: "confluence" })).llmEnrichment).toBe(true);
  });
});
