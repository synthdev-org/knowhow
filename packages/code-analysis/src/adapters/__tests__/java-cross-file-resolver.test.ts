// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for JavaCrossFileResolver —
// docs/plans/plan-extend-graph.md Phase 9. Mirrors the four Tier 1 resolvers' own test shape: a
// real `TreeSitterCodeParser` (real, local, offline .wasm grammar) against a small in-memory
// `repoFiles` listing, exercising this resolver's own port contract plus its manifest-security
// guards end-to-end.

import { beforeAll, describe, expect, it } from "vitest";

import type { UnresolvedImport } from "../../domain/ports.js";
import { JavaCrossFileResolver } from "../java-cross-file-resolver.js";
import type { ManifestExtractionEvent } from "../jvm-classpath-shared.js";

const REPO = "acme/repo";
const BRANCH = "main";

function sourceId(path: string): string {
  return `${REPO}:${BRANCH}:${path}`;
}

function qualifiedName(path: string, symbolPath: string): string {
  return `${sourceId(path)}#${symbolPath}`;
}

describe("JavaCrossFileResolver", () => {
  let resolver: JavaCrossFileResolver;

  beforeAll(async () => {
    resolver = new JavaCrossFileResolver();
    await resolver.preload();
  });

  describe("supports()", () => {
    it("returns true for java", () => {
      expect(resolver.supports("java")).toBe(true);
    });

    it("returns false for a language this resolver doesn't handle", () => {
      expect(resolver.supports("kotlin")).toBe(false);
      expect(resolver.supports("go")).toBe(false);
    });
  });

  describe("package/directory resolution", () => {
    it("resolves an import to the declaring class under src/main/java", async () => {
      const repoFiles = [
        { path: "src/main/java/com/acme/Caller.java", language: "java", content: "package com.acme;\nimport com.acme.pricing.Calculator;\nclass Caller {\n  void run() { Calculator.compute(); }\n}\n" },
        {
          path: "src/main/java/com/acme/pricing/Calculator.java",
          language: "java",
          content: "package com.acme.pricing;\npublic class Calculator {\n  public static int compute() { return 42; }\n}\n",
        },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/java/com/acme/Caller.java"),
          path: "src/main/java/com/acme/Caller.java",
          language: "java",
          importedName: "Calculator",
          fromModule: "com.acme.pricing.Calculator",
          usedBy: [qualifiedName("src/main/java/com/acme/Caller.java", "Caller.run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toEqual([
        {
          fromQualifiedName: qualifiedName("src/main/java/com/acme/Caller.java", "Caller.run"),
          toQualifiedName: qualifiedName("src/main/java/com/acme/pricing/Calculator.java", "Calculator"),
          toPath: sourceId("src/main/java/com/acme/pricing/Calculator.java"),
          toModule: "com.acme.pricing.Calculator",
        },
      ]);
    });

    it("resolves a Java import to a Kotlin-declared class in the same package (real JVM interop)", async () => {
      const repoFiles = [
        { path: "src/main/java/com/acme/Caller.java", language: "java", content: "package com.acme;\nclass Caller {\n  void run() {}\n}\n" },
        {
          path: "src/main/kotlin/com/acme/pricing/Calculator.kt",
          language: "kotlin",
          content: "package com.acme.pricing\n\nclass Calculator {\n    fun compute(): Int = 42\n}\n",
        },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/java/com/acme/Caller.java"),
          path: "src/main/java/com/acme/Caller.java",
          language: "java",
          importedName: "Calculator",
          fromModule: "com.acme.pricing.Calculator",
          usedBy: [qualifiedName("src/main/java/com/acme/Caller.java", "Caller.run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toEqual([
        {
          fromQualifiedName: qualifiedName("src/main/java/com/acme/Caller.java", "Caller.run"),
          toQualifiedName: qualifiedName("src/main/kotlin/com/acme/pricing/Calculator.kt", "Calculator"),
          toPath: sourceId("src/main/kotlin/com/acme/pricing/Calculator.kt"),
          toModule: "com.acme.pricing.Calculator",
        },
      ]);
    });

    it("drops (does not guess) an import with no matching local package (external/JDK)", async () => {
      const repoFiles = [{ path: "src/main/java/com/acme/Caller.java", language: "java", content: "package com.acme;\nclass Caller {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/java/com/acme/Caller.java"),
          path: "src/main/java/com/acme/Caller.java",
          language: "java",
          importedName: "List",
          fromModule: "java.util.List",
          usedBy: [qualifiedName("src/main/java/com/acme/Caller.java", "Caller")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });

    it("drops an import with no package qualifier (default package)", async () => {
      const repoFiles = [{ path: "src/main/java/Caller.java", language: "java", content: "class Caller {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/java/Caller.java"),
          path: "src/main/java/Caller.java",
          language: "java",
          importedName: "Foo",
          fromModule: "Foo",
          usedBy: [qualifiedName("src/main/java/Caller.java", "Caller")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });

    it("never invents an edge for an import nothing references (usedBy empty)", async () => {
      const repoFiles = [
        { path: "src/main/java/com/acme/Caller.java", language: "java", content: "package com.acme;\nclass Caller {}\n" },
        { path: "src/main/java/com/acme/pricing/Calculator.java", language: "java", content: "package com.acme.pricing;\npublic class Calculator {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/java/com/acme/Caller.java"),
          path: "src/main/java/com/acme/Caller.java",
          language: "java",
          importedName: "Calculator",
          fromModule: "com.acme.pricing.Calculator",
          usedBy: [],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });
  });

  describe("manifest security guards (docs/plans/plan-extend-graph.md Phase 9)", () => {
    it("extracts declared dependencies from a well-formed pom.xml", () => {
      const pomXml = `<project>
  <dependencies>
    <dependency>
      <groupId>org.apache.commons</groupId>
      <artifactId>commons-lang3</artifactId>
      <version>3.14.0</version>
    </dependency>
  </dependencies>
</project>`;
      const repoFiles = [{ path: "pom.xml", language: "text", content: pomXml }];

      expect(resolver.extractDeclaredDependencies(repoFiles)).toEqual([{ groupId: "org.apache.commons", artifactId: "commons-lang3" }]);
    });

    it("reports manifest-xxe-rejected and never throws when pom.xml carries a DOCTYPE, and still resolves other imports", async () => {
      const events: ManifestExtractionEvent[] = [];
      const guardedResolver = new JavaCrossFileResolver({ onManifestEvent: (event) => events.push(event) });
      await guardedResolver.preload();

      const maliciousPom = `<?xml version="1.0"?>\n<!DOCTYPE project [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>\n<project>&xxe;</project>`;
      const repoFiles = [
        { path: "pom.xml", language: "text", content: maliciousPom },
        { path: "src/main/java/com/acme/Caller.java", language: "java", content: "package com.acme;\nclass Caller {}\n" },
        { path: "src/main/java/com/acme/pricing/Calculator.java", language: "java", content: "package com.acme.pricing;\npublic class Calculator {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main/java/com/acme/Caller.java"),
          path: "src/main/java/com/acme/Caller.java",
          language: "java",
          importedName: "Calculator",
          fromModule: "com.acme.pricing.Calculator",
          usedBy: [qualifiedName("src/main/java/com/acme/Caller.java", "Caller")],
        },
      ];

      const edges = await guardedResolver.resolve(imports, repoFiles, []);

      expect(events).toEqual([{ type: "xxe-rejected", manifestPath: "pom.xml", manifestKind: "pom.xml" }]);
      // The rejected manifest doesn't block ordinary source-root resolution, which never depended
      // on it in the first place (this phase's own documented scope reduction).
      expect(edges).toHaveLength(1);
    });

    it("reports manifest-size-exceeded for an oversized pom.xml and treats it as absent", () => {
      const events: ManifestExtractionEvent[] = [];
      const guardedResolver = new JavaCrossFileResolver({ maxManifestBytes: 50, onManifestEvent: (event) => events.push(event) });
      const oversizedPom = `<project><artifactId>${"x".repeat(100)}</artifactId></project>`;
      const repoFiles = [{ path: "pom.xml", language: "text", content: oversizedPom }];

      expect(guardedResolver.extractDeclaredDependencies(repoFiles)).toEqual([]);
      expect(events).toEqual([{ type: "size-exceeded", manifestPath: "pom.xml", manifestKind: "pom.xml", byteLength: oversizedPom.length }]);
    });
  });
});
