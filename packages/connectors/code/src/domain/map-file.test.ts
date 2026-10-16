import { describe, expect, it } from "vitest";

import { inferLanguage, mapCodeFileToSourceDocument } from "./map-file.js";

describe("inferLanguage", () => {
  it("maps common extensions to their language", () => {
    expect(inferLanguage("src/index.ts")).toBe("typescript");
    expect(inferLanguage("main.py")).toBe("python");
    expect(inferLanguage("Service.java")).toBe("java");
    expect(inferLanguage("script.sh")).toBe("shell");
  });

  // Every entry in the hand-maintained LANGUAGE_BY_EXTENSION table, one
  // assertion per row, so a mutated table value (e.g. "typescript" -> "")
  // fails on exactly the row it broke rather than surviving unnoticed.
  it("maps every documented extension in the table to its exact language string", () => {
    expect(inferLanguage("component.tsx")).toBe("typescript");
    expect(inferLanguage("app.js")).toBe("javascript");
    expect(inferLanguage("component.jsx")).toBe("javascript");
    expect(inferLanguage("module.mjs")).toBe("javascript");
    expect(inferLanguage("module.cjs")).toBe("javascript");
    expect(inferLanguage("main.go")).toBe("go");
    expect(inferLanguage("script.rb")).toBe("ruby");
    expect(inferLanguage("lib.rs")).toBe("rust");
    expect(inferLanguage("index.php")).toBe("php");
    expect(inferLanguage("README.mdx")).toBe("markdown");
    expect(inferLanguage("query.sql")).toBe("sql");
    expect(inferLanguage("deploy.bash")).toBe("shell");
    expect(inferLanguage("config.yaml")).toBe("yaml");
    expect(inferLanguage("config.yml")).toBe("yaml");
    expect(inferLanguage("data.json")).toBe("json");
    expect(inferLanguage("main.c")).toBe("c");
    expect(inferLanguage("header.h")).toBe("c");
    expect(inferLanguage("main.cpp")).toBe("cpp");
    expect(inferLanguage("main.cc")).toBe("cpp");
    expect(inferLanguage("header.hpp")).toBe("cpp");
    expect(inferLanguage("Program.cs")).toBe("csharp");
    expect(inferLanguage("Main.kt")).toBe("kotlin");
    expect(inferLanguage("script.kts")).toBe("kotlin");
    expect(inferLanguage("App.swift")).toBe("swift");
    expect(inferLanguage("main.tf")).toBe("terraform");
    expect(inferLanguage("schema.proto")).toBe("protobuf");
    expect(inferLanguage("schema.graphql")).toBe("graphql");
    expect(inferLanguage("App.vue")).toBe("vue");
    expect(inferLanguage("styles.css")).toBe("css");
    expect(inferLanguage("styles.scss")).toBe("scss");
    expect(inferLanguage("index.html")).toBe("html");
  });

  it("returns null for an unrecognized or missing extension", () => {
    expect(inferLanguage("Makefile")).toBeNull();
    expect(inferLanguage("noext")).toBeNull();
    expect(inferLanguage("weird.xyz123")).toBeNull();
  });

  it("is case-insensitive on the extension", () => {
    expect(inferLanguage("README.MD")).toBe("markdown");
  });

  it("returns null for a path ending in a bare trailing dot", () => {
    expect(inferLanguage("trailing.")).toBeNull();
  });

  // These filenames have no "." at all (lastIndexOf returns -1), yet they
  // are spelled exactly like known extension keys. If the `dot === -1`
  // early-return were ever weakened (dropped, flipped to `&&`, or its `-1`
  // swapped for another sentinel), the function would fall through and
  // treat the whole filename as its own extension, wrongly resolving a
  // language instead of returning null.
  it("returns null for a bare filename with no dot, even when it spells a known extension", () => {
    expect(inferLanguage("js")).toBeNull();
    expect(inferLanguage("yaml")).toBeNull();
  });
});

describe("mapCodeFileToSourceDocument", () => {
  it("builds a SourceDocument with format 'code' and the repo:branch:path sourceId scheme", () => {
    const doc = mapCodeFileToSourceDocument({
      repo: "backend",
      branch: "main",
      path: "src/index.ts",
      content: "export const x = 1;\n",
      assertedAt: "2026-06-01T10:00:00.000Z",
    });

    expect(doc).toEqual({
      sourceId: "backend:main:src/index.ts",
      sourceUrl: null,
      title: "src/index.ts",
      content: "export const x = 1;\n",
      format: "code",
      assertedAt: "2026-06-01T10:00:00.000Z",
      metadata: { repo: "backend", branch: "main", path: "src/index.ts", language: "typescript" },
    });
  });

  it("records a null language in metadata for an unrecognized extension, never guessing", () => {
    const doc = mapCodeFileToSourceDocument({
      repo: "backend",
      branch: "main",
      path: "Makefile",
      content: "build:\n\techo hi\n",
      assertedAt: "2026-06-01T10:00:00.000Z",
    });

    expect(doc.metadata).toMatchObject({ language: null });
  });
});

describe("mapCodeFileToSourceDocument determinism (WS7 skip-unchanged)", () => {
  it("maps the same file twice to deep-equal title/sourceUrl/metadata", () => {
    const input = { repo: "acme/w", branch: "main", path: "src/a.ts", content: "x", assertedAt: "2026-06-01T00:00:00.000Z" };
    const a = mapCodeFileToSourceDocument(input);
    const b = mapCodeFileToSourceDocument({ ...input });

    expect({ title: a.title, sourceUrl: a.sourceUrl, metadata: a.metadata }).toEqual({
      title: b.title,
      sourceUrl: b.sourceUrl,
      metadata: b.metadata,
    });
  });
});
