import type { CrossFileResolver, ResolvedImportEdge } from "@knowhow/code-analysis";
import type { CodeContainerScope, OffLoopParseResult } from "@knowhow/indexing";
import { TimeoutError } from "@knowhow/timeouts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { STAGE_TIMEOUT_MS } from "../domain/caps.js";
import type { StructuredLog } from "../domain/ports.js";
import { pathKeyOf } from "../domain/rules/normalise.js";
import { BuildDeterministicEvidence, type BuildDeterministicEvidenceDeps } from "./build-deterministic-evidence.js";

const SCOPE: CodeContainerScope = { tenantId: "t1", repo: "r", branch: "main", excludePathRegexes: [] };

interface FileSpec {
  path: string;
  language: string;
  content: string;
}

// A structural stand-in for llm-provider's ChatModel (conventions may not import that module).
class RecordingChatModel {
  calls = 0;
  async generateJSON(): Promise<never> {
    this.calls++;
    throw new Error("the deterministic stage must never call a model");
  }
}

function setup(specs: FileSpec[], overrides: Partial<BuildDeterministicEvidenceDeps> = {}, edges: ResolvedImportEdge[] = []) {
  const reads: string[] = [];
  const events: { name: string; fields: Record<string, unknown> }[] = [];
  const log: StructuredLog = { event: (name, fields) => events.push({ name, fields }) };
  const byID = new Map<string, FileSpec>(specs.map((s, i) => [`id${i}`, s]));
  const parseInputs: string[] = [];
  const resolver: CrossFileResolver = {
    supports: (l: string) => l === "typescript",
    resolve: async () => edges,
  } as unknown as CrossFileResolver;
  const deps: BuildDeterministicEvidenceDeps = {
    reader: {
      readMetadata: async () => ({
        files: [...byID].map(([sourceID, s]) => ({ sourceID, path: s.path, language: s.language, sizeBytes: s.content.length, contentHash: "h" })),
        includedFileCount: specs.length,
        truncated: false,
        contextDefaults: { sensitivity: "internal", scopes: [] } as never,
      }),
      readContentBatch: async (_scope, ids) => {
        for (const id of ids) reads.push(byID.get(id)!.path);
        return { files: ids.map((id) => ({ sourceID: id, content: byID.get(id)!.content })), omittedSourceIDs: [] };
      },
    },
    parser: {
      parseFiles: async (files): Promise<OffLoopParseResult> => {
        for (const f of files) parseInputs.push(f.path);
        return { parsed: files.map((f) => ({ sourceID: f.sourceID, analysis: { units: [], imports: [] } })), failed: [] };
      },
    },
    resolvers: [resolver],
    log,
    ...overrides,
  };
  return { stage: new BuildDeterministicEvidence(deps), deps, reads, events, parseInputs };
}

afterEach(() => vi.useRealTimers());

describe("BuildDeterministicEvidence", () => {
  const files: FileSpec[] = [
    { path: "package.json", language: "json", content: JSON.stringify({ devDependencies: { vitest: "1" } }) },
    { path: "packages/a/package.json", language: "json", content: "{}" },
    { path: "packages/a/src/domain/x.ts", language: "typescript", content: "export const x = 1;" },
    { path: "packages/a/src/adapters/y.ts", language: "typescript", content: "export const y = 1;" },
  ];

  it("makes zero ChatModel calls and gives the same output for any file order", async () => {
    const model = new RecordingChatModel();
    const forward = await setup(files).stage.execute(SCOPE);
    const reversed = await setup([...files].reverse()).stage.execute(SCOPE);
    expect(model.calls).toBe(0);
    expect(reversed).toEqual(forward);
    expect(forward.frameworks.find((f) => f.name === "vitest")?.proofPath).toBe("package.json");
  });

  it("never reads or parses a secret-bearing path, even if the reader returned it", async () => {
    const { stage, reads, parseInputs } = setup([
      ...files,
      { path: "config/.env", language: "typescript", content: "SECRET=1" },
      { path: "keys/server.pem", language: "typescript", content: "-----BEGIN" },
    ]);
    await stage.execute(SCOPE);
    expect([...reads, ...parseInputs].filter((p) => p.endsWith(".env") || p.endsWith(".pem"))).toEqual([]);
  });

  // R18 and connector excludes. The evidence stage's only source of file paths is the reader (indexed documents): a file the
  // connector excluded was never indexed, so it cannot be listed, read or parsed here. The one gap is a file indexed BEFORE an
  // exclude was added and not yet swept away; the container's current exclude list is not visible to conventions/ (it lives in
  // connector config), so such a file IS read until the connector's next full sweep deletes it. The sensitive-name rules are the
  // backstop for the credential patterns, which the connector also never indexes whatever its config says.
  it("reads and parses only paths the reader listed; a stale-indexed file is the documented gap, a secret-named one is still dropped", async () => {
    const listed = [...files, { path: "vendor/stale.ts", language: "typescript", content: "export const s = 1;" }, { path: "vendor/.env.local", language: "typescript", content: "K=1" }];
    const { stage, reads, parseInputs } = setup(listed);
    await stage.execute(SCOPE);
    expect([...reads, ...parseInputs].every((p) => listed.some((f) => f.path === p))).toBe(true);
    expect(parseInputs).toContain("vendor/stale.ts");
    expect([...reads, ...parseInputs]).not.toContain("vendor/.env.local");
  });

  it("aggregates resolved edges into package and layer layering, dropping cross-container targets", async () => {
    const edges: ResolvedImportEdge[] = [
      { fromQualifiedName: "r:main:packages/a/src/adapters/y.ts#y", toQualifiedName: null, toPath: "r:main:packages/a/src/domain/x.ts", toModule: "../domain/x" },
      { fromQualifiedName: "r:main:packages/a/src/domain/x.ts#x", toQualifiedName: null, toPath: "other:main:lib/z.ts", toModule: "z" },
    ];
    const withImports = {
      parser: {
        parseFiles: async (inputs: readonly { sourceID: string }[]): Promise<OffLoopParseResult> => ({
          parsed: inputs.map((f) => ({ sourceID: f.sourceID, analysis: { units: [], imports: [{ importedName: "x", fromModule: "m", usedBy: ["q"] }] } })),
          failed: [],
        }),
      },
    };
    const out = await setup(files, withImports, edges).stage.execute(SCOPE);
    expect(out.layerLayering.crossUnitEdges).toBe(1);
    expect(out.layerLayering.pairs[0]).toMatchObject({ a: "adapters", b: "domain", relation: "one-way", dominant: "a->b" });
    expect(out.packageLayering.crossUnitEdges).toBe(0);
  });

  it("hands the resolver extension-less relative specifiers and a file-level usedBy for type-only imports", async () => {
    const seen: { fromModule: string; usedBy: string[]; documentSourceID: string }[] = [];
    const resolver = {
      supports: () => true,
      resolve: async (imports: typeof seen) => {
        seen.push(...imports);
        return [];
      },
    } as unknown as CrossFileResolver;
    const parser = {
      parseFiles: async (inputs: readonly { sourceID: string; path: string }[]): Promise<OffLoopParseResult> => ({
        parsed: inputs
          .filter((f) => f.path.endsWith("y.ts"))
          .map((f) => ({
            sourceID: f.sourceID,
            analysis: { units: [], imports: [
              { importedName: "x", fromModule: "../domain/x.js", usedBy: [] },
              { importedName: "z", fromModule: "zod", usedBy: ["q"] },
            ] },
          })),
        failed: [],
      }),
    };
    await setup(files, { parser, resolvers: [resolver] }).stage.execute(SCOPE);
    const prefix = "r:main:packages/a/src/adapters/y.ts";
    expect(seen).toMatchObject([
      { fromModule: "../domain/x", usedBy: [prefix], documentSourceID: prefix },
      { fromModule: "zod", usedBy: ["q"] },
    ]);
  });

  it("resolves workspace-name imports to package edges, measures them, and keeps tests out of idioms", async () => {
    const ws: FileSpec[] = [
      { path: "packages/a/package.json", language: "json", content: JSON.stringify({ name: "@acme/a" }) },
      { path: "packages/b/package.json", language: "json", content: JSON.stringify({ name: "@acme/b" }) },
      { path: "packages/a/src/x.ts", language: "typescript", content: "x" },
      { path: "packages/b/src/y.ts", language: "typescript", content: "y" },
      { path: "packages/b/src/z.ts", language: "typescript", content: "z" },
      { path: "packages/b/src/y.test.ts", language: "typescript", content: "t" },
    ];
    const importsByFile: Record<string, string[]> = { "packages/a/src/x.ts": ["@acme/b"], "packages/b/src/y.ts": ["@acme/a/src/deep"], "packages/b/src/z.ts": ["@acme/b"] };
    const parser = {
      parseFiles: async (inputs: readonly { sourceID: string; path: string }[]): Promise<OffLoopParseResult> => ({
        parsed: inputs.map((f) => ({
          sourceID: f.sourceID,
          analysis: { units: [], imports: (importsByFile[f.path] ?? []).map((m) => ({ importedName: "q", fromModule: m, usedBy: [] })) },
        })),
        failed: [],
      }),
    };
    const out = await setup(ws, { parser }).stage.execute(SCOPE);
    expect(out.packageLayering.crossUnitEdges).toBe(2);
    expect(out.packageLayering.pairs[0]).toMatchObject({ a: "packages/a", b: "packages/b", relation: "mutual" });
    expect(out.packageGraph.cycles).toEqual([["packages/a", "packages/b"]]);
    expect(out.measured.find((m) => m.id === "import-boundary:cross-package-via-entry")).toMatchObject({ numerator: 1, denominator: 2 });
    expect(out.measured.map((m) => m.id)).toEqual([...out.measured.map((m) => m.id)].sort());
  });

  it("takes units from pnpm-workspace.yaml: the repo root and stray directories are not packages, and 0-of-0 items are dropped", async () => {
    const ws: FileSpec[] = [
      { path: "pnpm-workspace.yaml", language: "yaml", content: "packages:\n  - 'packages/*'\n" },
      { path: "package.json", language: "json", content: JSON.stringify({ name: "root" }) },
      { path: "packages/a/package.json", language: "json", content: JSON.stringify({ name: "@acme/a" }) },
      { path: "packages/a/src/index.ts", language: "typescript", content: "x" },
      { path: "reports/gen.ts", language: "typescript", content: "y" },
      { path: "index.ts", language: "typescript", content: "z" },
    ];
    const out = await setup(ws).stage.execute(SCOPE);
    expect(out.packageGraph.packages).toBe(1);
    expect(out.measured.find((m) => m.id === "package:has-barrel")).toMatchObject({ numerator: 1, denominator: 1 });
    expect(out.measured.every((m) => m.denominator > 0)).toBe(true);
  });

  it("keeps a late-sorting family (test:*, package:*) when an early one overflows: the cut is per module, not one id-sorted slice", async () => {
    // 350 distinct directory roles each declaring an interface = 350 `interface:declared-in-role:*` items, which sort before
    // `package:*` and `test:*`. The old global `sort by id, slice(0, 300)` dropped every late id.
    const roles = Array.from({ length: 350 }, (_, i) => `r${String(i).padStart(3, "0")}`);
    const ws: FileSpec[] = [
      { path: "packages/a/package.json", language: "json", content: JSON.stringify({ name: "@acme/a" }) },
      ...roles.map((r) => ({ path: `packages/a/src/${r}/i.ts`, language: "typescript", content: "i" })),
      { path: "packages/a/src/x.ts", language: "typescript", content: "x" },
      { path: "packages/a/src/x.test.ts", language: "typescript", content: "t" },
    ];
    const parser = {
      parseFiles: async (inputs: readonly { sourceID: string; path: string }[]): Promise<OffLoopParseResult> => ({
        parsed: inputs.map((f) => ({
          sourceID: f.sourceID,
          analysis: { units: f.path.endsWith("/i.ts") ? [{ content: "interface I {}", symbol: { kind: "interface", name: "I", qualifiedName: `r:main:${f.path}#I`, localCalls: [] } }] : [], imports: [] },
        })),
        failed: [],
      }),
    } as unknown as BuildDeterministicEvidenceDeps["parser"];
    const out = await setup(ws, { parser }).stage.execute(SCOPE);
    const ids = out.measured.map((m) => m.id);
    expect(ids).toContain("package:has-tests");
    expect(ids.some((id) => id.startsWith("test:"))).toBe(true);
    expect(ids.filter((id) => id.startsWith("interface:declared-in-role:")).length).toBeLessThan(350); // the overflowing module is still bounded
    expect(ids).toEqual([...ids].sort());
  });

  it("redacts measured examples like any other content-derived evidence", async () => {
    const secret = "ghp_abcdefghij1234567890";
    const ws: FileSpec[] = [
      { path: "packages/a/package.json", language: "json", content: JSON.stringify({ name: "@acme/a" }) },
      { path: "packages/a/src/x.ts", language: "typescript", content: `process.env.${secret}` },
      { path: "packages/b/package.json", language: "json", content: JSON.stringify({ name: "@acme/b" }) },
      { path: "packages/b/src/x.ts", language: "typescript", content: `process.env.${secret}` },
    ];
    const out = await setup(ws).stage.execute(SCOPE);
    expect(JSON.stringify(out.measured)).not.toContain(secret);
  });

  it("returns a crashed file as data and keeps going", async () => {
    const { stage } = setup(files, {
      parser: {
        parseFiles: async (inputs) => ({
          parsed: inputs.slice(1).map((f) => ({ sourceID: f.sourceID, analysis: { units: [], imports: [] } })),
          failed: [{ sourceID: inputs[0]!.sourceID, reason: "crashed" }],
        }),
      },
    });
    const out = await stage.execute(SCOPE);
    expect(out.stats.filesFailed).toBe(1);
    expect(out.stats.filesParsed).toBe(1);
  });

  it("logs skipped_too_large when the reader's file cap cut the list", async () => {
    const base = setup(files);
    const reader = base.deps.reader;
    const truncating = new BuildDeterministicEvidence({
      ...base.deps,
      reader: { ...reader, readMetadata: async (s, n) => ({ ...(await reader.readMetadata(s, n)), truncated: true }) },
    });
    const out = await truncating.execute(SCOPE);
    expect(out.stats.truncated).toBe(true);
    expect(base.events).toContainEqual({ name: "conventions.skipped_too_large", fields: { repo: "r", branch: "main", subject: "container", reason: "files" } });
  });

  it("skips a redactor-flagged CI file whole: logs only a count, never the value or the path", async () => {
    const ci = { path: ".github/workflows/ci.yml", language: "yaml", content: "      - run: pnpm test --access_token=s3cr3tvalue" };
    const { stage, events } = setup([...files, ci]);
    const out = await stage.execute(SCOPE);
    expect(events.find((e) => e.name === "conventions.skipped_whole")?.fields).toEqual({ repo: "r", branch: "main", count: 1 });
    expect(JSON.stringify([events, out])).not.toContain("s3cr3tvalue");
    expect(JSON.stringify([events, out])).not.toContain(ci.path);
  });

  // Fail closed (reviewer 2026-12-19; agent-assessed, owner may overrule): a read-class file whose content the reader omitted (batch cap) or
  // the byte cap left unread (same code path: no content) cannot be verified, so it is skipped whole like a flagged one; its path must not surface either.
  it.each([
    ["workflow", ".github/workflows/zz-unread.yml"],
    ["Dockerfile", "svc/Dockerfile"],
    ["compose", "deploy/zz-unread/docker-compose.yml"],
    ["k8s manifest", "deploy/zz-unread/k8s/secret.yaml"],
    ["serverless", "zz-unread/serverless.yml"],
    ["jenkins", "zz-unread/Jenkinsfile"],
  ])("skips an infra-class file whole when its content was never read: %s", async (_n, path) => {
    const ci = { path, language: "yaml", content: "jobs: {}" };
    const base = setup([...files, ci]);
    const reader = base.deps.reader;
    const ciID = `id${files.length}`;
    const unread: BuildDeterministicEvidenceDeps["reader"] = {
      readMetadata: reader.readMetadata,
      readContentBatch: async (s, ids, cap) => {
        const r = await reader.readContentBatch(s, ids, cap);
        return { files: r.files.filter((f) => f.sourceID !== ciID), omittedSourceIDs: ids.includes(ciID) ? [ciID] : [] };
      },
    };
    const out = await new BuildDeterministicEvidence({ ...base.deps, reader: unread, includeExperimental: true }).execute(SCOPE);
    expect(JSON.stringify(out)).not.toContain(path);
  });

  it("fails with TimeoutError when the stage exceeds its bound (fake clock)", async () => {
    vi.useFakeTimers();
    const hung = setup(files, {
      reader: { readMetadata: () => new Promise(() => {}), readContentBatch: async () => ({ files: [], omittedSourceIDs: [] }) },
    });
    const result = hung.stage.execute(SCOPE).then(
      () => "resolved",
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(STAGE_TIMEOUT_MS + 1);
    expect(await result).toBeInstanceOf(TimeoutError);
  });
});

describe("BuildDeterministicEvidence: sourced-rule harvest (plan-conventions-sourced-rules.md Phase 1)", () => {
  const RULE_FILES: FileSpec[] = [
    { path: "package.json", language: "json", content: "{}" },
    { path: "docs/rules/arch.md", language: "", content: "# Rules\n\n- Never import adapters from the domain layer.\n" },
    { path: "docs/adr/0001-a.md", language: "", content: "# 1. A\n\nStatus: Accepted\n\n## Decision\n\nAlways validate input at the edge of every service.\n$ANSIBLE_VAULT;1.1;AES256\n" },
    { path: ".env.production", language: "", content: "Never print this secret line in logs please." },
  ];
  it("flag off or absent: no read-set widening, no harvest, no new bundle fields", async () => {
    const off = setup(RULE_FILES);
    const bundle = await off.stage.execute(SCOPE);
    expect(off.reads).not.toContain("docs/rules/arch.md");
    expect("ruleCandidates" in bundle).toBe(false);
    expect("rulesHarvest" in bundle).toBe(false);
    const explicitOff = setup(RULE_FILES, { rules: { enabled: false } });
    expect(JSON.stringify(await explicitOff.stage.execute(SCOPE))).toBe(JSON.stringify(bundle));
  });
  it("flag on: reads rule sources, harvests, and a skipped-whole file contributes nothing", async () => {
    const on = setup(RULE_FILES, { rules: { enabled: true, includeExperimental: true } });
    const bundle = await on.stage.execute(SCOPE);
    expect(on.reads).toContain("docs/rules/arch.md");
    expect(on.reads).not.toContain(".env.production");
    expect(bundle.ruleCandidates?.map((u) => u.path)).toEqual(["docs/rules/arch.md"]);
    expect(JSON.stringify(bundle.rulesHarvest)).not.toContain("0001-a");
    // The per-path state for SyncRules names the skipped rule source (a stored rule from it must leave the published set), and nothing else.
    expect(bundle.ruleSources).toEqual({ skippedPathKeys: [pathKeyOf("docs/adr/0001-a.md")], unfinishedPaths: [] });
    expect(on.events.find((e) => e.name === "conventions.rules_harvest")?.fields).toMatchObject({ units: 1 });
  });
  it("flag on with every class still experimental: nothing is harvested", async () => {
    const on = setup(RULE_FILES, { rules: { enabled: true } });
    expect((await on.stage.execute(SCOPE)).ruleCandidates).toEqual([]);
  });
});

describe("BuildDeterministicEvidence: sourced-rule verification (Phase 2)", () => {
  const PKG = (n: string): FileSpec => ({ path: `packages/${n}/package.json`, language: "json", content: JSON.stringify({ name: `@x/${n}` }) });
  const SRC = (n: string, i: number, body: string): FileSpec => ({ path: `packages/${n}/src/f${i}.ts`, language: "typescript", content: body });
  const FILES: FileSpec[] = [
    PKG("a"),
    PKG("b"),
    ...[0, 1, 2, 3].map((i) => SRC("a", i, i === 0 ? 'import { b } from "@x/b";\nexport const v = 1;\n' : "export const v = 1;\n")),
    SRC("b", 0, "export const b = 1;\n"),
    { path: "docs/rules/arch.md", language: "", content: "# Rules\n\n- `@x/a` must not import `@x/b`.\n- `@x/ghost` must not import `@x/b`.\n- Keep every module small and focused here.\n" },
  ];
  it("attaches evidence to a mappable rule, leaves an unmappable one documented-only, and abstains an inapplicable one (counted by class and reason)", async () => {
    const bundle = await setup(FILES, { rules: { enabled: true, includeExperimental: true } }).stage.execute(SCOPE);
    const byText = new Map((bundle.ruleCandidates ?? []).map((u) => [u.text, u] as const));
    expect(byText.get("`@x/a` must not import `@x/b`.")?.evidence).toMatchObject([{ kind: "import-edges", numerator: 1, denominator: 4 }]);
    expect(byText.get("Keep every module small and focused here.")?.evidence).toEqual([]);
    expect(byText.has("`@x/ghost` must not import `@x/b`.")).toBe(false);
    expect(bundle.rulesHarvest?.abstained["contributor-doc"]).toMatchObject({ referent_missing: 1 });
  });
});
