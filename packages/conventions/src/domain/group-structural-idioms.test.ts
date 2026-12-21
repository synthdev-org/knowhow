import type { CodeFileAnalysis } from "@knowhow/code-analysis";
import { describe, expect, it } from "vitest";

import { groupStructuralIdioms as group, type AnalyzedFile } from "./group-structural-idioms.js";
import { packageRootsFrom } from "./layering.js";

const ROOTS = packageRootsFrom(["packages/x/package.json", "pkg/package.json"]);
const groupStructuralIdioms = (files: AnalyzedFile[]) => group(files, ROOTS);

function classFile(path: string, name: string, header: string, methods: string[] = []): AnalyzedFile {
  const q = (s: string): string => `r:b:${path}#${s}`;
  const analysis: CodeFileAnalysis = {
    imports: [],
    units: [
      { content: `${header} {\n}`, symbol: { kind: "class", name, qualifiedName: q(name), localCalls: [] } },
      ...methods.map((m) => ({ content: `${m}() {}`, symbol: { kind: "method" as const, name: m, qualifiedName: q(`${name}.${m}`), localCalls: [] } })),
    ],
  };
  return { path, analysis };
}

const three = (): AnalyzedFile[] => [
  classFile("packages/x/src/adapters/a.ts", "A", "export class A implements Connector"),
  classFile("packages/x/src/adapters/b.ts", "B", "export class B implements Connector, Closeable"),
  classFile("packages/x/src/adapters/c.ts", "C", "export class C implements Connector"),
];

describe("groupStructuralIdioms", () => {
  it("reports 3 members sharing an implemented interface as one candidate with 3 exemplars", () => {
    const idioms = groupStructuralIdioms(three());
    expect(idioms).toEqual([
      {
        role: "adapters",
        shapeType: "implements",
        shape: "Connector",
        memberCount: 3,
        exemplars: [
          { path: "packages/x/src/adapters/a.ts", name: "A" },
          { path: "packages/x/src/adapters/b.ts", name: "B" },
          { path: "packages/x/src/adapters/c.ts", name: "C" },
        ],
      },
    ]);
  });

  it("reports nothing for 2 members", () => {
    expect(groupStructuralIdioms(three().slice(0, 2))).toEqual([]);
  });

  it("does not group members of different roles", () => {
    const files = three();
    files[2] = classFile("packages/x/src/domain/c.ts", "C", "export class C implements Connector");
    expect(groupStructuralIdioms(files)).toEqual([]);
  });

  it("groups by shared base type and by method-name set", () => {
    const files = ["a", "b", "c"].map((n) => classFile(`packages/x/src/app/${n}.ts`, n.toUpperCase(), `class ${n.toUpperCase()} extends BaseUseCase`, ["execute", "validate"]));
    const idioms = groupStructuralIdioms(files);
    expect(idioms.map((i) => `${i.shapeType}:${i.shape}`).sort()).toEqual(["extends:BaseUseCase", "methods:execute,validate"]);
  });

  it("reads Python base classes", () => {
    const files = ["a", "b", "c"].map((n) => {
      const f = classFile(`pkg/${n}.py`, n.toUpperCase(), `class ${n.toUpperCase()}(Handler)`);
      f.analysis.units[0]!.content = `class ${n.toUpperCase()}(Handler):\n    pass`;
      return f;
    });
    expect(groupStructuralIdioms(files)).toEqual([expect.objectContaining({ shapeType: "extends", shape: "Handler", memberCount: 3 })]);
  });

  it("gives the same output for any input order", () => {
    expect(groupStructuralIdioms([...three()].reverse())).toEqual(groupStructuralIdioms(three()));
  });

  it("excludes test files from idiom groups (a 'fake Writable' group of test files is not a convention)", () => {
    const tests = ["a.test.ts", "b.test.ts", "c.spec.ts", "__tests__/d.ts"].map((n, i) => classFile(`packages/x/src/adapters/${n}`, `T${i}`, "export class T implements Writable"));
    expect(groupStructuralIdioms(tests)).toEqual([]);
    expect(groupStructuralIdioms([...three(), ...tests])[0]?.memberCount).toBe(3);
  });
});
