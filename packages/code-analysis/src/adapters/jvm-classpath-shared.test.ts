import { describe, expect, it } from "vitest";

import { buildJvmPackageBuckets, extractGradleDependencies, extractMavenDependencies, jvmPackageIdentifierForPath, type ManifestExtractionEvent } from "./jvm-classpath-shared.js";

describe("jvmPackageIdentifierForPath", () => {
  it("derives the dotted package from a src/main/java path", () => {
    expect(jvmPackageIdentifierForPath("src/main/java/com/acme/pricing/Calculator.java")).toBe("com.acme.pricing");
  });

  it("derives the dotted package from a src/main/kotlin path", () => {
    expect(jvmPackageIdentifierForPath("src/main/kotlin/com/acme/pricing/Calculator.kt")).toBe("com.acme.pricing");
  });

  it("derives the dotted package from a src/test/java path", () => {
    expect(jvmPackageIdentifierForPath("src/test/java/com/acme/CalculatorTest.java")).toBe("com.acme");
  });

  it("returns the empty string for a file directly under the source root (default package)", () => {
    expect(jvmPackageIdentifierForPath("src/main/java/Main.java")).toBe("");
  });

  it("returns undefined for a path with no src/main|test/java|kotlin prefix", () => {
    expect(jvmPackageIdentifierForPath("build.gradle")).toBeUndefined();
    expect(jvmPackageIdentifierForPath("lib/Calculator.java")).toBeUndefined();
  });
});

describe("buildJvmPackageBuckets", () => {
  it("groups Java and Kotlin files sharing a package into the SAME bucket (real JVM interop)", () => {
    const repoFiles = [
      { path: "src/main/java/com/acme/A.java", language: "java", content: "" },
      { path: "src/main/kotlin/com/acme/B.kt", language: "kotlin", content: "" },
      { path: "src/main/java/com/other/C.java", language: "java", content: "" },
      { path: "build.gradle", language: "text", content: "" }, // no source-root prefix — excluded
    ];

    const buckets = buildJvmPackageBuckets(repoFiles);

    expect(buckets.get("com.acme")?.map((f) => f.path).sort()).toEqual(["src/main/java/com/acme/A.java", "src/main/kotlin/com/acme/B.kt"]);
    expect(buckets.get("com.other")?.map((f) => f.path)).toEqual(["src/main/java/com/other/C.java"]);
    expect(buckets.has("")).toBe(false);
  });
});

describe("extractMavenDependencies", () => {
  it("returns undefined when no pom.xml is present", () => {
    const events: ManifestExtractionEvent[] = [];
    expect(extractMavenDependencies([], (e) => events.push(e))).toBeUndefined();
    expect(events).toEqual([]);
  });

  it("returns [] when pom.xml has no dependencies element", () => {
    const events: ManifestExtractionEvent[] = [];
    const repoFiles = [{ path: "pom.xml", language: "text", content: "<project><artifactId>x</artifactId></project>" }];
    expect(extractMavenDependencies(repoFiles, (e) => events.push(e))).toEqual([]);
    expect(events).toEqual([]);
  });

  it("fires xxe-rejected and returns undefined for a DOCTYPE-bearing pom.xml", () => {
    const events: ManifestExtractionEvent[] = [];
    const repoFiles = [{ path: "pom.xml", language: "text", content: `<!DOCTYPE project [<!ENTITY x SYSTEM "file:///etc/passwd">]><project>&x;</project>` }];
    expect(extractMavenDependencies(repoFiles, (e) => events.push(e))).toBeUndefined();
    expect(events).toEqual([{ type: "xxe-rejected", manifestPath: "pom.xml", manifestKind: "pom.xml" }]);
  });

  it("fires size-exceeded and returns undefined for an oversized pom.xml", () => {
    const events: ManifestExtractionEvent[] = [];
    const content = `<project>${"x".repeat(200)}</project>`;
    const repoFiles = [{ path: "pom.xml", language: "text", content }];
    expect(extractMavenDependencies(repoFiles, (e) => events.push(e), 50)).toBeUndefined();
    expect(events).toEqual([{ type: "size-exceeded", manifestPath: "pom.xml", manifestKind: "pom.xml", byteLength: content.length }]);
  });

  it("field-excludes manifest content from every logged event (never leaks a dependency coordinate/credential)", () => {
    const events: ManifestExtractionEvent[] = [];
    const secret = "s3cr3t-registry-token";
    const content = `<!DOCTYPE project [<!ENTITY x SYSTEM "file:///etc/passwd">]><project><!-- ${secret} --></project>`;
    const repoFiles = [{ path: "pom.xml", language: "text", content }];
    extractMavenDependencies(repoFiles, (e) => events.push(e));
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});

describe("extractGradleDependencies", () => {
  it("returns undefined when neither build.gradle nor build.gradle.kts is present", () => {
    expect(extractGradleDependencies([], () => {})).toBeUndefined();
  });

  it("extracts implementation()/api() dependency coordinates from a Groovy build.gradle", () => {
    const content = `
plugins { id 'java' }
dependencies {
    implementation("org.apache.commons:commons-lang3:3.14.0")
    api 'com.acme:shared-utils:1.0.0'
    testImplementation("junit:junit:4.13.2")
}
`;
    const repoFiles = [{ path: "build.gradle", language: "text", content }];
    expect(extractGradleDependencies(repoFiles, () => {})).toEqual([
      { groupId: "org.apache.commons", artifactId: "commons-lang3" },
      { groupId: "com.acme", artifactId: "shared-utils" },
      { groupId: "junit", artifactId: "junit" },
    ]);
  });

  it("extracts dependency coordinates from a Kotlin DSL build.gradle.kts", () => {
    const content = `dependencies {\n    implementation("com.acme:shared-utils:1.0.0")\n}\n`;
    const repoFiles = [{ path: "build.gradle.kts", language: "text", content }];
    expect(extractGradleDependencies(repoFiles, () => {})).toEqual([{ groupId: "com.acme", artifactId: "shared-utils" }]);
  });

  it("fires size-exceeded and returns undefined for an oversized build.gradle", () => {
    const events: ManifestExtractionEvent[] = [];
    const content = `dependencies { ${"x".repeat(200)} }`;
    const repoFiles = [{ path: "build.gradle", language: "text", content }];
    expect(extractGradleDependencies(repoFiles, (e) => events.push(e), 50)).toBeUndefined();
    expect(events).toEqual([{ type: "size-exceeded", manifestPath: "build.gradle", manifestKind: "gradle", byteLength: content.length }]);
  });

  it("completes in bounded, near-linear time on a pathological input (proves guard (2)'s non-backtracking construction)", () => {
    // A classic catastrophic-backtracking trigger shape for a naively-written alternative pattern:
    // a long run of characters that almost, but never fully, matches, forcing an exponential
    // number of backtracking attempts on a vulnerable regex. This pattern's own bounded, disjoint
    // character classes (this file's own doc comment) should never backtrack at all, so doubling
    // the input should roughly double the time, not blow up exponentially.
    const buildPathologicalInput = (n: number): string => `implementation("${"a".repeat(n)}`; // never closes — no matching `:`/quote ever found

    const timeRun = (n: number): number => {
      const content = buildPathologicalInput(n);
      const start = performance.now();
      extractGradleDependencies([{ path: "build.gradle", language: "text", content }], () => {});
      return performance.now() - start;
    };

    // Warm up (JIT/module init) before measuring, so the first timed run isn't penalized by
    // one-time costs unrelated to the regex's own algorithmic behavior.
    timeRun(1_000);

    const smallDurationMs = timeRun(20_000);
    const largeDurationMs = timeRun(40_000);

    // Generous ratio bound (rule-testing rule 5's no-flaky-tolerance bar): catches many-orders-of-
    // magnitude exponential blowup while absorbing ordinary CI scheduling noise. A linear-time
    // extractor comfortably stays well under this on a 2x input-size increase.
    expect(largeDurationMs).toBeLessThan(Math.max(smallDurationMs * 4, 50));
  });
});
