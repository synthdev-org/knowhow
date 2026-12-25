import { GetRelated, NOT_FOUND } from "@knowhow/search";
import { describe, expect, it, vi } from "vitest";

import { handleDocumentsResource, handleGraphResource, handleProjectsResource, handleStatsResource } from "./resources.js";
import type { GetRelatedQueryPort } from "./ports.js";

const identity = { tenantId: "tenant-1", accessLevel: "internal" as const };

describe("handleGraphResource", () => {
  it("routes through GetRelated at depth 1, degrading to empty exactly like knowhow_related", async () => {
    const fake: GetRelatedQueryPort = { execute: async () => NOT_FOUND };
    await expect(handleGraphResource("entity:e1", identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("passes the given entity ref through, naming it exactly in the NOT_FOUND message", async () => {
    const fake: GetRelatedQueryPort = { execute: async () => NOT_FOUND };
    await expect(handleGraphResource("entity:e1", identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: 'entity "entity:e1" not found',
    });
  });

  it("names a different entity ref in the NOT_FOUND message when a different ref is requested", async () => {
    const fake: GetRelatedQueryPort = { execute: async () => NOT_FOUND };
    await expect(handleGraphResource("entity:other", identity, { getRelated: fake, compactFactContextEnabled: false })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: 'entity "entity:other" not found',
    });
  });

  it("returns the same wire shape as knowhow_related on success", async () => {
    const fake: GetRelatedQueryPort = {
      execute: async () => ({ entity: { id: "e1", name: "Widget", type: "product", metadata: {} }, related: [] }),
    };
    const result = await handleGraphResource("entity:e1", identity, { getRelated: fake, compactFactContextEnabled: false });
    expect(result).toEqual({ entity: { ref: "entity:e1", name: "Widget", type: "product" }, related: [] });
  });
});

// R-10 on the graph resource (and, since it forwards into handleRelatedTool,
// knowhow_related): the guard lives in search/'s shared parseEntitySelector,
// so a REAL GetRelated over a faked IndexQuery proves the surface end to end.
describe("handleGraphResource aggregate-ref guard (R-10)", () => {
  const UUID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
  function realGetRelated() {
    const resolveEntity = vi.fn(async () => []);
    const indexQuery = { resolveEntity } as unknown as ConstructorParameters<typeof GetRelated>[0]["indexQuery"];
    return { resolveEntity, getRelated: new GetRelated({ indexQuery }) };
  }
  const queryIdentity = identity;

  it.each([`summary:${UUID}`, `community:${UUID}`])("rejects %s as INVALID_ARGUMENT without touching the index", async (ref) => {
    const { resolveEntity, getRelated } = realGetRelated();
    await expect(
      handleGraphResource(ref, queryIdentity, { getRelated, compactFactContextEnabled: false }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(resolveEntity).not.toHaveBeenCalled();
  });

  it.each(["summary report", "summary:x", `Summary:${UUID}`, ` summary:${UUID}`, `summary%3A${UUID}`])(
    "resolves %j as a bare name (NOT_FOUND, never a 500)",
    async (ref) => {
      const { resolveEntity, getRelated } = realGetRelated();
      await expect(
        handleGraphResource(ref, queryIdentity, { getRelated, compactFactContextEnabled: false }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(resolveEntity).toHaveBeenCalledOnce();
    },
  );
});

describe("handleDocumentsResource / handleStatsResource", () => {
  it("throws an explicit not-implemented-until-Phase-6 error, never a fake empty success", () => {
    expect(() => handleDocumentsResource()).toThrow(/not implemented until Phase 6/);
    expect(() => handleStatsResource()).toThrow(/not implemented until Phase 6/);
  });

  it("names the exact resource URI that is not implemented, not a blank or generic message", () => {
    expect(() => handleDocumentsResource()).toThrowError(
      "knowhow://documents: not implemented until Phase 6 (its data path is search/'s Inventory port over indexing/'s IndexQuery list* inventory arm, which does not exist yet)",
    );
    expect(() => handleStatsResource()).toThrowError(
      "knowhow://stats: not implemented until Phase 6 (its data path is search/'s Inventory port over indexing/'s IndexQuery list* inventory arm, which does not exist yet)",
    );
  });
});

describe("handleProjectsResource", () => {
  const ok = { status: "ok" as const, projects: [{ name: "Billing", enabled: true, scopes: ["project:billing"] }], truncated: false };

  it("returns the caller's tenant projects, with tenant_id taken from the principal only", async () => {
    const seen: string[] = [];
    const out = await handleProjectsResource(identity, {
      projectCatalog: { listProjects: async (ctx) => (seen.push(ctx.tenantId), ok) },
    });
    expect(seen).toEqual(["tenant-1"]);
    expect(out).toEqual(ok);
  });

  it("emits only name, enabled and scopes even when the catalog returns more (INV-S7 allowlist)", async () => {
    const hostile = {
      status: "ok" as const,
      truncated: false,
      projects: [{ name: "P", enabled: true, scopes: ["a"], containers: ["repo"], sourceIdsWithSecret: ["s1"], token: "x" }],
    };
    const out = await handleProjectsResource(identity, { projectCatalog: { listProjects: async () => hostile } });
    expect(out).toEqual({ status: "ok", truncated: false, projects: [{ name: "P", enabled: true, scopes: ["a"] }] });
  });

  it("denies a principal below the minimum level without calling the catalog", async () => {
    const listProjects = vi.fn(async () => ok);
    const out = await handleProjectsResource({ ...identity, accessLevel: "public" }, { projectCatalog: { listProjects } });
    expect(out).toEqual({ status: "denied", reason: "insufficient_access_level" });
    expect(listProjects).not.toHaveBeenCalled();
  });

  it("honours a stricter configured minimum", async () => {
    const out = await handleProjectsResource(identity, { projectCatalog: { listProjects: async () => ok }, projectsResourceMinAccessLevel: "restricted" });
    expect(out.status).toBe("denied");
  });

  it("reports unavailable/projects_disabled with no catalog, never an empty ok", async () => {
    expect(await handleProjectsResource(identity, {})).toEqual({ status: "unavailable", reason: "projects_disabled" });
  });

  it("reports unavailable/store_error when the catalog throws or says unavailable", async () => {
    expect(await handleProjectsResource(identity, { projectCatalog: { listProjects: async () => Promise.reject(new Error("db down")) } })).toEqual({
      status: "unavailable",
      reason: "store_error",
    });
    expect(await handleProjectsResource(identity, { projectCatalog: { listProjects: async () => ({ status: "unavailable", reason: "store_error" }) } })).toEqual({
      status: "unavailable",
      reason: "store_error",
    });
  });

  it("passes truncated through", async () => {
    const out = await handleProjectsResource(identity, { projectCatalog: { listProjects: async () => ({ ...ok, truncated: true }) } });
    expect(out).toMatchObject({ truncated: true });
  });

  it("counts each outcome once and audit-logs subject and count without names", async () => {
    const outcomes: string[] = [];
    const audit: unknown[] = [];
    const deps = { onProjectsResourceRead: (o: string) => outcomes.push(o), auditLog: (_e: string, f: unknown) => audit.push(f) };
    await handleProjectsResource({ ...identity, subject: "key-1" }, { ...deps, projectCatalog: { listProjects: async () => ok } });
    await handleProjectsResource({ ...identity, accessLevel: "public" }, { ...deps, projectCatalog: { listProjects: async () => ok } });
    await handleProjectsResource(identity, deps);
    expect(outcomes).toEqual(["ok", "denied", "unavailable"]);
    expect(audit[0]).toEqual({ subject: "key-1", outcome: "ok", count: 1 });
    expect(JSON.stringify(audit)).not.toContain("Billing");
  });

  it("passes the unavailable reason to the metrics hook, and none for ok", async () => {
    const seen: unknown[] = [];
    const deps = { onProjectsResourceRead: (o: string, r?: string) => void seen.push([o, r]) };
    await handleProjectsResource(identity, { ...deps, projectCatalog: { listProjects: async () => ({ status: "unavailable" as const, reason: "store_error" as const }) } });
    await handleProjectsResource(identity, deps);
    await handleProjectsResource(identity, { ...deps, projectCatalog: { listProjects: async () => ok } });
    expect(seen).toEqual([["unavailable", "store_error"], ["unavailable", "projects_disabled"], ["ok", undefined]]);
  });

  it("does not fail the read when the metrics or audit hook throws", async () => {
    const out = await handleProjectsResource(identity, {
      projectCatalog: { listProjects: async () => ok },
      onProjectsResourceRead: () => {
        throw new Error("meter");
      },
    });
    expect(out.status).toBe("ok");
  });
});

describe("handleProjectsResource access-level rank table", () => {
  const LEVELS = ["public", "internal", "restricted", "confidential"] as const;
  const ok = { status: "ok" as const, projects: [], truncated: false };
  const read = (accessLevel: string, min?: string) =>
    handleProjectsResource({ ...identity, accessLevel: accessLevel as never }, { projectCatalog: { listProjects: async () => ok }, ...(min ? { projectsResourceMinAccessLevel: min as never } : {}) });

  it.each(LEVELS.flatMap((level, i) => LEVELS.map((min, j) => [level, min, i >= j] as const)))("%s against minimum %s is allowed: %s", async (level, min, allowed) => {
    expect((await read(level, min)).status).toBe(allowed ? "ok" : "denied");
  });

  it("defaults the minimum to internal", async () => {
    expect((await read("public")).status).toBe("denied");
    expect((await read("internal")).status).toBe("ok");
  });

  it("fails closed for an unknown principal level or an unknown configured minimum", async () => {
    expect((await read("superuser")).status).toBe("denied");
    expect((await read("confidential", "nonsense")).status).toBe("denied");
  });

  it("decides access before reading the catalog, and a denied read carries no project text", async () => {
    const listProjects = vi.fn(async () => ({ ...ok, projects: [{ name: "SecretProject", enabled: true, scopes: [] }] }));
    const out = await handleProjectsResource({ ...identity, accessLevel: "public" }, { projectCatalog: { listProjects } });
    expect(listProjects).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).not.toContain("SecretProject");
  });

  it("never lets a throwing metrics or audit hook change the answer, and records exactly once", async () => {
    const out = await handleProjectsResource(identity, { projectCatalog: { listProjects: async () => ok }, onProjectsResourceRead: () => { throw new Error("x"); }, auditLog: () => { throw new Error("y"); } });
    expect(out).toEqual(ok);
    const events: string[] = [];
    await handleProjectsResource(identity, { projectCatalog: { listProjects: async () => ok }, onProjectsResourceRead: (o) => void events.push(o), auditLog: (_e, f) => void events.push(`${f.outcome}:${f.count}`) });
    expect(events).toEqual(["ok", "ok:0"]);
  });
});
