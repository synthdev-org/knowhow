// Unit tests for fact-context-defaults.ts (docs/plans/plan-phase-3.md
// "Fact-context default attachment"; the phase brief's testing requirement:
// "instance-default vs. container-override precedence").

import { describe, expect, it } from "vitest";
import type { ContextDefaults } from "@knowhow/indexing";

import { resolveContextDefaults } from "./fact-context-defaults.js";

const instanceDefaults: ContextDefaults = {
  scopes: ["global"],
  trustTier: 2,
  sensitivity: "internal",
};

describe("resolveContextDefaults", () => {
  it("falls back entirely to the instance defaults when the container has no override", () => {
    expect(resolveContextDefaults(instanceDefaults, {})).toEqual(instanceDefaults);
  });

  it("lets a container override only scopes, inheriting trustTier/sensitivity from the instance", () => {
    const result = resolveContextDefaults(instanceDefaults, { scopes: ["project:pricing"] });

    expect(result).toEqual({
      scopes: ["project:pricing"],
      trustTier: 2,
      sensitivity: "internal",
    });
  });

  it("lets a container override only trustTier", () => {
    const result = resolveContextDefaults(instanceDefaults, { trustTier: 1 });

    expect(result).toEqual({
      scopes: ["global"],
      trustTier: 1,
      sensitivity: "internal",
    });
  });

  it("lets a container override every field at once", () => {
    const result = resolveContextDefaults(instanceDefaults, {
      scopes: ["project:pricing"],
      trustTier: 1,
      sensitivity: "confidential",
    });

    expect(result).toEqual({
      scopes: ["project:pricing"],
      trustTier: 1,
      sensitivity: "confidential",
    });
  });

  it("does not mutate the instanceDefaults object", () => {
    const original = { ...instanceDefaults, scopes: [...instanceDefaults.scopes] };

    resolveContextDefaults(instanceDefaults, { scopes: ["project:pricing"] });

    expect(instanceDefaults).toEqual(original);
  });
});
