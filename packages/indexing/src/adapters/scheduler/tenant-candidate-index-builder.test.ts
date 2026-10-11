// Unit coverage for `TenantCandidateIndexBuilder`'s own orchestration logic
// (docs/plans/plan-workstream-d.md Phase 2). Every port faked — `DocumentStore` and every
// `CrossFileResolver` (rule-testing rule 1/4). `resolveContainerNameCollision`'s own tie-break
// logic has its own unit tests already (domain/resolve-container-name-collision.test.ts) — not
// duplicated here; this suite only checks THIS class's own orchestration (which manifests it
// reads, how it dispatches to resolvers, when it logs, what it returns).

import { describe, expect, it, vi } from "vitest";

import type { CodeContainerFile, ContextDefaults } from "../../domain/dtos.js";
import {
  TenantCandidateIndexBuilder,
  type TenantCandidateIndexBuilderOptions,
} from "./tenant-candidate-index-builder.js";

const TENANT_ID = "tenant-1";
const CONTEXT_DEFAULTS: ContextDefaults = { scopes: ["global"], trustTier: 2, sensitivity: "internal" };

function fixtureManifest(overrides: Partial<CodeContainerFile> & Pick<CodeContainerFile, "sourceID" | "documentId" | "path">): CodeContainerFile {
  return {
    language: "json",
    content: "",
    updatedAt: "2026-01-01T00:00:00.000Z",
    contextDefaults: CONTEXT_DEFAULTS,
    assertedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function fakeDocumentStore(
  containersByTenant: Record<string, Array<{ repo: string; branch: string }>>,
  manifestFilesByContainer: Record<string, CodeContainerFile[]>,
): TenantCandidateIndexBuilderOptions["documentStore"] & { manifestCalls: Array<{ repo: string; branch: string; basenames: string[] }> } {
  const manifestCalls: Array<{ repo: string; branch: string; basenames: string[] }> = [];
  return {
    manifestCalls,
    listCodeContainers: vi.fn(async (tenantID: string) => containersByTenant[tenantID] ?? []),
    listCodeContainerManifestFiles: vi.fn(async (_tenantID: string, repo: string, branch: string, basenames: string[]) => {
      manifestCalls.push({ repo, branch, basenames });
      return manifestFilesByContainer[`${repo}#${branch}`] ?? [];
    }),
  };
}

// ASYNC (docs/plans/plan-workstream-d.md Phase 3): `CrossFileResolver.extractCandidateName?()`
// widened to `Promise<string | null>` — every fake here is an async mock function, consistent
// with the port's own widened signature.
function fakeResolver(extractCandidateName: ((content: string) => string | null) | undefined) {
  return {
    supports: () => true,
    resolve: vi.fn(),
    ...(extractCandidateName ? { extractCandidateName: vi.fn(async (content: string) => extractCandidateName(content)) } : {}),
  };
}

describe("TenantCandidateIndexBuilder.build", () => {
  it("returns one candidate per container whose manifest a resolver recognizes", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/a", branch: "main" }, { repo: "acme/b", branch: "main" }] },
      {
        "acme/a#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: '{"name":"pkg-a"}' })],
        "acme/b#main": [fixtureManifest({ sourceID: "s2", documentId: "d2", path: "package.json", content: '{"name":"pkg-b"}' })],
      },
    );
    const resolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver] });

    const candidates = await builder.build(TENANT_ID);

    expect(candidates).toEqual([
      { containerId: "acme/a#main", repo: "acme/a", branch: "main", packageName: "pkg-a", manifestBasename: "package.json" },
      { containerId: "acme/b#main", repo: "acme/b", branch: "main", packageName: "pkg-b", manifestBasename: "package.json" },
    ]);
  });

  it("requests only MANIFEST_BASENAMES (package.json, composer.json, go.mod, pyproject.toml, setup.py) from listCodeContainerManifestFiles", async () => {
    const documentStore = fakeDocumentStore({ [TENANT_ID]: [{ repo: "acme/a", branch: "main" }] }, {});
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [] });

    await builder.build(TENANT_ID);

    expect(documentStore.manifestCalls).toEqual([
      { repo: "acme/a", branch: "main", basenames: ["package.json", "composer.json", "go.mod", "pyproject.toml", "setup.py"] },
    ]);
  });

  // CODE-REVIEW FIX (2026-09-28, second pass): `build()` was widened from a fully sequential loop
  // to a single unbounded `Promise.all` over every container, which — for a tenant with many
  // containers — risks the exact Postgres-pool-exhaustion/worker-thread-storm outcome
  // `ResolutionScheduler.tick()`'s own doc comment says the whole per-container loop is kept
  // sequential specifically to avoid. Proves the fix: concurrent `listCodeContainerManifestFiles`
  // calls never exceed the builder's own fixed cap, even for a tenant with many more containers
  // than the cap, while still preserving `containers`' own input order in the returned array (the
  // property the first test above already pins for the small, sub-cap case).
  it("bounds concurrent manifest reads to a fixed cap regardless of container count, preserving input order", async () => {
    const CONTAINER_COUNT = 20;
    const containers = Array.from({ length: CONTAINER_COUNT }, (_, i) => ({ repo: `acme/repo-${i}`, branch: "main" }));
    let inFlight = 0;
    let maxInFlight = 0;
    const documentStore: TenantCandidateIndexBuilderOptions["documentStore"] = {
      listCodeContainers: vi.fn(async () => containers),
      listCodeContainerManifestFiles: vi.fn(async (_tenantID: string, repo: string, branch: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // A single microtask yield (never a timer — rule-testing.md rule 6, "no sleep-based
        // waits") so every worker slot's own synchronous call into this mock has a chance to run
        // (and increment `inFlight`) before any of them resumes past this point and decrements it
        // — deterministic, not timing-dependent: microtask ordering is guaranteed, not raced.
        await Promise.resolve();
        inFlight--;
        return [fixtureManifest({ sourceID: repo, documentId: repo, path: "package.json", content: JSON.stringify({ name: `${repo}#${branch}` }) })];
      }),
    };
    const resolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver] });

    const candidates = await builder.build(TENANT_ID);

    expect(maxInFlight).toBeLessThan(CONTAINER_COUNT);
    expect(maxInFlight).toBeGreaterThan(1); // still genuinely concurrent, not accidentally serialized
    expect(candidates.map((c) => c.repo)).toEqual(containers.map((c) => c.repo));
  });

  it("returns an empty list when a container has no manifest file at all", async () => {
    const documentStore = fakeDocumentStore({ [TENANT_ID]: [{ repo: "acme/a", branch: "main" }] }, { "acme/a#main": [] });
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [fakeResolver(() => "irrelevant")] });

    expect(await builder.build(TENANT_ID)).toEqual([]);
  });

  it("skips a manifest no registered resolver's extractCandidateName recognizes (returns null)", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/a", branch: "main" }] },
      { "acme/a#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: "not json" })] },
    );
    const resolver = fakeResolver(() => null);
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver] });

    expect(await builder.build(TENANT_ID)).toEqual([]);
  });

  // code-review fix, 2026-09-28: content alone can't distinguish manifest formats (composer.json
  // is, like package.json, plain JSON with a top-level "name" string) — the dispatch loop must
  // give each resolver its manifest's own basename so a resolver can decline a format it doesn't
  // own (see CrossFileResolver.extractCandidateName?()'s own doc comment in
  // packages/code-analysis/src/domain/ports.ts). Regression coverage for the real per-resolver
  // guards lives in each resolver's own test file (e.g.
  // typescript-cross-file-resolver.test.ts's "returns null for composer.json content ... when
  // told the real basename"); this test only proves the orchestrator's own plumbing.
  it("passes the manifest's own basename alongside its content to every resolver's extractCandidateName", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/a", branch: "main" }] },
      { "acme/a#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "nested/composer.json", content: '{"name":"acme/pricing"}' })] },
    );
    const resolver = fakeResolver(() => "irrelevant");
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver] });

    await builder.build(TENANT_ID);

    expect(resolver.extractCandidateName).toHaveBeenCalledWith('{"name":"acme/pricing"}', "composer.json");
  });

  it("skips a resolver with no extractCandidateName and falls through to the next resolver that has one", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/a", branch: "main" }] },
      { "acme/a#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: '{"name":"pkg-a"}' })] },
    );
    const noExtractResolver = fakeResolver(undefined);
    const realResolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [noExtractResolver, realResolver] });

    const candidates = await builder.build(TENANT_ID);

    expect(candidates).toEqual([{ containerId: "acme/a#main", repo: "acme/a", branch: "main", packageName: "pkg-a", manifestBasename: "package.json" }]);
  });

  it("skips an oversized manifest without ever calling extractCandidateName, and fires onManifestSizeCapExceeded", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/a", branch: "main" }] },
      { "acme/a#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: '{"name":"pkg-a"}' })] },
    );
    const resolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const onManifestSizeCapExceeded = vi.fn();
    const builder = new TenantCandidateIndexBuilder({
      documentStore,
      crossFileResolvers: [resolver],
      maxManifestBytes: 1, // smaller than the fixture manifest's own byte length
      onManifestSizeCapExceeded,
    });

    const candidates = await builder.build(TENANT_ID);

    expect(candidates).toEqual([]);
    expect(resolver.extractCandidateName).not.toHaveBeenCalled();
    expect(onManifestSizeCapExceeded).toHaveBeenCalledWith({
      repo: "acme/a",
      branch: "main",
      path: "package.json",
      byteLength: expect.any(Number),
    });
  });

  it("returns every raw candidate undeduped when two containers' manifests share a package name", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/b", branch: "main" }, { repo: "acme/a", branch: "main" }] },
      {
        "acme/b#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: '{"name":"shared"}' })],
        "acme/a#main": [fixtureManifest({ sourceID: "s2", documentId: "d2", path: "package.json", content: '{"name":"shared"}' })],
      },
    );
    const resolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver] });

    const candidates = await builder.build(TENANT_ID);

    // Both raw candidates survive — a consuming resolver's own match-time resolveContainerNameCollision
    // tie-break still needs every candidate visible (this file's own header comment).
    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.containerId).sort()).toEqual(["acme/a#main", "acme/b#main"]);
  });

  it("logs cross-container-name-collision with the lexicographically-smallest containerId as the winner when more than one candidate shares a package name", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/b", branch: "main" }, { repo: "acme/a", branch: "main" }] },
      {
        "acme/b#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: '{"name":"shared"}' })],
        "acme/a#main": [fixtureManifest({ sourceID: "s2", documentId: "d2", path: "package.json", content: '{"name":"shared"}' })],
      },
    );
    const resolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const onCrossContainerNameCollision = vi.fn();
    const builder = new TenantCandidateIndexBuilder({
      documentStore,
      crossFileResolvers: [resolver],
      onCrossContainerNameCollision,
    });

    await builder.build(TENANT_ID);

    expect(onCrossContainerNameCollision).toHaveBeenCalledTimes(1);
    expect(onCrossContainerNameCollision).toHaveBeenCalledWith({
      packageName: "shared",
      candidateContainerIds: ["acme/a#main", "acme/b#main"],
      winningContainerId: "acme/a#main",
    });
  });

  it("does not log a collision when two candidates share a package name but come from different manifest basenames (code-review fix, 2026-09-28)", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/ts-app", branch: "main" }, { repo: "acme/py-app", branch: "main" }] },
      {
        "acme/ts-app#main": [
          fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: '{"name":"shared-utils"}' }),
        ],
        "acme/py-app#main": [
          fixtureManifest({ sourceID: "s2", documentId: "d2", path: "pyproject.toml", content: 'name = "shared-utils"' }),
        ],
      },
    );
    // Both resolvers happen to resolve to the same packageName string for their own manifest
    // basename — the same-tenant, cross-ecosystem name coincidence this fix targets. Neither
    // resolver could ever actually cross-match the other's manifest at real resolution time
    // (each resolver's own `resolveCrossContainerMatch` filters by `manifestBasename` first), so
    // build-time observability must not report it as a collision either.
    const resolver = fakeResolver(() => "shared-utils");
    const onCrossContainerNameCollision = vi.fn();
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver], onCrossContainerNameCollision });

    const candidates = await builder.build(TENANT_ID);

    expect(candidates).toHaveLength(2);
    expect(onCrossContainerNameCollision).not.toHaveBeenCalled();
  });

  // CODE-REVIEW FIX (2026-09-28): pins the exact positive case `manifestMatchGroup`'s "second
  // pass" fix (this file's own header comment above `logCollisions`) was written for — a
  // `pyproject.toml` candidate and a `setup.py` candidate, in different containers, sharing a
  // `packageName`, are collapsed into one `"python"` group and DO fire a collision, because
  // `PythonCrossFileResolver.resolveCrossContainerMatch` really does merge both basenames when
  // matching for real. Before this test, only the same-basename collision case and the
  // different-basename non-collision case were covered — this is the true branch of
  // `manifestMatchGroup` (basenames merging into `"python"`), never previously exercised.
  it("logs a collision between a pyproject.toml candidate and a setup.py candidate sharing a package name (Python manifest merge)", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/toml-app", branch: "main" }, { repo: "acme/setup-app", branch: "main" }] },
      {
        "acme/toml-app#main": [
          fixtureManifest({ sourceID: "s1", documentId: "d1", path: "pyproject.toml", content: 'name = "shared-py-pkg"' }),
        ],
        "acme/setup-app#main": [
          fixtureManifest({ sourceID: "s2", documentId: "d2", path: "setup.py", content: "setup(name='shared-py-pkg')" }),
        ],
      },
    );
    const resolver = fakeResolver(() => "shared-py-pkg");
    const onCrossContainerNameCollision = vi.fn();
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver], onCrossContainerNameCollision });

    const candidates = await builder.build(TENANT_ID);

    expect(candidates).toHaveLength(2);
    expect(onCrossContainerNameCollision).toHaveBeenCalledTimes(1);
    expect(onCrossContainerNameCollision).toHaveBeenCalledWith({
      packageName: "shared-py-pkg",
      candidateContainerIds: ["acme/setup-app#main", "acme/toml-app#main"],
      winningContainerId: "acme/setup-app#main",
    });
  });

  it("does not log a collision when only one candidate matches a package name", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/a", branch: "main" }] },
      { "acme/a#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: '{"name":"pkg-a"}' })] },
    );
    const resolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const onCrossContainerNameCollision = vi.fn();
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver], onCrossContainerNameCollision });

    await builder.build(TENANT_ID);

    expect(onCrossContainerNameCollision).not.toHaveBeenCalled();
  });

  it("never carries the manifest's own file-content field on a returned candidate, even though the fake DocumentStore's manifest file has one (the orchestration itself enforces the exclusion, per ports.ts's own CrossContainerCandidate doc comment: 'NEVER carries file content')", async () => {
    const documentStore = fakeDocumentStore(
      { [TENANT_ID]: [{ repo: "acme/a", branch: "main" }] },
      {
        "acme/a#main": [
          fixtureManifest({
            sourceID: "s1",
            documentId: "d1",
            path: "package.json",
            content: '{"name":"pkg-a","description":"a lot of manifest content that must never leak into the tenant-wide index"}',
          }),
        ],
      },
    );
    const resolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver] });

    const candidates = await builder.build(TENANT_ID);

    expect(candidates).toHaveLength(1);
    // Exactly CrossContainerCandidate's own five fields (code-review, 2026-09-28: added
    // `manifestBasename`) — no `content`, no other field smuggled through from the manifest file
    // the fake DocumentStore attached one to.
    expect(Object.keys(candidates[0]!).sort()).toEqual(["branch", "containerId", "manifestBasename", "packageName", "repo"]);
    expect(candidates[0]).not.toHaveProperty("content");
  });

  it("returns an empty list for a tenant with no code containers at all", async () => {
    const documentStore = fakeDocumentStore({}, {});
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [] });

    expect(await builder.build(TENANT_ID)).toEqual([]);
  });

  // The single most severe failure mode this workstream introduces (plan-workstream-d.md's
  // Security review: "Cross-tenant leakage is this plan's single highest-severity risk"). A prior
  // gap-check found this held only STRUCTURALLY (build(tenantID) only ever queries one tenant's
  // containers) but was never DIRECTLY tested with two tenants sharing an identical package name —
  // closing that gap here rather than leaving it inferred from the implementation.
  it("never includes another tenant's container even when both tenants declare the identical package name", async () => {
    const OTHER_TENANT_ID = "tenant-2";
    const documentStore = fakeDocumentStore(
      {
        [TENANT_ID]: [{ repo: "acme/a", branch: "main" }],
        [OTHER_TENANT_ID]: [{ repo: "other-corp/evil", branch: "main" }],
      },
      {
        "acme/a#main": [fixtureManifest({ sourceID: "s1", documentId: "d1", path: "package.json", content: '{"name":"shared-pkg-name"}' })],
        "other-corp/evil#main": [fixtureManifest({ sourceID: "s2", documentId: "d2", path: "package.json", content: '{"name":"shared-pkg-name"}' })],
      },
    );
    const resolver = fakeResolver((content) => (JSON.parse(content) as { name: string }).name);
    const builder = new TenantCandidateIndexBuilder({ documentStore, crossFileResolvers: [resolver] });

    const candidatesForTenant = await builder.build(TENANT_ID);
    const candidatesForOtherTenant = await builder.build(OTHER_TENANT_ID);

    expect(candidatesForTenant).toEqual([
      { containerId: "acme/a#main", repo: "acme/a", branch: "main", packageName: "shared-pkg-name", manifestBasename: "package.json" },
    ]);
    expect(candidatesForOtherTenant).toEqual([
      { containerId: "other-corp/evil#main", repo: "other-corp/evil", branch: "main", packageName: "shared-pkg-name", manifestBasename: "package.json" },
    ]);
    // Neither tenant's own candidate list ever contains the other tenant's containerId, despite
    // the identical package name — proves DocumentStore.listCodeContainers(tenantID) scoping is
    // what this class relies on for isolation, and that reliance actually holds end to end.
    expect(candidatesForTenant.map((c) => c.containerId)).not.toContain("other-corp/evil#main");
    expect(candidatesForOtherTenant.map((c) => c.containerId)).not.toContain("acme/a#main");
    expect(documentStore.listCodeContainers).toHaveBeenCalledWith(TENANT_ID);
    expect(documentStore.listCodeContainers).toHaveBeenCalledWith(OTHER_TENANT_ID);
  });
});
