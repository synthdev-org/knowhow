import { describe, expect, it } from "vitest";

import { loadProjectsConfig } from "./projects.config.js";

describe("loadProjectsConfig", () => {
  it("defaults to off with a 30 s TTL", () => {
    expect(loadProjectsConfig({})).toEqual({ enabled: false, instanceCacheTtlMs: 30_000 });
  });

  it.each(["TRUE", "1", "yes", "true ", ""])("%j does not enable (only the literal \"true\" does)", (v) => {
    expect(loadProjectsConfig({ PROJECTS_ENABLED: v }).enabled).toBe(false);
  });

  it("enables on \"true\"", () => expect(loadProjectsConfig({ PROJECTS_ENABLED: "true" }).enabled).toBe(true));

  it("reads the TTL and rejects bad values at boot", () => {
    expect(loadProjectsConfig({ PROJECTS_INSTANCE_CACHE_TTL_MS: "5000" }).instanceCacheTtlMs).toBe(5000);
    expect(loadProjectsConfig({ PROJECTS_INSTANCE_CACHE_TTL_MS: "0" }).instanceCacheTtlMs).toBe(0);
    for (const bad of ["-1", "1.5", "abc"]) expect(() => loadProjectsConfig({ PROJECTS_INSTANCE_CACHE_TTL_MS: bad })).toThrow("PROJECTS_INSTANCE_CACHE_TTL_MS");
  });
});
