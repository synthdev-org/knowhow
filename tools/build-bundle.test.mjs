// Unit tests for tools/build-bundle.mjs's exported pure helpers (importing
// the script does NOT run the build — see its isMain guard).
//
// Picked up by `pnpm run test:unit` via vitest.config.ts's
// "tools/**/*.test.mjs" include glob.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  extractOnlyBuiltDependencies,
  extractAllowBuilds,
  selectBundleAssets,
  selectWorkerBundleEntries,
  pinVersions,
  findPackageJsonsIn,
  resolveViaPackageJsonSubpath,
  resolveViaNodeModulesWalk,
  resolveViaEntryPointWalk,
  resolveInstalledVersion,
  resolveBuildTarget,
  collectWorkspacePackagesByName,
  walkDependencyGraph,
  buildWorkerBundleEsbuildOptions,
  copyModuleGraphIfPresent,
  copyModuleMigrations,
  copyBundleAssets,
  writeRuntimeManifests,
} from "./build-bundle.mjs";

function makeTmpDir() {
  return mkdtempSync(path.join(tmpdir(), "knowhow-build-bundle-"));
}

function writePackageJson(dir, name, extra = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, ...extra }));
}

describe("extractOnlyBuiltDependencies", () => {
  it("extracts a block-sequence allow-list", () => {
    const yaml = [
      "packages:",
      "  - 'apps/*'",
      "onlyBuiltDependencies:",
      "  - '@google/genai'",
      "  - esbuild",
      "  - protobufjs",
      "  - sharp",
      "",
    ].join("\n");
    expect(extractOnlyBuiltDependencies(yaml)).toEqual([
      "@google/genai",
      "esbuild",
      "protobufjs",
      "sharp",
    ]);
  });

  it("extracts an inline flow-sequence allow-list (the form the old regex silently missed)", () => {
    const yaml = "onlyBuiltDependencies: [esbuild, sharp]\n";
    expect(extractOnlyBuiltDependencies(yaml)).toEqual(["esbuild", "sharp"]);
  });

  it("extracts double-quoted entries and ignores surrounding keys", () => {
    const yaml = 'allowBuilds:\n  esbuild: true\nonlyBuiltDependencies:\n  - "esbuild"\n';
    expect(extractOnlyBuiltDependencies(yaml)).toEqual(["esbuild"]);
  });

  it("returns null when the key is genuinely absent", () => {
    expect(extractOnlyBuiltDependencies("packages:\n  - 'apps/*'\n")).toBeNull();
  });

  it("fails loudly when the key is present but null", () => {
    expect(() => extractOnlyBuiltDependencies("onlyBuiltDependencies:\n")).toThrow(
      /onlyBuiltDependencies key, but it is not a non-empty list/,
    );
  });

  it("fails loudly when the key is present but an empty list", () => {
    expect(() => extractOnlyBuiltDependencies("onlyBuiltDependencies: []\n")).toThrow(
      /not a non-empty list/,
    );
  });

  it("fails loudly when the key holds a non-array value", () => {
    expect(() => extractOnlyBuiltDependencies("onlyBuiltDependencies: esbuild\n")).toThrow(
      /not a non-empty list/,
    );
  });

  it("fails loudly on non-string entries", () => {
    expect(() =>
      extractOnlyBuiltDependencies("onlyBuiltDependencies:\n  - esbuild\n  - 42\n"),
    ).toThrow(/non-string\/empty entries/);
  });

  it("fails loudly when the text is not parseable YAML at all", () => {
    expect(() => extractOnlyBuiltDependencies("onlyBuiltDependencies: [unclosed\n")).toThrow(
      /not parseable YAML/,
    );
  });

  it("fails loudly when the document is not a mapping", () => {
    expect(() => extractOnlyBuiltDependencies("- just\n- a\n- list\n")).toThrow(
      /did not parse to a YAML mapping/,
    );
  });
});

describe("extractAllowBuilds", () => {
  it("extracts a block-mapping allow map", () => {
    const yaml = [
      "allowBuilds:",
      "  '@google/genai': true",
      "  esbuild: true",
      "  protobufjs: true",
      "  sharp: true",
      "onlyBuiltDependencies:",
      "  - '@google/genai'",
      "  - esbuild",
      "  - protobufjs",
      "  - sharp",
      "",
    ].join("\n");
    expect(extractAllowBuilds(yaml)).toEqual({
      "@google/genai": true,
      esbuild: true,
      protobufjs: true,
      sharp: true,
    });
  });

  it("extracts an inline flow-mapping allow map", () => {
    const yaml = "allowBuilds: { esbuild: true, sharp: false }\n";
    expect(extractAllowBuilds(yaml)).toEqual({ esbuild: true, sharp: false });
  });

  it("returns null when the key is genuinely absent", () => {
    expect(extractAllowBuilds("onlyBuiltDependencies:\n  - esbuild\n")).toBeNull();
  });

  it("fails loudly when the key is present but null", () => {
    expect(() => extractAllowBuilds("allowBuilds:\n")).toThrow(
      /allowBuilds key, but it is not a non-empty mapping/,
    );
  });

  it("fails loudly when the key is present but an empty mapping", () => {
    expect(() => extractAllowBuilds("allowBuilds: {}\n")).toThrow(
      /not a non-empty mapping/,
    );
  });

  it("fails loudly when the key holds a non-object value", () => {
    expect(() => extractAllowBuilds("allowBuilds: esbuild\n")).toThrow(
      /not a non-empty mapping/,
    );
  });

  it("fails loudly when the key holds a list", () => {
    expect(() => extractAllowBuilds("allowBuilds:\n  - esbuild\n")).toThrow(
      /not a non-empty mapping/,
    );
  });

  it("fails loudly on non-boolean values", () => {
    expect(() =>
      extractAllowBuilds('allowBuilds:\n  esbuild: "yes"\n'),
    ).toThrow(/non-boolean values/);
  });

  it("fails loudly when the text is not parseable YAML at all", () => {
    expect(() => extractAllowBuilds("allowBuilds: [unclosed\n")).toThrow(
      /not parseable YAML/,
    );
  });

  it("fails loudly when the document is not a mapping", () => {
    expect(() => extractAllowBuilds("- just\n- a\n- list\n")).toThrow(
      /did not parse to a YAML mapping/,
    );
  });
});

describe("selectBundleAssets", () => {
  it("returns [] when the app declares no manifest", () => {
    expect(selectBundleAssets({ name: "@knowhow/x" })).toEqual([]);
    expect(selectBundleAssets({ name: "@knowhow/x", knowhow: {} })).toEqual([]);
  });

  it("normalizes declared assets and defaults required to false", () => {
    const pkg = {
      name: "@knowhow/server",
      knowhow: {
        bundleAssets: [
          { from: "packages/marketing/out", to: "packages/marketing/out", required: true },
          { from: "tools/extra.json", to: "tools/extra.json" },
        ],
      },
    };
    expect(selectBundleAssets(pkg)).toEqual([
      { from: "packages/marketing/out", to: "packages/marketing/out", required: true },
      { from: "tools/extra.json", to: "tools/extra.json", required: false },
    ]);
  });

  it("rejects a non-array manifest", () => {
    expect(() =>
      selectBundleAssets({ name: "@knowhow/x", knowhow: { bundleAssets: { from: "a", to: "b" } } }),
    ).toThrow(/must be an array/);
  });

  it("rejects entries missing from/to", () => {
    expect(() =>
      selectBundleAssets({ name: "@knowhow/x", knowhow: { bundleAssets: [{ from: "a" }] } }),
    ).toThrow(/\.to must be a non-empty string/);
  });

  it("rejects absolute and dot-dot-escaping paths", () => {
    expect(() =>
      selectBundleAssets({
        name: "@knowhow/x",
        knowhow: { bundleAssets: [{ from: "/etc/passwd", to: "a" }] },
      }),
    ).toThrow(/repo-relative path/);
    expect(() =>
      selectBundleAssets({
        name: "@knowhow/x",
        knowhow: { bundleAssets: [{ from: "a", to: "../outside" }] },
      }),
    ).toThrow(/repo-relative path/);
  });

  it("rejects a non-boolean required flag", () => {
    expect(() =>
      selectBundleAssets({
        name: "@knowhow/x",
        knowhow: { bundleAssets: [{ from: "a", to: "b", required: "yes" }] },
      }),
    ).toThrow(/required must be a boolean/);
  });
});

describe("selectWorkerBundleEntries", () => {
  it("returns [] when the app declares no manifest", () => {
    expect(selectWorkerBundleEntries({ name: "@knowhow/x" })).toEqual([]);
    expect(selectWorkerBundleEntries({ name: "@knowhow/x", knowhow: {} })).toEqual([]);
  });

  it("normalizes declared worker bundle entries", () => {
    const pkg = {
      name: "@knowhow/server",
      knowhow: {
        workerBundles: [
          {
            entry: "packages/indexing/src/adapters/code-analysis/code-analysis-worker-thread.ts",
            outfile: "apps/server/dist/bundle/code-analysis-worker-thread.js",
          },
        ],
      },
    };
    expect(selectWorkerBundleEntries(pkg)).toEqual([
      {
        entry: "packages/indexing/src/adapters/code-analysis/code-analysis-worker-thread.ts",
        outfile: "apps/server/dist/bundle/code-analysis-worker-thread.js",
      },
    ]);
  });

  it("rejects a non-array manifest", () => {
    expect(() =>
      selectWorkerBundleEntries({ name: "@knowhow/x", knowhow: { workerBundles: { entry: "a", outfile: "b" } } }),
    ).toThrow(/must be an array/);
  });

  it("rejects entries missing entry/outfile", () => {
    expect(() =>
      selectWorkerBundleEntries({ name: "@knowhow/x", knowhow: { workerBundles: [{ entry: "a" }] } }),
    ).toThrow(/\.outfile must be a non-empty string/);
  });

  it("rejects absolute and dot-dot-escaping paths", () => {
    expect(() =>
      selectWorkerBundleEntries({
        name: "@knowhow/x",
        knowhow: { workerBundles: [{ entry: "/etc/passwd", outfile: "a" }] },
      }),
    ).toThrow(/repo-relative path/);
    expect(() =>
      selectWorkerBundleEntries({
        name: "@knowhow/x",
        knowhow: { workerBundles: [{ entry: "a", outfile: "../outside" }] },
      }),
    ).toThrow(/repo-relative path/);
  });
});

describe("pinVersions", () => {
  const occurrences = (entries) => new Map(Object.entries(entries));

  it("pins each dep to the single resolved installed version, sorted by name", () => {
    const occs = occurrences({
      zod: [{ pkg: "@knowhow/mcp-server", dir: "/ws/mcp", range: "^4.4.3" }],
      pg: [
        { pkg: "@knowhow/server", dir: "/ws/server", range: "^8.22.0" },
        { pkg: "@knowhow/other", dir: "/ws/other", range: "^8.0.0" },
      ],
    });
    const resolver = (dep) => ({ zod: "4.4.5", pg: "8.22.1" })[dep];
    const pinned = pinVersions(occs, resolver);
    expect(pinned).toEqual({ pg: "8.22.1", zod: "4.4.5" });
    expect(Object.keys(pinned)).toEqual(["pg", "zod"]); // sorted
  });

  it("resolves from each depending package's own directory", () => {
    const occs = occurrences({
      pg: [{ pkg: "@knowhow/server", dir: "/ws/apps/server", range: "^8.22.0" }],
    });
    const seen = [];
    pinVersions(occs, (dep, fromDir) => {
      seen.push([dep, fromDir]);
      return "8.22.1";
    });
    expect(seen).toEqual([["pg", "/ws/apps/server"]]);
  });

  it("fails loudly, listing both versions and dependents, when two packages resolve different versions", () => {
    const occs = occurrences({
      "@opentelemetry/api": [
        { pkg: "@knowhow/server", dir: "/ws/apps/server", range: "^1.9.1" },
        { pkg: "@knowhow/llm-provider", dir: "/ws/packages/llm-provider", range: "^1.9.1" },
      ],
    });
    const resolver = (_dep, fromDir) => (fromDir.includes("apps/server") ? "1.9.1" : "1.9.4");
    expect(() => pinVersions(occs, resolver)).toThrow(
      /conflicting installed versions of @opentelemetry\/api/,
    );
    try {
      pinVersions(occs, resolver);
    } catch (error) {
      expect(error.message).toContain("1.9.1 <- @knowhow/server (range ^1.9.1)");
      expect(error.message).toContain("1.9.4 <- @knowhow/llm-provider (range ^1.9.1)");
    }
  });

  it("fails loudly when the resolver yields an empty/invalid version", () => {
    const occs = occurrences({
      pg: [{ pkg: "@knowhow/server", dir: "/ws/apps/server", range: "^8.22.0" }],
    });
    expect(() => pinVersions(occs, () => undefined)).toThrow(/empty\/invalid installed version/);
  });

  it("propagates resolver failures (unresolvable dep)", () => {
    const occs = occurrences({
      ghost: [{ pkg: "@knowhow/server", dir: "/ws/apps/server", range: "^1.0.0" }],
    });
    expect(() =>
      pinVersions(occs, () => {
        throw new Error("cannot resolve ghost from /ws/apps/server");
      }),
    ).toThrow(/cannot resolve ghost/);
  });
});

describe("findPackageJsonsIn", () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns the package.json directly in dir when present", () => {
    writePackageJson(tmpDir, "@knowhow/direct");
    expect(findPackageJsonsIn(tmpDir)).toEqual([path.join(tmpDir, "package.json")]);
  });

  it("falls back one level down when dir itself has no package.json (e.g. packages/connectors/*)", () => {
    writePackageJson(path.join(tmpDir, "confluence"), "@knowhow/connectors-confluence");
    writePackageJson(path.join(tmpDir, "slack"), "@knowhow/connectors-slack");
    mkdirSync(path.join(tmpDir, "empty-sibling"), { recursive: true });
    expect(findPackageJsonsIn(tmpDir).sort()).toEqual(
      [
        path.join(tmpDir, "confluence", "package.json"),
        path.join(tmpDir, "slack", "package.json"),
      ].sort(),
    );
  });

  it("returns empty when neither dir nor any subdirectory has a package.json", () => {
    mkdirSync(path.join(tmpDir, "not-a-package"), { recursive: true });
    expect(findPackageJsonsIn(tmpDir)).toEqual([]);
  });
});

describe("resolveViaPackageJsonSubpath", () => {
  it("returns the version read from the resolved package.json", () => {
    const tmpDir = makeTmpDir();
    try {
      const pkgJsonPath = path.join(tmpDir, "package.json");
      writeFileSync(pkgJsonPath, JSON.stringify({ name: "fake-dep", version: "1.2.3" }));
      const req = { resolve: () => pkgJsonPath };
      expect(resolveViaPackageJsonSubpath(req, "fake-dep")).toBe("1.2.3");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns undefined when req.resolve throws (exports-field blocked the subpath)", () => {
    const req = {
      resolve: () => {
        throw new Error("Cannot find module 'fake-dep/package.json'");
      },
    };
    expect(resolveViaPackageJsonSubpath(req, "fake-dep")).toBeUndefined();
  });

  it("returns undefined when the resolved package.json has no version field", () => {
    const tmpDir = makeTmpDir();
    try {
      const pkgJsonPath = path.join(tmpDir, "package.json");
      writeFileSync(pkgJsonPath, JSON.stringify({ name: "fake-dep" }));
      const req = { resolve: () => pkgJsonPath };
      expect(resolveViaPackageJsonSubpath(req, "fake-dep")).toBeUndefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("resolveViaNodeModulesWalk", () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("finds the package.json in fromDir's own node_modules", () => {
    const fromDir = path.join(tmpDir, "packages", "server");
    writePackageJson(path.join(fromDir, "node_modules", "fake-dep"), "fake-dep", { version: "9.9.9" });
    expect(resolveViaNodeModulesWalk("fake-dep", fromDir)).toBe("9.9.9");
  });

  it("walks up to an ancestor directory's node_modules when fromDir's own has none", () => {
    const fromDir = path.join(tmpDir, "packages", "server", "src", "app");
    mkdirSync(fromDir, { recursive: true });
    writePackageJson(path.join(tmpDir, "packages", "node_modules", "fake-dep"), "fake-dep", { version: "2.0.0" });
    expect(resolveViaNodeModulesWalk("fake-dep", fromDir)).toBe("2.0.0");
  });

  it("skips a node_modules/<dep>/package.json whose name field doesn't match depName", () => {
    const fromDir = path.join(tmpDir, "packages", "server");
    // scoped package layout: node_modules/fake-dep exists but is a decoy with a mismatched name
    writePackageJson(path.join(fromDir, "node_modules", "fake-dep"), "some-other-name", { version: "1.0.0" });
    writePackageJson(path.join(tmpDir, "node_modules", "fake-dep"), "fake-dep", { version: "3.0.0" });
    expect(resolveViaNodeModulesWalk("fake-dep", fromDir)).toBe("3.0.0");
  });

  it("returns undefined when no matching package.json exists anywhere up the tree", () => {
    const fromDir = path.join(tmpDir, "packages", "server");
    mkdirSync(fromDir, { recursive: true });
    expect(resolveViaNodeModulesWalk("totally-unresolvable-fake-dep-xyz", fromDir)).toBeUndefined();
  });
});

describe("resolveViaEntryPointWalk", () => {
  it("walks up from the resolved entry point to the package.json whose name matches", () => {
    const tmpDir = makeTmpDir();
    try {
      const entry = path.join(tmpDir, "fake-dep", "dist", "index.js");
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, "module.exports = {};");
      writePackageJson(path.join(tmpDir, "fake-dep"), "fake-dep", { version: "5.5.5" });
      const req = { resolve: () => entry };
      expect(resolveViaEntryPointWalk(req, "fake-dep", tmpDir)).toBe("5.5.5");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws a clear error when req.resolve itself fails", () => {
    const req = {
      resolve: () => {
        throw new Error("Cannot find module 'fake-dep'");
      },
    };
    expect(() => resolveViaEntryPointWalk(req, "fake-dep", "/some/dir")).toThrow(
      /cannot resolve fake-dep from \/some\/dir/,
    );
  });

  it("throws when no ancestor package.json named depName is found walking up from the entry point", () => {
    const tmpDir = makeTmpDir();
    try {
      const entry = path.join(tmpDir, "fake-dep", "dist", "index.js");
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, "module.exports = {};");
      // no package.json named "fake-dep" anywhere up the tree
      const req = { resolve: () => entry };
      expect(() => resolveViaEntryPointWalk(req, "fake-dep", tmpDir)).toThrow(
        /found no package\.json named "fake-dep"/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("resolveInstalledVersion", () => {
  it("falls through to the node_modules walk when the package.json subpath tier can't resolve a real dep", () => {
    const tmpDir = makeTmpDir();
    try {
      const fromDir = path.join(tmpDir, "packages", "server");
      writePackageJson(path.join(fromDir, "node_modules", "totally-unresolvable-fake-dep-xyz"), "totally-unresolvable-fake-dep-xyz", {
        version: "7.7.7",
      });
      expect(resolveInstalledVersion("totally-unresolvable-fake-dep-xyz", fromDir)).toBe("7.7.7");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws a clear, actionable error when a dep can't be resolved by any of the three tiers", () => {
    const tmpDir = makeTmpDir();
    try {
      const fromDir = path.join(tmpDir, "packages", "server");
      mkdirSync(fromDir, { recursive: true });
      expect(() => resolveInstalledVersion("totally-unresolvable-fake-dep-xyz", fromDir)).toThrow(
        /cannot resolve totally-unresolvable-fake-dep-xyz/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// --- characterization tests for main()'s extracted helpers (added alongside
// the S3776 cognitive-complexity refactor that extracted them from a single
// ~300-line orchestration function with zero test coverage of its own).

describe("resolveBuildTarget", () => {
  it("answers ok:false with a usage message when no app is named", () => {
    expect(resolveBuildTarget(["node", "x"], {})).toEqual({ ok: false, message: "usage: node tools/build-bundle.mjs <appName>" });
  });

  it("takes the app from argv first, then APP_NAME", () => {
    expect(resolveBuildTarget(["node", "x", "admin"], { APP_NAME: "server" })).toEqual({ ok: true, appName: "admin" });
    expect(resolveBuildTarget(["node", "x"], { APP_NAME: "server" })).toEqual({ ok: true, appName: "server" });
  });
});

describe("collectWorkspacePackagesByName", () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keys the map by package name and merges dependencies/optionalDependencies/peerDependencies", () => {
    const pkgPath = path.join(tmpDir, "pkg-a", "package.json");
    writePackageJson(path.dirname(pkgPath), "@knowhow/pkg-a", {
      dependencies: { react: "^18.0.0" },
      optionalDependencies: { sharp: "^0.33.0" },
      peerDependencies: { typescript: "^5.0.0" },
    });
    const byName = collectWorkspacePackagesByName([pkgPath]);
    expect(byName.get("@knowhow/pkg-a")).toEqual({
      dir: path.dirname(pkgPath),
      deps: { react: "^18.0.0", sharp: "^0.33.0", typescript: "^5.0.0" },
    });
  });

  it("skips a package.json with no name field", () => {
    const pkgPath = path.join(tmpDir, "unnamed", "package.json");
    mkdirSync(path.dirname(pkgPath), { recursive: true });
    writeFileSync(pkgPath, JSON.stringify({ version: "1.0.0" }));
    expect(collectWorkspacePackagesByName([pkgPath]).size).toBe(0);
  });
});

describe("walkDependencyGraph", () => {
  it("visits transitive @knowhow/* deps and collects third-party occurrences", () => {
    const byName = new Map([
      ["@knowhow/leaf", { dir: "/repo/packages/leaf", deps: { chalk: "^5.0.0" } }],
    ]);
    const { visitedModules, thirdPartyOccurrences } = walkDependencyGraph(
      "@knowhow/app",
      "/repo/apps/app",
      { "@knowhow/leaf": "workspace:*", esbuild: "^0.24.0" },
      byName,
    );
    expect([...visitedModules.keys()].sort()).toEqual(["@knowhow/app", "@knowhow/leaf"]);
    expect(thirdPartyOccurrences.get("esbuild")).toEqual([{ pkg: "@knowhow/app", dir: "/repo/apps/app", range: "^0.24.0" }]);
    expect(thirdPartyOccurrences.get("chalk")).toEqual([{ pkg: "@knowhow/leaf", dir: "/repo/packages/leaf", range: "^5.0.0" }]);
  });

  it("does not revisit an already-visited package (diamond dependency)", () => {
    const byName = new Map([
      ["@knowhow/shared", { dir: "/repo/packages/shared", deps: {} }],
      ["@knowhow/mid-a", { dir: "/repo/packages/mid-a", deps: { "@knowhow/shared": "workspace:*" } }],
      ["@knowhow/mid-b", { dir: "/repo/packages/mid-b", deps: { "@knowhow/shared": "workspace:*" } }],
    ]);
    const { visitedModules } = walkDependencyGraph(
      "@knowhow/app",
      "/repo/apps/app",
      { "@knowhow/mid-a": "workspace:*", "@knowhow/mid-b": "workspace:*" },
      byName,
    );
    expect(visitedModules.size).toBe(4);
  });

  it("throws a clear error when a @knowhow/* dep isn't declared by any workspace package.json", () => {
    expect(() => walkDependencyGraph("@knowhow/app", "/repo/apps/app", { "@knowhow/missing": "workspace:*" }, new Map())).toThrow(
      "@knowhow/app depends on @knowhow/missing, but no workspace package.json declares that name",
    );
  });

  it("treats a missing deps object as empty (no third-party occurrences, no throw)", () => {
    const { visitedModules, thirdPartyOccurrences } = walkDependencyGraph("@knowhow/app", "/repo/apps/app", undefined, new Map());
    expect(visitedModules.size).toBe(1);
    expect(thirdPartyOccurrences.size).toBe(0);
  });
});

describe("buildWorkerBundleEsbuildOptions", () => {
  it("builds a standalone, minified, sourcemap-free options object with no define/plugins/metafile", () => {
    const options = buildWorkerBundleEsbuildOptions({
      entryPoint: "/repo/packages/indexing/src/adapters/code-analysis/code-analysis-worker-thread.ts",
      outfile: "/repo/apps/server/dist/runtime-root/apps/server/dist/bundle/code-analysis-worker-thread.js",
      external: ["web-tree-sitter", "tree-sitter-typescript"],
    });
    expect(options).toEqual({
      entryPoints: ["/repo/packages/indexing/src/adapters/code-analysis/code-analysis-worker-thread.ts"],
      outfile: "/repo/apps/server/dist/runtime-root/apps/server/dist/bundle/code-analysis-worker-thread.js",
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      minify: true,
      sourcemap: false,
      logLevel: "info",
      external: ["web-tree-sitter", "tree-sitter-typescript"],
    });
  });
});

describe("copyModuleGraphIfPresent", () => {
  let root;
  let runtimeRoot;
  beforeEach(() => {
    root = makeTmpDir();
    runtimeRoot = makeTmpDir();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(runtimeRoot, { recursive: true, force: true });
  });

  it("copies tools/module-graph.json into the runtime root when present", () => {
    mkdirSync(path.join(root, "tools"), { recursive: true });
    writeFileSync(path.join(root, "tools", "module-graph.json"), '{"modules":[]}');
    copyModuleGraphIfPresent(runtimeRoot, root);
    expect(readFileSync(path.join(runtimeRoot, "tools", "module-graph.json"), "utf8")).toBe('{"modules":[]}');
  });

  it("does nothing when tools/module-graph.json is absent", () => {
    copyModuleGraphIfPresent(runtimeRoot, root);
    expect(existsSync(path.join(runtimeRoot, "tools"))).toBe(false);
  });
});

describe("copyModuleMigrations", () => {
  let root;
  let runtimeRoot;
  beforeEach(() => {
    root = makeTmpDir();
    runtimeRoot = makeTmpDir();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(runtimeRoot, { recursive: true, force: true });
  });

  it("copies only *.sql files from a reachable module's migrations directory", () => {
    const moduleDir = path.join(root, "packages", "indexing");
    const migrationsDir = path.join(moduleDir, "src", "adapters", "postgres", "migrations");
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(path.join(migrationsDir, "0001_init.sql"), "CREATE TABLE t();");
    writeFileSync(path.join(migrationsDir, "README.md"), "not a migration");

    copyModuleMigrations(new Map([["@knowhow/indexing", moduleDir]]), "@knowhow/app", runtimeRoot, root);

    const destDir = path.join(runtimeRoot, "packages", "indexing", "src", "adapters", "postgres", "migrations");
    expect(readFileSync(path.join(destDir, "0001_init.sql"), "utf8")).toBe("CREATE TABLE t();");
    expect(existsSync(path.join(destDir, "README.md"))).toBe(false);
  });

  it("skips the app's own module (no migrations directory to copy)", () => {
    const appDir = path.join(root, "apps", "server");
    const migrationsDir = path.join(appDir, "src", "adapters", "postgres", "migrations");
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(path.join(migrationsDir, "0001_init.sql"), "CREATE TABLE t();");

    copyModuleMigrations(new Map([["@knowhow/app", appDir]]), "@knowhow/app", runtimeRoot, root);

    expect(existsSync(path.join(runtimeRoot, "apps"))).toBe(false);
  });

  it("skips a module with no migrations directory at all", () => {
    const moduleDir = path.join(root, "packages", "search");
    mkdirSync(moduleDir, { recursive: true });
    expect(() => copyModuleMigrations(new Map([["@knowhow/search", moduleDir]]), "@knowhow/app", runtimeRoot, root)).not.toThrow();
    expect(existsSync(path.join(runtimeRoot, "packages"))).toBe(false);
  });
});

describe("copyBundleAssets", () => {
  let root;
  let runtimeRoot;
  beforeEach(() => {
    root = makeTmpDir();
    runtimeRoot = makeTmpDir();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(runtimeRoot, { recursive: true, force: true });
  });

  it("copies a present asset to its declared destination", () => {
    mkdirSync(path.join(root, "packages", "marketing", "out"), { recursive: true });
    writeFileSync(path.join(root, "packages", "marketing", "out", "index.html"), "<html></html>");
    const appPkg = {
      name: "@knowhow/server",
      knowhow: { bundleAssets: [{ from: "packages/marketing/out", to: "packages/marketing/out", required: true }] },
    };

    const result = copyBundleAssets(appPkg, runtimeRoot, root);

    expect(result).toEqual({ ok: true });
    expect(readFileSync(path.join(runtimeRoot, "packages", "marketing", "out", "index.html"), "utf8")).toBe("<html></html>");
  });

  it("answers ok:false naming the missing required asset, without throwing or copying anything", () => {
    const appPkg = {
      name: "@knowhow/server",
      knowhow: { bundleAssets: [{ from: "packages/marketing/out", to: "packages/marketing/out", required: true }] },
    };

    const result = copyBundleAssets(appPkg, runtimeRoot, root);

    expect(result.ok).toBe(false);
    expect(result.message).toContain("packages/marketing/out");
    expect(result.message).toContain("required bundle asset");
    expect(existsSync(path.join(runtimeRoot, "packages"))).toBe(false);
  });

  it("skips a missing optional asset and still answers ok:true", () => {
    const appPkg = {
      name: "@knowhow/server",
      knowhow: { bundleAssets: [{ from: "packages/optional/out", to: "packages/optional/out", required: false }] },
    };

    expect(copyBundleAssets(appPkg, runtimeRoot, root)).toEqual({ ok: true });
  });
});

describe("writeRuntimeManifests", () => {
  let root;
  let runtimeRoot;
  beforeEach(() => {
    root = makeTmpDir();
    runtimeRoot = makeTmpDir();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(runtimeRoot, { recursive: true, force: true });
  });

  it("writes a runtime package.json with the pinned dependencies", () => {
    writeRuntimeManifests({ appName: "server", pinnedDeps: { esbuild: "0.24.0" }, runtimeRoot, root });

    const runtimePkg = JSON.parse(readFileSync(path.join(runtimeRoot, "package.json"), "utf8"));
    expect(runtimePkg).toEqual({
      name: "@knowhow/server-runtime",
      private: true,
      type: "module",
      dependencies: { esbuild: "0.24.0" },
    });
  });

  it("writes a runtime pnpm-workspace.yaml with both allowBuilds and onlyBuiltDependencies when the root file declares both", () => {
    writeFileSync(
      path.join(root, "pnpm-workspace.yaml"),
      "allowBuilds:\n  esbuild: true\nonlyBuiltDependencies:\n  - esbuild\n",
    );

    writeRuntimeManifests({ appName: "server", pinnedDeps: {}, runtimeRoot, root });

    expect(existsSync(path.join(runtimeRoot, "pnpm-workspace.yaml"))).toBe(true);
  });

  it("writes onlyBuiltDependencies alone (with a console.warn) when the root file has no allowBuilds map", () => {
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "onlyBuiltDependencies:\n  - esbuild\n");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    writeRuntimeManifests({ appName: "server", pinnedDeps: {}, runtimeRoot, root });

    expect(existsSync(path.join(runtimeRoot, "pnpm-workspace.yaml"))).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("no allowBuilds map"));
    warnSpy.mockRestore();
  });

  it("writes no runtime pnpm-workspace.yaml (with a console.warn) when the root file has no onlyBuiltDependencies key", () => {
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    writeRuntimeManifests({ appName: "server", pinnedDeps: {}, runtimeRoot, root });

    expect(existsSync(path.join(runtimeRoot, "pnpm-workspace.yaml"))).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("has no onlyBuiltDependencies key"));
    warnSpy.mockRestore();
  });

  it("writes no runtime pnpm-workspace.yaml (with a console.warn) when the root has no pnpm-workspace.yaml at all", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    writeRuntimeManifests({ appName: "server", pinnedDeps: {}, runtimeRoot, root });

    expect(existsSync(path.join(runtimeRoot, "pnpm-workspace.yaml"))).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("no pnpm-workspace.yaml found"));
    warnSpy.mockRestore();
  });
});
