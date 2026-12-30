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
import type { CodeContainerConfig, CodeContainerResolver, CodeInstanceConfig } from "../domain/container-resolver.js";
import { StaticCodeContainerResolver } from "./static-container-resolver.js";
import { GitCli, type GitExec } from "./git-cli.js";

export type { CodeContainerConfig, CodeInstanceConfig } from "../domain/container-resolver.js";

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

  private readonly containers: CodeContainerResolver;
  private readonly git: GitCli;
  // Optional — created once, in the constructor, only when `meter` is
  // supplied. `undefined` in every unit test that doesn't pass one, so the
  // `.add()` call below is always guarded with `?.`.
  private readonly skippedDataFiles: Counter | undefined;

  constructor(instances: CodeContainerResolver | readonly CodeInstanceConfig[], gitExec?: GitExec, meter?: Meter) {
    this.skippedDataFiles = meter?.createCounter("knowhow.connectors_code.data_file_skipped_total", {
      description: "Files excluded from indexing by the data-file size/lockfile filter or the path include/exclude filter.",
      unit: "{file}",
    });

    this.containers = Array.isArray(instances) ? new StaticCodeContainerResolver(instances) : (instances as CodeContainerResolver);
    this.git = new GitCli(gitExec);
  }

  fetchChanges(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, "changes");
  }

  fetchAll(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, "all");
  }

  private async resolveContainer(req: FetchRequest): Promise<CodeContainerConfig> {
    let resolved: CodeContainerConfig | undefined;
    try {
      resolved = await this.containers.resolve(req.tenantId, req.containerKey);
    } catch (cause) {
      throw new ConnectorError("transient", `CodeConnector: container lookup failed: ${String(cause)}`);
    }
    if (!resolved) {
      throw new ConnectorError(
        "permanent",
        `CodeConnector: no configured container for tenant "${req.tenantId}" key "${req.containerKey}"`,
      );
    }
    return resolved;
  }

  private async fetch(req: FetchRequest, mode: "changes" | "all"): Promise<FetchResponse> {
    const resolved = await this.resolveContainer(req);

    const cursor = decodeCursor(req.cursor);
    // Resolved ONCE per run — see cursor.ts's module doc for why this must
    // be frozen across every page of the same run rather than re-resolved
    // per page.
    const targetSha = cursor.targetSha ?? (await this.git.resolveRef(resolved.repoPath, resolved.branch));

    const plan = await this.buildPlan(mode, resolved.repoPath, targetSha, cursor.sinceSha);
    const page = plan.slice(cursor.offset, cursor.offset + req.limit);

    const events: SyncEvent[] = [];
    for (const item of page) {
      const event = await this.eventFor(item, resolved, targetSha);
      if (event) events.push(event);
    }

    const hasMore = cursor.offset + req.limit < plan.length;
    const nextCursor: CodeCursor = hasMore
      ? { sinceSha: cursor.sinceSha, targetSha, offset: cursor.offset + req.limit }
      : { sinceSha: targetSha, targetSha: null, offset: 0 };

    return { events, cursor: encodeCursor(nextCursor), hasMore };
  }

  /** At most one event per plan slot; `undefined` means the slot is consumed with nothing to emit. */
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- Codacy cannot resolve this type, which makes the union collapse to any
  private async eventFor(item: DiffEntry, container: CodeContainerConfig, targetSha: string): Promise<SyncEvent | undefined> {
    const { repo, repoPath, branch } = container;
    const del: SyncEvent = { type: "delete", sourceId: `${repo}:${branch}:${item.path}` };
    if (item.status === "D") return del;
    // A typechange needs its *new* mode resolved before deciding upsert vs.
    // delete — `--name-status` reports only the `T` letter. A non-plain-file
    // mode means whatever was indexed under this path is now stale.
    if (item.status === "T" && !isRegularFileMode(await this.git.statMode(repoPath, targetSha, item.path))) return del;

    // Checked before reading content so a path-filtered file costs no git read.
    const excludeReason = pathExcludeReason(item.path, container);
    if (excludeReason !== null) {
      this.logSkip(excludeReason, "skipping excluded file", container, item.path);
      // A MODIFIED file may have been indexed before an exclude pattern started
      // matching it — emit a delete so no stale document is orphaned.
      return item.status === "M" ? del : undefined;
    }

    const { content, assertedAt, oversize } = await this.readBlob(repoPath, targetSha, item.path);
    const contentByteLength = Buffer.byteLength(content, "utf8");
    const skipReason = blobSkipReason(item.path, content, oversize);
    if (skipReason !== null) {
      // content is "" for an oversize blob, so its real size is unknown.
      this.logSkip(skipReason, "skipping data file", container, item.path, oversize ? undefined : contentByteLength);
      // A MODIFIED file may have grown past the cap after being indexed.
      return item.status === "M" ? del : undefined;
    }
    return { type: "upsert", document: mapCodeFileToSourceDocument({ repo, branch, path: item.path, content, assertedAt }) };
  }

  private async readBlob(
    repoPath: string,
    sha: string,
    path: string,
  ): Promise<{ content: string; assertedAt: string; oversize: boolean }> {
    try {
      const [content, assertedAt] = await Promise.all([
        this.git.readFile(repoPath, sha, path),
        this.git.lastAuthorDate(repoPath, sha, path),
      ]);
      return { content, assertedAt, oversize: false };
    } catch (error) {
      // A blob past GitCli's maxBuffer is a property of that one file, not a
      // transient failure: rethrowing would retry the whole page forever.
      if (!isOversizeBlobError(error)) throw error;
      return { content: "", assertedAt: "", oversize: true };
    }
  }

  private logSkip(reason: string, message: string, container: CodeContainerConfig, path: string, bytes?: number): void {
    this.skippedDataFiles?.add(1, { reason });
    const { repo, branch } = container;
    console.log(`connectors/code: ${message}`, { repo, branch, path, bytes, reason });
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

// Own reason for secrets: unlike default_excluded it applies even with
// `defaultExcludes: false`, and a spike means credentials are being committed.
function pathExcludeReason(path: string, c: CodeContainerConfig): string | null {
  if (matchesSecretExclude(path)) return "secret_excluded";
  if (c.defaultExcludes !== false && matchesDefaultExclude(path)) return "default_excluded";
  return shouldSkipPath(path, c.include, c.exclude) ? "path_filtered" : null;
}

// A NUL byte means a binary blob that slipped past the extension excludes;
// Postgres text columns reject U+0000.
function blobSkipReason(path: string, content: string, oversize: boolean): string | null {
  if (oversize) return "too_large";
  if (content.includes("\0")) return "binary";
  return dataFileSkipReason(path, Buffer.byteLength(content, "utf8"));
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
