// TEST-ONLY helpers shared by the Phase 2 rule tests: a synthetic workspace repository and a RuleUnit builder. Not exported from the barrel.
import type { RepoFile, RuleUnit } from "../dtos.js";
import { ruleIdOf } from "./normalise.js";

export const file = (path: string, content: string): RepoFile => ({ path, language: /\.tsx?$/.test(path) ? "typescript" : "other", content });

export function unit(o: Partial<RuleUnit> & { text: string }): RuleUnit {
  const base: RuleUnit = {
    ruleId: "",
    path: "CONTRIBUTING.md",
    startLine: 1,
    endLine: 1,
    sourceClass: "contributor-doc",
    unitKind: "sentence",
    modal: "must",
    enforcement: "documented",
    gateLinks: [],
    evidence: [],
    alsoIn: [],
    headingPath: "",
    ...o,
  };
  return { ...base, ruleId: o.ruleId ?? ruleIdOf(base.path, base.headingPath, base.text) };
}

/** Three workspace packages `@x/a|b|c`; a has `n` source files, `aImportsB` of them importing `@x/b`. */
export function workspace(opts: { aFiles?: number; aImportsB?: number; extra?: RepoFile[] } = {}): RepoFile[] {
  const n = opts.aFiles ?? 5;
  const imp = opts.aImportsB ?? 2;
  const pkg = (name: string): RepoFile => file(`packages/${name}/package.json`, JSON.stringify({ name: `@x/${name}`, version: "1.0.0" }));
  const a = Array.from({ length: n }, (_, i) => file(`packages/a/src/f${i}.ts`, `${i < imp ? 'import { b } from "@x/b";\n' : ""}export const a${i} = ${i};\n`));
  const b = [file("packages/b/src/index.ts", "export const b = 1;\n"), file("packages/b/src/other.ts", "export const o = 1;\n")];
  const c = [file("packages/c/src/index.ts", "export const c = 1;\n")];
  return [pkg("a"), pkg("b"), pkg("c"), ...a, ...b, ...c, ...(opts.extra ?? [])];
}
