// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for KotlinCrossFileResolver —
// docs/plans/plan-extend-graph.md Phase 9. Mirrors `java-cross-file-resolver.test.ts`'s own shape
// (both share `jvm-classpath-shared.ts`) — this file focuses on Kotlin-specific
// entry points (`supports()`, a Kotlin-file caller) plus one more real-JVM-interop direction
// (Kotlin importing a Java-declared class) that Java's own test file covers the reverse of.

import { beforeAll, describe, expect, it } from "vitest";

import type { UnresolvedImport } from "../../domain/ports.js";
import { KotlinCrossFileResolver } from "../kotlin-cross-file-resolver.js";

const REPO = "acme/repo";
const BRANCH = "main";

function sourceId(path: string): string {
  return `${REPO}:${BRANCH}:${path}`;
}

function qualifiedName(path: string, symbolPath: string): string {
  return `${sourceId(path)}#${symbolPath}`;
}

describe("KotlinCrossFileResolver", () => {
  let resolver: KotlinCrossFileResolver;

  beforeAll(async () => {
    resolver = new KotlinCrossFileResolver();
    await resolver.preload();
  });

  describe("supports()", () => {
    it("returns true for kotlin", () => {
      expect(resolver.supports("kotlin")).toBe(true);
    });

    it("returns false for a language this resolver doesn't handle", () => {
      expect(resolver.supports("java")).toBe(false);
    });
  });

  describe("package/directory resolution", () => {
    it("resolves a Kotlin import to a Kotlin-declared class under src/main/kotlin", async () => {
      const repoFiles = [
        { path: "src/main/kotlin/com/acme/Caller.kt", language: "kotlin", content: "package com.acme\n\nimport com.acme.pricing.Calculator\n\nclass Caller {\n    fun run() {}\n}\n" },
        { path: "src/main/kotlin/com/acme/pricing/Calculator.kt", language: "kotlin", content: "package com.acme.pricing\n\nclass Calculator {\n    fun compute(): Int = 42\n}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/kotlin/com/acme/Caller.kt"),
          path: "src/main/kotlin/com/acme/Caller.kt",
          language: "kotlin",
          importedName: "Calculator",
          fromModule: "com.acme.pricing.Calculator",
          usedBy: [qualifiedName("src/main/kotlin/com/acme/Caller.kt", "Caller.run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toEqual([
        {
          fromQualifiedName: qualifiedName("src/main/kotlin/com/acme/Caller.kt", "Caller.run"),
          toQualifiedName: qualifiedName("src/main/kotlin/com/acme/pricing/Calculator.kt", "Calculator"),
          toPath: sourceId("src/main/kotlin/com/acme/pricing/Calculator.kt"),
          toModule: "com.acme.pricing.Calculator",
        },
      ]);
    });

    it("resolves a Kotlin import to a Java-declared class in the same package (real JVM interop, the reverse direction of JavaCrossFileResolver's own test)", async () => {
      const repoFiles = [
        { path: "src/main/kotlin/com/acme/Caller.kt", language: "kotlin", content: "package com.acme\n\nclass Caller {\n    fun run() {}\n}\n" },
        { path: "src/main/java/com/acme/pricing/Calculator.java", language: "java", content: "package com.acme.pricing;\npublic class Calculator {\n  public static int compute() { return 42; }\n}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/kotlin/com/acme/Caller.kt"),
          path: "src/main/kotlin/com/acme/Caller.kt",
          language: "kotlin",
          importedName: "Calculator",
          fromModule: "com.acme.pricing.Calculator",
          usedBy: [qualifiedName("src/main/kotlin/com/acme/Caller.kt", "Caller.run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toEqual([
        {
          fromQualifiedName: qualifiedName("src/main/kotlin/com/acme/Caller.kt", "Caller.run"),
          toQualifiedName: qualifiedName("src/main/java/com/acme/pricing/Calculator.java", "Calculator"),
          toPath: sourceId("src/main/java/com/acme/pricing/Calculator.java"),
          toModule: "com.acme.pricing.Calculator",
        },
      ]);
    });

    it("drops (does not guess) an import with no matching local package (external/stdlib)", async () => {
      const repoFiles = [{ path: "src/main/kotlin/com/acme/Caller.kt", language: "kotlin", content: "package com.acme\n\nclass Caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/kotlin/com/acme/Caller.kt"),
          path: "src/main/kotlin/com/acme/Caller.kt",
          language: "kotlin",
          importedName: "File",
          fromModule: "java.io.File",
          usedBy: [qualifiedName("src/main/kotlin/com/acme/Caller.kt", "Caller")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });
  });
});
