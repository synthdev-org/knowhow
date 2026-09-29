// TenantCandidateIndexBuilder — builds the per-tenant, tenant-wide `CrossContainerCandidate[]`
// index (Decision 16, docs/plans/plan-workstream-d.md Phase 1/2; spec-code-ast-analysis.md
// "Scale"/"Ports"). indexing/-owned adapter (architecture rule 3): implements the structural
// `tenantCandidateIndexBuilder: { build(tenantID): Promise<CrossContainerCandidate[]> }` shape
// that spec section's own "Port-shape decision for the tenant-wide read" names —
// `resolution-scheduler.ts` depends on that shape only, never on this concrete class, per rule 3
// (ports owned by the domain/consumer, implemented by an adapter). Invoked once per tenant per
// tick, BEFORE that tenant's per-container loop (resolution-scheduler.ts's own wiring).
//
// ALGORITHM (spec's own O(C + F) bound — "Scale", Decision 16): for each of this tenant's
// containers (`DocumentStore.listCodeContainers`, reused as-is per architecture rule 6), read
// ONLY its manifest file(s) (`DocumentStore.listCodeContainerManifestFiles`, filtered at the SQL
// layer to `MANIFEST_BASENAMES` — never every file in the container, never a full-container
// `repoFiles` read). Each manifest is size-capped (`checkManifestSizeCap`) BEFORE being handed to
// any resolver's `extractCandidateName` — untrusted, indexed-repository content, the same
// pre-parse-guard discipline every other manifest reader in this codebase already applies
// (`TypeScriptCrossFileResolver.extractCandidateName`, `jvm-classpath-shared.ts`).
//
// GENERIC RESOLVER DISPATCH (no per-basename/per-language table lives here): rather than this
// file knowing which resolver owns which manifest basename/language, it tries every registered
// `CrossFileResolver`'s own optional `extractCandidateName?()` against each manifest's content and
// takes the first non-null result. This is what lets Phase 3 (PHP/Go/Python — each adding its own
// `extractCandidateName` implementation plus its own manifest basename to `MANIFEST_BASENAMES`)
// land with ZERO changes to this file or to `resolution-scheduler.ts` — `@knowhow/code-analysis`'s
// own `CrossFileResolver.extractCandidateName` doc comment already names this as the design
// intent ("lets a future language gain cross-container candidate participation ... WITHOUT any
// resolution-scheduler.ts/orchestration change beyond Phase 2's").
//
// COLLISION OBSERVABILITY (docs/plans/plan-workstream-d.md Phase 2's "Same-tenant package-name
// tie-break" requirement): this builder returns the RAW, UNDEDUPED candidate list — a real
// cross-container match still needs every same-package-name candidate visible so a consuming
// resolver (e.g. `TypeScriptCrossFileResolver.resolveCrossContainerMatch`) can run its own
// `resolveContainerNameCollision` tie-break at actual match time, exactly as that resolver's own
// tested behavior already does (its own test: "picks the lexicographically-smallest containerId
// ... when more than one candidate shares a package name"). This class ADDITIONALLY runs the SAME
// `resolveContainerNameCollision` tie-break once per packageName here, purely for tenant-wide,
// build-time observability — an earlier signal than a per-match log, which only fires when a bare
// specifier actually happens to reference the colliding name. Firing this NEVER removes a
// candidate from the returned array; `resolveContainerNameCollision`'s own doc comment requires
// every caller that invokes it with more than one candidate to log the event itself, and this
// class is one such caller, distinct from (and in addition to) each resolver's own.

import { posix } from "node:path";

import type { CrossContainerCandidate, CrossFileResolver } from "@knowhow/code-analysis";
import { checkManifestSizeCap, DEFAULT_MAX_MANIFEST_BYTES, resolveContainerNameCollision } from "@knowhow/code-analysis";

import type { CodeContainerFile } from "../../domain/dtos.js";
import type { DocumentStore } from "../../domain/ports.js";

/** Manifest basenames this builder currently knows how to read (Phase 2:
 * TypeScript/JavaScript's `package.json` only; Phase 3, docs/plans/plan-workstream-d.md, adds
 * PHP's `composer.json`, Go's `go.mod`, Python's `pyproject.toml`, and Python's `setup.py` — the
 * last of these dispatched by `PythonCrossFileResolver.extractCandidateName` through its own
 * injected `manifestExtractionRunner` worker-thread protocol, never parsed/executed in this
 * process; see that resolver's own doc comment). No other change in this file is required to pick
 * a new basename up, per this file's own header comment's "GENERIC RESOLVER DISPATCH". */
const MANIFEST_BASENAMES: readonly string[] = ["package.json", "composer.json", "go.mod", "pyproject.toml", "setup.py"];

// The one basename pair that a single resolver's own `resolveCrossContainerMatch` merges before
// matching: `PythonCrossFileResolver` filters candidates to `pyproject.toml` OR `setup.py` and
// groups both by `packageName` alone (python-cross-file-resolver.ts) — every other basename here
// is matched by exactly one resolver that filters to that basename alone (TypeScript/package.json,
// PHP/composer.json, Go/go.mod).
const PYTHON_MANIFEST_BASENAMES: ReadonlySet<string> = new Set(["pyproject.toml", "setup.py"]);

/** Maps a manifest basename to the key `logCollisions` groups by — the same grouping a resolver's
 * own `resolveCrossContainerMatch` would actually apply at match time, so a same-tenant collision
 * this pass reports is one a resolver could really encounter. Every basename is its own group
 * except `pyproject.toml`/`setup.py`, which collapse into one `"python"` group because
 * `PythonCrossFileResolver` matches across both. */
function manifestMatchGroup(manifestBasename: string): string {
  return PYTHON_MANIFEST_BASENAMES.has(manifestBasename) ? "python" : manifestBasename;
}

// CODE-REVIEW FIX (2026-09-28): `DEFAULT_MAX_MANIFEST_BYTES` was independently redefined here as
// `5_000_000` — the exact behavior `manifest-size-guard.ts`'s own "CODE-REVIEW FIX" comment says it
// was hoisted and exported specifically to eliminate ("a future change to the cap doesn't require
// updating four files in lockstep"). Imported from `@knowhow/code-analysis` instead, so this
// builder's default always tracks the one real source of truth.

/** Caps how many containers' manifest reads (and, for Python's `setup.py`, worker-thread
 * dispatches) `build()` fans out to at once — see `build()`'s own "CODE-REVIEW FIX, second pass"
 * comment for why an unbounded `Promise.all` here is a real pool-exhaustion/worker-thread-storm
 * risk for a tenant with many containers. Small and fixed, not configurable: this is an internal
 * throughput/safety tuning knob, not a behavioral contract any caller depends on. */
const MAX_CONCURRENT_CONTAINER_READS = 8;

/** Maps `items` through `fn`, running at most `limit` calls concurrently — the same concurrency
 * win `Promise.all` gives over a fully sequential loop, bounded so it can never fan out past
 * `limit` simultaneous in-flight calls regardless of `items.length`. Preserves `items`' own order
 * in the returned array. No external dependency: this is a handful of lines, not a case for adding
 * a new package for. */
async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface TenantCandidateIndexBuilderOptions {
  documentStore: Pick<DocumentStore, "listCodeContainers" | "listCodeContainerManifestFiles">;
  /** Every registered `CrossFileResolver` this deployment wires — the SAME list
   * `resolve-cross-file-edges.ts`'s own `crossFileResolvers` dependency already carries (the
   * composition root passes the identical array to both, never a second, independently
   * maintained list). Only resolvers implementing the port's optional `extractCandidateName?()`
   * contribute a candidate for a given manifest; every other resolver is simply skipped, never an
   * error. */
  crossFileResolvers: readonly CrossFileResolver[];
  /** Size cap applied to a manifest's content before any resolver's `extractCandidateName` ever
   * sees it. Defaults to `DEFAULT_MAX_MANIFEST_BYTES` (5MB). */
  maxManifestBytes?: number;
  /** Fires once per manifest file rejected by the size cap — structural fields only (never
   * manifest content), mirroring `TypeScriptCrossFileResolver`'s own `manifest-size-exceeded`
   * event but with the container context that per-resolver event can't carry on its own. Defaults
   * to a no-op; the composition root wires real logging. */
  onManifestSizeCapExceeded?: (context: { repo: string; branch: string; path: string; byteLength: number }) => void;
  /** Fires once per packageName more than one in-tenant container's manifest claims — build-time
   * observability only (see this file's own header comment); never removes a candidate from the
   * returned list. Defaults to a no-op; the composition root wires real logging. */
  onCrossContainerNameCollision?: (event: {
    packageName: string;
    candidateContainerIds: string[];
    winningContainerId: string;
  }) => void;
}

/** The structural shape `resolution-scheduler.ts` (and spec-code-ast-analysis.md's own "Ports"
 * section) names directly — `resolution-scheduler.ts` depends on this interface, never on
 * `TenantCandidateIndexBuilder` the concrete class (architecture rule 3). */
export interface TenantCandidateIndexBuilderPort {
  build(tenantID: string): Promise<CrossContainerCandidate[]>;
}

export class TenantCandidateIndexBuilder implements TenantCandidateIndexBuilderPort {
  private readonly maxManifestBytes: number;
  private readonly onManifestSizeCapExceeded: NonNullable<TenantCandidateIndexBuilderOptions["onManifestSizeCapExceeded"]>;
  private readonly onCrossContainerNameCollision: NonNullable<
    TenantCandidateIndexBuilderOptions["onCrossContainerNameCollision"]
  >;

  constructor(private readonly options: TenantCandidateIndexBuilderOptions) {
    this.maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    this.onManifestSizeCapExceeded = options.onManifestSizeCapExceeded ?? (() => {});
    this.onCrossContainerNameCollision = options.onCrossContainerNameCollision ?? (() => {});
  }

  // CODE-REVIEW FIX (2026-09-28): each container's manifest-file read is fully independent (no
  // ordering dependency — `logCollisions` only runs once, after every container has contributed)
  // yet was previously awaited one container at a time inside a `for` loop. This runs once per
  // tenant per tick, BEFORE that tenant's per-container resolution loop (this file's own header
  // comment), so a tenant with many containers paid N sequential Postgres round-trip latencies
  // stacked back-to-back before any container's own resolution could even start.
  //
  // CODE-REVIEW FIX (2026-09-28, second pass): the first fix above fired every container's read
  // via a single unbounded `Promise.all`, which — for a tenant with hundreds of containers —
  // opens that many simultaneous tenant-scoped Postgres connections at once, and for Python
  // containers whose manifest is a `setup.py`, spawns that many concurrent `worker_thread`s (one
  // per `extractManifestName` dispatch, `code-analysis-worker-runner.ts`), all within the same
  // tick. That directly contradicts `ResolutionScheduler.tick()`'s own documented "Sequential per
  // tenant AND per container (not `Promise.all`) — ... running every container concurrently would
  // risk pool exhaustion" design rationale (resolution-scheduler.ts) for the very same pool this
  // build step also draws from, immediately before that per-container loop starts drawing from it
  // too. `mapWithConcurrency` below keeps the concurrency win over the original fully-sequential
  // loop while capping the simultaneous fan-out to `MAX_CONCURRENT_CONTAINER_READS`.
  async build(tenantID: string): Promise<CrossContainerCandidate[]> {
    const containers = await this.options.documentStore.listCodeContainers(tenantID);

    const perContainerCandidates = await mapWithConcurrency(containers, MAX_CONCURRENT_CONTAINER_READS, ({ repo, branch }) =>
      this.buildContainerCandidates(tenantID, repo, branch),
    );
    const candidates = perContainerCandidates.flat();

    this.logCollisions(candidates);
    return candidates;
  }

  // CODE-REVIEW FIX (2026-09-28): each manifest file within one container is independent (no
  // ordering dependency between them — results are only combined afterward), yet was previously
  // awaited one at a time inside a `for` loop, the same sequential-fan-out shape `build()`'s own
  // per-container dispatch was fixed away from above. A container with several manifest files
  // (a monorepo container with nested `package.json`/`composer.json`/`go.mod`) paid N sequential
  // `extractCandidateName` round-trips — including, for Python's `setup.py`, a worker-thread
  // dispatch — stacked back-to-back instead of run concurrently.
  //
  // CODE-REVIEW FIX (2026-09-28, second pass): the fix above fanned this out via a single
  // unbounded `Promise.all`. `manifestFiles.length` is already naturally bounded by
  // `MANIFEST_BASENAMES.length` (currently 5) for any one container, so this alone was never the
  // hundreds-of-simultaneous-connections risk `build()`'s own per-container fan-out was (that one
  // genuinely needed capping). But `build()`'s own `MAX_CONCURRENT_CONTAINER_READS` cap bounds
  // SIMULTANEOUS CONTAINERS, not the combined fan-out once each container's own (up to 5)
  // manifest reads/worker-thread dispatches are multiplied in — worst case
  // `MAX_CONCURRENT_CONTAINER_READS × MANIFEST_BASENAMES.length` calls in flight at once,
  // including `setup.py` worker-thread spawns. Routed through the same `mapWithConcurrency`
  // helper (same limit) for defense in depth and to keep both fan-out sites' concurrency
  // discipline consistent, not because this site alone was unbounded in practice.
  private async buildContainerCandidates(tenantID: string, repo: string, branch: string): Promise<CrossContainerCandidate[]> {
    const manifestFiles = await this.options.documentStore.listCodeContainerManifestFiles(tenantID, repo, branch, [
      ...MANIFEST_BASENAMES,
    ]);
    const perManifestCandidate = await mapWithConcurrency(manifestFiles, MAX_CONCURRENT_CONTAINER_READS, async (manifestFile) => {
      const packageName = await this.extractCandidateName(repo, branch, manifestFile);
      if (packageName === null) return null;
      // ADDED (code-review, 2026-09-28): tags the candidate with the manifest's own basename
      // so a consuming resolver can filter to only the manifest kind(s) it owns before
      // matching by packageName — see CrossContainerCandidate.manifestBasename's own doc
      // comment (domain/ports.ts) for why this is required (prevents a cross-language
      // packageName-string collision from producing a spurious cross-container edge).
      const manifestBasename = posix.basename(manifestFile.path);
      const candidate: CrossContainerCandidate = { containerId: `${repo}#${branch}`, repo, branch, packageName, manifestBasename };
      return candidate;
    });
    return perManifestCandidate.filter((candidate): candidate is CrossContainerCandidate => candidate !== null);
  }

  /** Tries every registered resolver's own `extractCandidateName?()`, in order, against this one
   * manifest file's content — see this file's own "GENERIC RESOLVER DISPATCH" header comment for
   * why dispatch is generic rather than a per-basename table. The first non-null result wins.
   *
   * Also passes the manifest's own basename (code-review fix, 2026-09-28): content alone doesn't
   * reliably distinguish manifest formats — `composer.json`, like `package.json`, is plain JSON
   * with a top-level `"name"` string, so a naive content-only guess let `TypeScriptCrossFileResolver`
   * silently win the "first non-null" race against `PhpCrossFileResolver` for a PHP container's
   * `composer.json` (registered earlier in `apps/server/src/main.ts`'s `crossFileResolvers`
   * array), producing a wrong `packageName` that then never matched any real PHP import. This
   * loop remains a GENERIC dispatch (still unaware of which basename belongs to which language;
   * no basename→resolver table lives here) — it just gives every resolver the extra signal to
   * correctly recognize its own manifest format, via the port's own optional second parameter. */
  // ASYNC (docs/plans/plan-workstream-d.md Phase 3): `CrossFileResolver.extractCandidateName?()`
  // widened to `Promise<string | null>` — this dispatch loop now `await`s each resolver's own
  // call in turn (still first-non-null-wins; no change to the fan-out shape itself).
  private async extractCandidateName(repo: string, branch: string, manifestFile: CodeContainerFile): Promise<string | null> {
    const { withinCap, byteLength } = checkManifestSizeCap(manifestFile.content, this.maxManifestBytes);
    if (!withinCap) {
      this.onManifestSizeCapExceeded({ repo, branch, path: manifestFile.path, byteLength });
      return null;
    }

    const manifestBasename = posix.basename(manifestFile.path);
    for (const resolver of this.options.crossFileResolvers) {
      const packageName = (await resolver.extractCandidateName?.(manifestFile.content, manifestBasename)) ?? null;
      if (packageName !== null) return packageName;
    }
    return null;
  }

  /** Build-time collision observability only — see this file's own header comment. Never mutates
   * or filters `candidates`.
   *
   * CODE-REVIEW FIX (2026-09-28): grouped by `packageName` alone, unlike every resolver's own
   * `resolveCrossContainerMatch`, which filters candidates to its own `manifestBasename` before
   * ever calling `resolveContainerNameCollision` (e.g. `TypeScriptCrossFileResolver` only matches
   * `package.json` candidates). Two same-tenant containers from different ecosystems that happen
   * to share a package-name string — a `package.json` `"name": "shared-utils"` and an unrelated
   * `pyproject.toml` `name = "shared-utils"` — can never actually cross-match at resolution time
   * (each resolver's own basename filter prevents it), but this build-time observability pass
   * still fired a `cross-container-name-collision` event for them, producing a misleading alert
   * with a meaningless `winningContainerId`. Grouping by `(packageName, manifestMatchGroup)`
   * instead keeps this pass's grouping consistent with what a resolver can actually match against.
   *
   * CODE-REVIEW FIX (2026-09-28, second pass): grouping by the raw `manifestBasename` (rather than
   * `manifestMatchGroup`) undercounted the one resolver that does NOT filter to a single basename —
   * `PythonCrossFileResolver.resolveCrossContainerMatch` filters to `pyproject.toml` OR `setup.py`
   * and groups both together before matching, so a `pyproject.toml` candidate in one container and
   * a `setup.py` candidate in another, sharing the same `packageName`, DO compete at actual resolve
   * time via `resolveContainerNameCollision` — but the raw-basename grouping put them in two
   * separate one-candidate groups here, so the collision this pass exists to warn about never
   * fired for exactly the case a resolver will later have to silently arbitrate. */
  private logCollisions(candidates: readonly CrossContainerCandidate[]): void {
    const byGroupKey = new Map<string, { packageName: string; candidates: CrossContainerCandidate[] }>();
    for (const candidate of candidates) {
      const groupKey = `${manifestMatchGroup(candidate.manifestBasename)} ${candidate.packageName}`;
      const group = byGroupKey.get(groupKey) ?? { packageName: candidate.packageName, candidates: [] };
      group.candidates.push(candidate);
      byGroupKey.set(groupKey, group);
    }

    for (const { packageName, candidates: group } of byGroupKey.values()) {
      if (group.length <= 1) continue; // not a collision — resolveContainerNameCollision's own contract
      const winner = resolveContainerNameCollision(group);
      if (!winner) continue; // defensive only — group.length > 1 above means this never fires
      this.onCrossContainerNameCollision({
        packageName,
        candidateContainerIds: group.map((candidate) => candidate.containerId).sort(),
        winningContainerId: winner.containerId,
      });
    }
  }
}
