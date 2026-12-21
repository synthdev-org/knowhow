import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { findTemplate, type ClaimTemplate } from "./module.js";
import { MEASURE_MODULES } from "./registry.js";

/** Files in this directory that are infrastructure, not measure modules. */
const NOT_MODULES = new Set(["shared", "repo-view", "module", "registry", "test-context"]);

/** Module files (`<id>.ts`, not tests, not infrastructure) whose id is not in the registry. */
function unregistered(fileNames: readonly string[], registeredIds: readonly string[]): string[] {
  return fileNames
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => f.slice(0, -3))
    .filter((id) => !NOT_MODULES.has(id) && !registeredIds.includes(id))
    .sort();
}

describe("the measure-module registry", () => {
  it("lists every module file in this directory (a module that exists but is not registered would silently never run)", () => {
    expect(unregistered(readdirSync(new URL(".", import.meta.url)), MEASURE_MODULES.map((m) => m.id))).toEqual([]);
  });

  it("the completeness check itself fails for an unregistered module file", () => {
    expect(unregistered(["roles.ts", "roles.test.ts", "shared.ts", "naming.ts", "registry.ts"], ["roles"])).toEqual(["naming"]);
    expect(unregistered(["roles.ts", "naming.ts"], ["naming", "roles"])).toEqual([]);
  });

  it("registers modules in sorted, unique id order, and only as experimental until the gate flips them", () => {
    const ids = MEASURE_MODULES.map((m) => m.id);
    expect(ids).toEqual([...new Set(ids)].sort());
    expect(MEASURE_MODULES.filter((m) => m.status !== "experimental")).toEqual([]);
  });
});

describe("findTemplate", () => {
  const t = (match: string | RegExp, kind: string): ClaimTemplate => ({ match, kind, title: kind, subject: "s", rest: "r", exampleKind: "satisfying", nonDiscoverable: false });
  const templates = [t(/^roles:in:(.+)$/, "pattern-kind"), t("roles:in:domain", "exact-kind"), t(/^other:(.*)$/, "other-kind")];

  it.each<[string, string | undefined, string]>([
    ["an exact id beats an earlier pattern", "roles:in:domain", ""],
    ["a pattern captures its tail", "roles:in:adapters", "adapters"],
    ["a pattern with an empty capture gives an empty tail", "other:", ""],
    ["an unknown id has no template", undefined, ""],
  ])("%s", (_n, id, tail) => {
    const id2 = id ?? "unknown:thing";
    const hit = findTemplate(templates, id2);
    if (id === undefined) expect(hit).toBeUndefined();
    else expect(hit?.tail).toBe(tail);
    if (id === "roles:in:domain") expect(hit?.template.kind).toBe("exact-kind");
  });

  it("does not let a global or sticky flag make a match stateful", () => {
    const stateful = [t(/^x:(.+)$/g, "k")];
    expect([findTemplate(stateful, "x:a")?.tail, findTemplate(stateful, "x:a")?.tail]).toEqual(["a", "a"]);
  });
});
