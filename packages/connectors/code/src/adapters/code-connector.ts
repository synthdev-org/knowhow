// CodeConnector — implements connectors/runtime's `Connector` SPI
// (spec-connectors.md, plan-phase-3.md "The four v1 connectors": code
// column). Owns the local `git` CLI wrapper and all code-specific
// mapping/normalization; the runtime never imports this class directly
// (the composition root's one registration line injects it into the
// runtime's registry, keyed by source name — architecture rule 3/5).
import type { Counter, Meter } from "@opentelemetry/api";

import {
  ConnectorError,
  type Connector,
  type ConnectorDescriptor,
  type FetchRequest,
  type FetchResponse,
  type SyncEvent,
} from "@knowhow/connectors-runtime";

import { isOversizeBlobError } from "../domain/classify-error.js";
import { decodeCursor, encodeCursor, type CodeCursor } from "../domain/cursor.js";
import { dataFileSkipReason } from "../domain/data-file-filter.js";
import { matchesDefaultExclude, matchesSecretExclude } from "../domain/default-exclude.js";
import { mapCodeFileToSourceDocument } from "../domain/map-file.js";
import { shouldSkipPath } from "../domain/path-filter.js";
import { isRegularFileMode, type DiffEntry } from "../domain/parse-git-output.js";
import { GitCli, type GitExec } from "./git-cli.js";

/**
 * One configured repository+branch container (spec-connectors.md's
 * "Container: repository+branch"). `key` is the config-declared identifier
 * the SPI's `FetchRequest.containerKey` carries; `repo` is the logical repo
 * name used to build the fixed `repo:branch:path` `sourceId` scheme (kept
 * distinct from `key` since a config key is free-form config-author
 * choice, while `repo` is what ends up embedded in every document's
 * identity — the two may coincide, but nothing requires it). `repoPath` is
 * a local filesystem path to an already-cloned/available git
 * working-tree — cloning/mirroring a remote repository onto disk is
 * ops/deployment tooling, out of this connector's scope (it only reads a
 * repository that's already there).
 */
export interface CodeContainerConfig {
  readonly key: string;
  readonly repo: string;
  readonly repoPath: string;
  readonly branch: string;
  /**
   * Glob pattern arrays evaluated against each candidate file's
   * repository-relative path (spec-connectors.md's Amended "Configuration"
   * note; `path-filter.ts`'s `shouldSkipPath`) — both optional, no
   * instance-level default. Omitted means no filtering at all, byte-for-byte
   * today's behavior; when both are omitted this connector indexes exactly
   * as it did before this field existed.
   */
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  /** Set `false` to turn off the built-in never-index patterns (default-exclude.ts). */
  readonly defaultExcludes?: boolean;
}

/**
 * One configured code instance (spec-connectors.md "Configuration": "An
 * instance binds one connector type to one tenant with one credential
 * set"). Unlike confluence/slack/github, a local git repository carries no
 * credential of its own to bake into a per-instance HTTP client — a single
 * shared `GitCli` (real by default, injectable for tests) serves every
 * configured container.
 */
export interface CodeInstanceConfig {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly containers: readonly CodeContainerConfig[];
}

interface ResolvedContainer {
  readonly config: CodeContainerConfig;
}

/**
 * JUDGMENT CALL (documented in this stage's final report): mirrors
 * ConfluenceConnector's own resolved judgment call verbatim (the frozen
 * `FetchRequest` carries `tenantId`/`containerKey` but no
 * `connectorInstance` to disambiguate which configured instance a request
 * belongs to). This connector is constructed with the full list of
 * configured instances and resolves `(tenantId, containerKey) -> container
 * config` itself, enforcing container-key uniqueness per tenant across all
 * instances of this source (constructor throws on a collision).
 */
export class CodeConnector implements Connector {
  readonly descriptor: ConnectorDescriptor = {
    source: "code",
    supportsIncremental: true,
    // The ONE v1 connector where deletions are first-class and reliable —
    // `git diff --name-status` directly reports removed files
    // (spec-connectors.md "Deletion events: yes — first-class in a git
    // diff"; plan-phase-3.md's code column) — unlike confluence/slack/
    // github this is genuinely `true`, not a partial signal backstopped
    // only by the sweep (the sweep still runs as the universal backstop
    // every source gets, but this connector's delta path alone is already
    // reliable).
    supportsDeletionEvents: true,
    containerNoun: "repository+branch",
  };

  private readonly byTenantAndContainer: ReadonlyMap<string, ResolvedContainer>;
  private readonly git: GitCli;
  // Optional — created once, in the constructor, only when `meter` is
  // supplied. `undefined` in every unit test that doesn't pass one, so the
  // `.add()` call below is always guarded with `?.`.
  private readonly skippedDataFiles: Counter | undefined;

  constructor(instances: readonly CodeInstanceConfig[], gitExec?: GitExec, meter?: Meter) {
    this.skippedDataFiles = meter?.createCounter("knowhow.connectors_code.data_file_skipped_total", {
      description: "Files excluded from indexing by the data-file size/lockfile filter or the path include/exclude filter.",
      unit: "{file}",
    });

    const index = new Map<string, ResolvedContainer>();

    for (const instanceConfig of instances) {
      for (const containerConfig of instanceConfig.containers) {
        const key = indexKey(instanceConfig.tenantId, containerConfig.key);
        const existing = index.get(key);
        if (existing) {
          throw new Error(
            `CodeConnector: container "${containerConfig.key}" for tenant "${instanceConfig.tenantId}" is configured ` +
              "more than once — a container key must be unique per tenant for this source (FetchRequest carries no " +
              "connectorInstance to disambiguate further).",
          );
        }
        index.set(key, { config: containerConfig });
      }
    }

    this.byTenantAndContainer = index;
    this.git = new GitCli(gitExec);
  }

  fetchChanges(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, "changes");
  }

  fetchAll(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, "all");
  }

  private async fetch(req: FetchRequest, mode: "changes" | "all"): Promise<FetchResponse> {
    const resolved = this.byTenantAndContainer.get(indexKey(req.tenantId, req.containerKey));
    if (!resolved) {
      throw new ConnectorError(
        "permanent",
        `CodeConnector: no configured container for tenant "${req.tenantId}" key "${req.containerKey}"`,
      );
    }
    const { repo, repoPath, branch, include, exclude, defaultExcludes } = resolved.config;

    const cursor = decodeCursor(req.cursor);
    // Resolved ONCE per run — see cursor.ts's module doc for why this must
    // be frozen across every page of the same run rather than re-resolved
    // per page.
    const targetSha = cursor.targetSha ?? (await this.git.resolveRef(repoPath, branch));

    const plan = await this.buildPlan(mode, repoPath, targetSha, cursor.sinceSha);
    const page = plan.slice(cursor.offset, cursor.offset + req.limit);

    const events: SyncEvent[] = [];
    for (const item of page) {
      if (item.status === "D") {
        events.push({ type: "delete", sourceId: `${repo}:${branch}:${item.path}` });
        continue;
      }
      if (item.status === "T") {
        // A typechange (e.g. a previously-indexed regular file replaced by
        // a symlink or submodule, or the reverse) needs its *new* mode
        // resolved before deciding upsert vs. delete — `--name-status`
        // reports only the `T` letter, never old/new modes. If the new mode
        // isn't a plain file, whatever was indexed under this path before
        // (if anything) is now stale and must be removed; if it IS a plain
        // file, fall through to the normal upsert path below exactly like
        // an "A"/"M" entry.
        const mode = await this.git.statMode(repoPath, targetSha, item.path);
        if (!isRegularFileMode(mode)) {
          events.push({ type: "delete", sourceId: `${repo}:${branch}:${item.path}` });
          continue;
        }
      }
      // Operator-configured include/exclude path filtering (this
      // connector's own long-documented gap, now closed — path-filter.ts).
      // Checked before the data-file check below (and before ever reading
      // file content) so a path-filtered file never even reaches the
      // byte-length/data-extension check, or costs a git read at all.
      // Own reason for secrets: unlike default_excluded it applies even with
      // `defaultExcludes: false`, and a spike means credentials are being committed.
      const excludeReason = matchesSecretExclude(item.path)
        ? "secret_excluded"
        : defaultExcludes !== false && matchesDefaultExclude(item.path)
          ? "default_excluded"
          : shouldSkipPath(item.path, include, exclude)
            ? "path_filtered"
            : null;
      if (excludeReason !== null) {
        this.skippedDataFiles?.add(1, { reason: excludeReason });
        console.log("connectors/code: skipping excluded file", {
          repo,
          branch,
          path: item.path,
          reason: excludeReason,
        });
        // Same "status M -> emit delete" rule as the data-file check below:
        // a brand-new file (status "A") was never indexed, so skipping it
        // emits nothing further. A MODIFIED file (status "M") may have been
        // indexed before an exclude pattern started matching it (e.g. an
        // operator added `vendor/**` after `vendor/` was already indexed) —
        // emit a delete so it doesn't leave a stale, now-excluded document
        // orphaned in the index forever. Idempotent/safe when nothing was
        // actually indexed for this path yet.
        if (item.status === "M") {
          events.push({ type: "delete", sourceId: `${repo}:${branch}:${item.path}` });
        }
        continue;
      }
      let content = "";
      let assertedAt = "";
      let oversize = false;
      try {
        [content, assertedAt] = await Promise.all([
          this.git.readFile(repoPath, targetSha, item.path),
          this.git.lastAuthorDate(repoPath, targetSha, item.path),
        ]);
      } catch (error) {
        // A blob past GitCli's maxBuffer is a property of that one file, not a
        // transient failure: rethrowing would fail and retry the whole page
        // forever. Skip it like any other unindexable file.
        if (!isOversizeBlobError(error)) throw error;
        oversize = true;
      }
      // Low-value structured-data files (README.md "Known gap") — a size
      // cap on a curated set of "data" extensions, plus an always-excluded
      // lockfile list (data-file-filter.ts). Consumes this plan slot (the
      // page/cursor math is unaffected) but emits no upsert.
      const contentByteLength = Buffer.byteLength(content, "utf8");
      // A NUL byte means a binary blob (image, wasm, zip...) that slipped past
      // the extension-based excludes. `git show` output is decoded as UTF-8
      // and Postgres text columns reject U+0000, so indexing it would only
      // fail the insert ("invalid byte sequence for encoding UTF8: 0x00").
      const skipReason = oversize ? "too_large" : content.includes("\0") ? "binary" : dataFileSkipReason(item.path, contentByteLength);
      if (skipReason !== null) {
        // This is a brand-new heuristic (data-file-filter.ts) with a
        // documented judgment-call size cap — the aggregate counter lets an
        // operator notice a skip-rate spike (e.g. a mistuned extension list,
        // or a growing reference file quietly crossing the cap) without
        // correlating per-sync log lines by hand.
        this.skippedDataFiles?.add(1, { reason: skipReason });
        console.log("connectors/code: skipping data file", {
          repo,
          branch,
          path: item.path,
          // content is "" for an oversize blob, so its real size is unknown.
          bytes: oversize ? undefined : contentByteLength,
          reason: skipReason,
        });
        // A brand-new file (status "A", including every entry from a full
        // fetchAll enumeration — buildPlan synthesizes "A" for all of them)
        // was never indexed, so skipping it emits nothing further. A
        // MODIFIED file (status "M") may have been indexed under an
        // earlier, under-cap version — emit a delete so a file that grows
        // past the cap (or gets renamed to an always-excluded lockfile
        // basename) doesn't leave a stale, now-excluded document orphaned
        // in the index forever. Idempotent/safe when nothing was actually
        // indexed for this path yet.
        if (item.status === "M") {
          events.push({ type: "delete", sourceId: `${repo}:${branch}:${item.path}` });
        }
        continue;
      }
      events.push({
        type: "upsert",
        document: mapCodeFileToSourceDocument({ repo, branch, path: item.path, content, assertedAt }),
      });
    }

    const hasMore = cursor.offset + req.limit < plan.length;
    const nextCursor: CodeCursor = hasMore
      ? { sinceSha: cursor.sinceSha, targetSha, offset: cursor.offset + req.limit }
      : { sinceSha: targetSha, targetSha: null, offset: 0 };

    return { events, cursor: encodeCursor(nextCursor), hasMore };
  }

  /**
   * The deterministic, sorted-by-path candidate list for one run.
   * `fetchAll` (mode `'all'`) always ignores `sinceSha` and enumerates the
   * ENTIRE current tree — a full/live enumeration must never exclude an
   * unmodified-but-still-live file, mirroring confluence's identical
   * "fetchAll ignores the hi-water mark" rule, since this is what the
   * whole-source sweep's live-set union depends on. A from-scratch
   * `fetchChanges` (`sinceSha === null`, tolerating a `null` request cursor
   * per the SPI) behaves the same way, since there is no prior state to
   * diff against. Otherwise, a real `git diff --name-status` delta.
   */
  private async buildPlan(
    mode: "changes" | "all",
    repoPath: string,
    targetSha: string,
    sinceSha: string | null,
  ): Promise<DiffEntry[]> {
    if (mode === "all" || sinceSha === null) {
      const entries = await this.git.listTree(repoPath, targetSha);
      return entries.map((entry) => ({ status: "A" as const, path: entry.path })).sort(byPath);
    }
    const diff = await this.git.diffNameStatus(repoPath, sinceSha, targetSha);
    return [...diff].sort(byPath);
  }
}

function byPath(a: { path: string }, b: { path: string }): number {
  if (a.path < b.path) {
    return -1;
  }
  if (a.path > b.path) {
    return 1;
  }
  return 0;
}

function indexKey(tenantId: string, containerKey: string): string {
  return `${tenantId} ${containerKey}`;
}
