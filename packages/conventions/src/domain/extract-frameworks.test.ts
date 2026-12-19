import { describe, expect, it } from "vitest";

import { MAX_LINE_CHARS } from "./caps.js";
import type { EvidenceFile } from "./dtos.js";
import { extractFrameworks } from "./extract-frameworks.js";

const pkg = (deps: Record<string, string>, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ devDependencies: deps, ...extra });

const FILES: EvidenceFile[] = [
  { path: "package.json", language: "json", content: pkg({ vitest: "1", typescript: "5", react: "18" }, { packageManager: "pnpm@9.0.0" }) },
  { path: "pnpm-workspace.yaml", language: "yaml" },
  { path: "src/a.ts", language: "typescript" },
  { path: "go.mod", language: "go", content: "module x\nrequire github.com/gin-gonic/gin v1" },
  { path: "pom.xml", language: "xml", content: "<project><artifactId>spring-boot-starter</artifactId></project>" },
  { path: "requirements.txt", language: "text", content: "Django==5\npytest\n" },
];

const names = (files: EvidenceFile[]): string[] => extractFrameworks(files).frameworks.map((f) => `${f.kind}:${f.name}`);

describe("extractFrameworks", () => {
  it("extracts languages, frameworks and tooling, each with its proof file", () => {
    const { frameworks } = extractFrameworks(FILES);
    const proof = (kind: string, name: string): string | undefined => frameworks.find((f) => f.kind === kind && f.name === name)?.proofPath;
    expect(proof("test-tool", "vitest")).toBe("package.json");
    expect(proof("framework", "react")).toBe("package.json");
    expect(proof("package-manager", "pnpm")).toBe("package.json");
    expect(proof("language", "typescript")).toBe("src/a.ts");
    expect(proof("framework", "gin")).toBe("go.mod");
    expect(proof("framework", "spring-boot")).toBe("pom.xml");
    expect(proof("framework", "django")).toBe("requirements.txt");
    expect(proof("test-tool", "pytest")).toBe("requirements.txt");
  });

  it("gives the same output for any input order", () => {
    const forward = extractFrameworks(FILES);
    expect(extractFrameworks([...FILES].reverse())).toEqual(forward);
  });

  it("picks the smallest path as proof when several files prove the same thing", () => {
    const files = [
      { path: "z/package.json", language: "json", content: pkg({ vitest: "1" }) },
      { path: "a/package.json", language: "json", content: pkg({ vitest: "1" }) },
    ];
    expect(extractFrameworks(files).frameworks.find((f) => f.name === "vitest")?.proofPath).toBe("a/package.json");
  });

  it("ignores a malformed manifest instead of throwing", () => {
    expect(names([{ path: "package.json", language: "json", content: "{ not json" }])).toEqual([]);
  });

  it("redacts a planted secret in a CI command but not a long hash", () => {
    const ci = [
      "jobs:",
      "  test:",
      "    steps:",
      "      - run: pnpm test --access_token=s3cr3tvalue",
      "      - run: pnpm build 5d41402abc4b2a76b9719d911017c592ae0f3b7c",
    ].join("\n");
    const result = extractFrameworks([{ path: ".github/workflows/ci.yml", language: "yaml", content: ci }]);
    const detail = result.frameworks.find((f) => f.kind === "ci")?.detail ?? "";
    expect(detail).not.toContain("s3cr3tvalue");
    expect(detail).toContain("5d41402abc4b2a76b9719d911017c592ae0f3b7c");
    expect(result.redactions["token-param"]).toBe(1);
  });

  it("redacts userinfo in a Dockerfile base image", () => {
    const result = extractFrameworks([{ path: "Dockerfile", language: "dockerfile", content: "FROM https://u:pw@registry.example/node:20\n" }]);
    expect(result.frameworks.find((f) => f.kind === "container")?.detail).not.toContain("pw@");
  });

  it("reports skipped_too_large for a CI line over the cap, keeping the proof but no detail", () => {
    const ci = `      - run: pnpm test ${"x".repeat(MAX_LINE_CHARS + 10)}`;
    const result = extractFrameworks([{ path: ".github/workflows/ci.yml", language: "yaml", content: ci }]);
    expect(result.skipped).toEqual([{ outcome: "skipped_too_large", subject: ".github/workflows/ci.yml", reason: "line" }]);
    expect(result.frameworks.find((f) => f.kind === "ci")).toEqual({ kind: "ci", name: "github-actions", proofPath: ".github/workflows/ci.yml" });
  });
});
