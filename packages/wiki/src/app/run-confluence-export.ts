// RunConfluenceExport — docs/plans/plan-complete-wiki.md Phase 5's export
// walk. For one tenant's active Confluence export config, walks
// `WikiContent.getStructureTree`/`getPage` (the SAME primary/driving port a
// genuine third-party export adapter would use — dogfooding spec-wiki.md's
// own "Pluggability" design intent) depth-first, creating/updating pages in
// the configured Confluence space, preserving the wiki's structure tree as
// Confluence page hierarchy.
//
// Depends on this phase's two new domain ports (`ConfluenceWriteClient`,
// `ConfluenceExportPageMapStore` — domain/confluence-export-ports.ts) plus
// `WikiContent`, exactly the seam this file's own test fakes (a
// `plan-review` blocking finding, pass 2 — see that ports file's own header
// comment). Also depends on the EXISTING `ConfluenceExportConfigStore`
// (Phase 4, extended this phase with claim/release/record-result methods)
// to resolve the tenant's config/credential and claim its export lease, the
// EXISTING `ConfluenceExportCredentialCipher` to decrypt the stored token,
// and a narrow `Pick<StructureStore, "getTenantConfig">` slice to resolve the
// SAME `accessLevel` a browsing reader would get (Security review: "the
// export adapter cannot leak content a browsing reader couldn't already
// see" — only true if this use case threads the tenant's actual fixed
// access level into `QueryContext`, not a hardcoded default).
//
// A per-tenant `ConfluenceWriteClient` is constructed via an injected
// `createWriteClient` factory, not held as one fixed dependency — the
// concrete adapter class bakes `baseUrl`/`apiToken` into its OWN
// constructor (single-tenant-scoped by construction), so one shared
// instance cannot serve every tenant this use case might walk (see
// domain/confluence-export-ports.ts's own header comment).
//
// CONCURRENCY (docs/plans/plan-complete-wiki.md Phase 5, a `plan-review`
// blocking finding, pass 2/3): claims Phase 4's `export_claimed_at` lease
// column via an atomic compare-and-swap claim before doing any work, and
// releases it via a compare-and-swap keyed on the EXACT timestamp this run
// claimed (the fencing token) — never an unconditional clear, so a run whose
// lease legitimately outlived `leaseDurationMs` while still healthy cannot
// wipe a second, valid claimant's lease out from under it. The scheduler
// (Phase 6) and the CLI manual-trigger command (Phase 6) are two independent
// entry points into this SAME use case for the same tenant; this lease is
// what makes them mutually exclusive rather than racing.
//
// JUDGMENT CALLS this file makes (implementation detail the plan leaves
// unspecified — see this file's inline comments at each decision point):
//   1. `already_running` collapses three distinct "the claim found nothing
//      to claim" reasons (no config row, config not `active`, lease held by
//      someone else) into one outcome — see
//      `ConfluenceExportConfigStore.claimExportLease`'s own doc comment.
//   2. Adopting an existing same-titled page (the `findPageByTitle` safety
//      net) immediately syncs its content against the discovered version in
//      THE SAME run, rather than deferring content sync to a later run —
//      consistent with this plan's "no skip-if-unchanged" design applying
//      uniformly, and counted as `updated` (an existing Confluence page was
//      modified, not created).
//   3. A node whose own create/update fails has its ENTIRE SUBTREE skipped
//      (not visited, not counted) — there is no valid Confluence parent id
//      to nest its children under. Siblings/remaining nodes elsewhere in the
//      tree are unaffected (Phase 1 of plan-webhook-completion.md's "one bad
//      item doesn't abort the whole run" precedent, restated for this walk
//      shape).
import { DEFAULT_CLOCK, DEFAULT_EXPORT_LEASE_DURATION_MS, type Clock, type ConfluenceExportConfigStore } from "../domain/confluence-export-config.js";
import type { ConfluenceExportCredentialCipher } from "../domain/confluence-export-credential-cipher.js";
import type {
  ConfluenceExportPageMapRecord,
  ConfluenceExportPageMapStore,
  ConfluencePageRef,
  ConfluenceWriteClient,
  CreateConfluenceWriteClient,
} from "../domain/confluence-export-ports.js";
import { ConfluenceWriteError, type ConfluenceWriteErrorKind } from "../domain/classify-confluence-write-error.js";
import type { PageContent, StructureTreeNode } from "../domain/dtos.js";
import { markdownToConfluenceStorage } from "../domain/markdown-to-confluence-storage.js";
import type { StructureStore, WikiContent } from "../domain/ports.js";
import { TenantConfigNotFoundError } from "./errors.js";
import { wikiPageIdFromRef } from "./page-ref.js";
import type { QueryContext } from "./ports.js";

export type { Clock };

export interface RunConfluenceExportInput {
  readonly tenantId: string;
}

export type RunConfluenceExportOutcome = "completed" | "run_failed" | "already_running";

export interface RunConfluenceExportResult {
  readonly outcome: RunConfluenceExportOutcome;
  readonly created: number;
  readonly updated: number;
  readonly skippedVersionConflict: number;
  readonly failed: number;
}

/** `wiki_confluence_export_pages_total{outcome="failed", reason}`'s label
 *  values (docs/plans/plan-complete-wiki.md Phase 5's "Observability &
 *  rollback"). The plan's own prose describes this as reusing
 *  `classify-error.ts`'s `auth|rate_limited|transient|permanent|
 *  malformed_response` categories verbatim — that description does not
 *  match what actually ships: NEITHER this module's own
 *  `classify-confluence-write-error.ts` NOR any of the four connector
 *  plugins' `classify-error.ts` files declare a `malformed_response` kind
 *  (grep confirms zero occurrences repo-wide outside the plan prose itself);
 *  `confluence-write-client.ts`'s own malformed-response-body branches
 *  (`toPageRef`/`parseJson`) throw `ConfluenceWriteError("permanent", ...)`,
 *  folding that case into `"permanent"` rather than a distinct kind. This
 *  type therefore reuses the REAL `ConfluenceWriteErrorKind` values that can
 *  actually reach a `"failed"` node outcome — `version_conflict` is excluded
 *  because `exportOneNode` always catches and converts it to
 *  `"skipped_version_conflict"` internally, never lets it propagate as a
 *  failure — plus `"unknown"` for the (also real) case of a thrown error
 *  that isn't a `ConfluenceWriteError` at all (e.g. `WikiContent.getPage`,
 *  `markdownToConfluenceStorage`, or the page-map store rejecting). */
export type ConfluenceExportPageFailureReason = Exclude<ConfluenceWriteErrorKind, "version_conflict"> | "unknown";

/** `wiki_confluence_export_pages_total{outcome, reason}`'s per-node payload
 *  (docs/plans/plan-complete-wiki.md Phase 5's "Observability & rollback",
 *  wired to a real counter at the composition root — see `onPageOutcome`
 *  below). `reason` only ever accompanies `"failed"`, mirroring how the
 *  documented counter only carries a `reason` label on that one outcome. */
export type ConfluenceExportPageOutcome =
  | { readonly kind: "created" | "updated" | "skipped_version_conflict" }
  | { readonly kind: "failed"; readonly reason: ConfluenceExportPageFailureReason };

function pageFailureReasonFrom(error: unknown): ConfluenceExportPageFailureReason {
  if (error instanceof ConfluenceWriteError && error.kind !== "version_conflict") {
    return error.kind;
  }
  return "unknown";
}

export interface RunConfluenceExportDeps {
  confluenceExportConfigStore: Pick<ConfluenceExportConfigStore, "claimExportLease" | "releaseExportLease" | "recordExportResult">;
  /** Only `.decrypt` is used — the stored `apiTokenCiphertext` is decrypted
   *  once per run, transiently, immediately before constructing this run's
   *  `ConfluenceWriteClient` (Security review: "decrypted only transiently
   *  inside the Phase 5 write client's request construction"). */
  confluenceExportCredentialCipher: Pick<ConfluenceExportCredentialCipher, "decrypt">;
  confluenceExportPageMapStore: ConfluenceExportPageMapStore;
  /** Only `.getTenantConfig` — resolves `accessLevel` for `QueryContext`,
   *  see this file's own header comment. */
  structureStore: Pick<StructureStore, "getTenantConfig">;
  wikiContent: Pick<WikiContent, "getPage" | "getStructureTree">;
  createWriteClient: CreateConfluenceWriteClient;
  clock?: Clock;
  /** Defaults to `DEFAULT_EXPORT_LEASE_DURATION_MS` — see that constant's
   *  own doc comment (domain/confluence-export-config.ts). */
  leaseDurationMs?: number;
  /** Counter callback for `wiki_confluence_export_pages_total{outcome,
   *  reason}` — optional so unit tests that don't care about metrics can
   *  omit it, same convention `search/app`'s `SynthesizeAnswer.onOutcome`
   *  and `connectors/webhook`'s `receive-webhook.ts` `onBatchRejected`/
   *  `onSignatureFailure`/`onManifestRejected` already established (this
   *  module never imports `@opentelemetry/api` itself; the composition root
   *  creates the real counter and passes this callback in). Called once per
   *  node the walk visits, at the same point each node's outcome is
   *  decided. */
  onPageOutcome?(outcome: ConfluenceExportPageOutcome): void;
  /** Counter callback for `wiki_confluence_export_runs_total{outcome}` —
   *  same optional-callback convention as `onPageOutcome` above. Called
   *  exactly once per `execute()` call, with the SAME
   *  `RunConfluenceExportOutcome` the call resolves to. */
  onRunOutcome?(outcome: RunConfluenceExportOutcome): void;
  /** `memory_visibility_reads_total{surface="export",viewer_kind="none"}`, once per run; the export carries no viewer. */
  onVisibilityRead?(surface: "export"): void;
}

interface NodeOutcome {
  readonly kind: "created" | "updated" | "skipped_version_conflict";
  readonly confluencePageId: string;
}

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RunConfluenceExport {
  constructor(private readonly deps: RunConfluenceExportDeps) {}

  async execute(input: RunConfluenceExportInput): Promise<RunConfluenceExportResult> {
    const { tenantId } = input;
    const clock = this.deps.clock ?? DEFAULT_CLOCK;
    const leaseDurationMs = this.deps.leaseDurationMs ?? DEFAULT_EXPORT_LEASE_DURATION_MS;
    const claimedAt = clock.now().toISOString();

    const config = await this.deps.confluenceExportConfigStore.claimExportLease(tenantId, claimedAt, leaseDurationMs);
    if (config === null) {
      // No write-client call is ever made on this path (judgment call 1,
      // this file's header comment).
      this.deps.onRunOutcome?.("already_running");
      return { outcome: "already_running", created: 0, updated: 0, skippedVersionConflict: 0, failed: 0 };
    }

    const stats = { created: 0, updated: 0, skippedVersionConflict: 0, failed: 0 };
    let firstNodeError: string | null = null;

    try {
      // Everything in this try block runs BEFORE any per-node walk step —
      // a failure here is a run_failed outcome, distinct from a per-node
      // failed count (this file's own header comment).
      const tenantConfig = await this.deps.structureStore.getTenantConfig(tenantId);
      if (tenantConfig === null) {
        throw new TenantConfigNotFoundError(tenantId);
      }

      // No `viewer` key: the export is a no-viewer caller and sees org rows only (spec-shared-memory.md finding 5).
      this.deps.onVisibilityRead?.("export");
      const queryContext: QueryContext = {
        tenantId,
        accessLevel: tenantConfig.accessLevel,
        asOf: claimedAt,
        includeSuperseded: false,
        includeExpired: false,
      };

      const apiToken = this.deps.confluenceExportCredentialCipher.decrypt(config.apiTokenCiphertext);
      const writeClient = this.deps.createWriteClient({ baseUrl: config.baseUrl, apiToken });

      const tree = await this.deps.wikiContent.getStructureTree(queryContext);

      // Siblings are independent — only parent-before-child ordering is a
      // real requirement (a child's write needs its parent's already-
      // resolved Confluence page id), never sibling-before-sibling. Walking
      // one level's siblings concurrently instead of a sequential for-loop
      // cuts a wide tree's wall-clock time from the sum of every sibling's
      // round-trip latency down to the slowest one, with no correctness
      // change: `stats`/`firstNodeError` are plain counters/a single
      // set-once value mutated only at `await` boundaries, which JS's
      // single-threaded execution makes safe without extra locking.
      const walk = async (nodes: readonly StructureTreeNode[], parentConfluenceId: string): Promise<void> => {
        await Promise.all(
          nodes.map(async (node) => {
            try {
              const outcome = await this.exportOneNode(node, parentConfluenceId, config.spaceKey, tenantId, writeClient, queryContext);
              this.deps.onPageOutcome?.({ kind: outcome.kind });
              if (outcome.kind === "created") {
                stats.created++;
              } else if (outcome.kind === "updated") {
                stats.updated++;
              } else {
                stats.skippedVersionConflict++;
              }
              // Pre-order: children nest under THIS node's resolved
              // Confluence page id (create/adopt/update all produce one).
              await walk(node.children, outcome.confluencePageId);
            } catch (error) {
              stats.failed++;
              firstNodeError = firstNodeError ?? messageFrom(error);
              this.deps.onPageOutcome?.({ kind: "failed", reason: pageFailureReasonFrom(error) });
              // Judgment call 3 (this file's header comment) — this node's
              // subtree is skipped, never visited; the walk continues to
              // sibling/remaining nodes.
            }
          }),
        );
      };
      await walk(tree.nodes, config.rootPageId);

      // Best-effort, own try/catch (NOT the outer catch below): the walk
      // itself already succeeded (real Confluence pages may have been
      // created/updated, `stats` already reflects the true per-node
      // outcomes) — a failure to persist last_export_at/last_export_error
      // here is a bookkeeping failure, not an export failure, and must not
      // fall into the outer catch and report `run_failed` with non-zero
      // created/updated counts and `failed: 0`, a self-contradictory signal
      // against `wiki_confluence_export_pages_total` (bug found by
      // bug-hunting, 2026-09-05: this call previously sat outside its own
      // try/catch, so exactly that happened on a transient DB blip after an
      // otherwise fully successful run).
      try {
        await this.deps.confluenceExportConfigStore.recordExportResult(tenantId, claimedAt, firstNodeError);
      } catch (cause) {
        // eslint-disable-next-line no-console
        console.error("wiki: RunConfluenceExport — recordExportResult failed after a successful walk", { tenantId, cause });
      }
      this.deps.onRunOutcome?.("completed");
      return { outcome: "completed", ...stats };
    } catch (error) {
      const message = messageFrom(error);
      try {
        await this.deps.confluenceExportConfigStore.recordExportResult(tenantId, claimedAt, message);
      } catch {
        // Best-effort — this is already the run's own failure path; a
        // failure persisting THAT failure must not turn a resolvable
        // run_failed outcome into an unhandled rejection (the lease is
        // still released below via `finally` either way).
      }
      this.deps.onRunOutcome?.("run_failed");
      return { outcome: "run_failed", ...stats };
    } finally {
      // Fencing-token release — see this file's header comment and
      // ConfluenceExportConfigStore.releaseExportLease's own doc comment.
      await this.deps.confluenceExportConfigStore.releaseExportLease(tenantId, claimedAt);
    }
  }

  /** Shared by every branch below that persists a page-map row — all four
   *  (create / adopt / update / 409 re-sync) write the identical
   *  `{tenantId, wikiPageId, confluencePageId, confluenceVersion}` shape,
   *  always sourced from a `ConfluencePageRef` a write-client call just
   *  returned (finding: previously hand-built separately at each call
   *  site). */
  private async upsertPageMap(tenantId: string, wikiPageId: string, ref: ConfluencePageRef): Promise<ConfluenceExportPageMapRecord> {
    return this.deps.confluenceExportPageMapStore.upsert({
      tenantId,
      wikiPageId,
      confluencePageId: ref.id,
      confluenceVersion: ref.version,
    });
  }

  private async exportOneNode(
    node: StructureTreeNode,
    parentConfluenceId: string,
    spaceKey: string,
    tenantId: string,
    writeClient: ConfluenceWriteClient,
    queryContext: QueryContext,
  ): Promise<NodeOutcome> {
    const page = await this.deps.wikiContent.getPage({ slug: node.slug }, queryContext);
    const wikiPageId = wikiPageIdFromRef(page.ref);
    const storageHtml = markdownToConfluenceStorage(page.body);

    const existing = await this.deps.confluenceExportPageMapStore.get(tenantId, wikiPageId);

    if (existing === null) {
      return this.createOrAdoptNode(tenantId, wikiPageId, parentConfluenceId, spaceKey, page, storageHtml, writeClient);
    }

    return this.updateExistingNode(tenantId, wikiPageId, spaceKey, existing, page, storageHtml, writeClient);
  }

  /** `existing === null` branch of `exportOneNode` — no page-map row yet, so
   *  this page is either brand-new (create) or already exists in Confluence
   *  under this title from a prior manual setup (adopt). */
  private async createOrAdoptNode(
    tenantId: string,
    wikiPageId: string,
    parentConfluenceId: string,
    spaceKey: string,
    page: PageContent,
    storageHtml: string,
    writeClient: ConfluenceWriteClient,
  ): Promise<NodeOutcome> {
    // Safety net against creating a duplicate if a same-titled page already
    // exists under the root from a prior manual setup. Deliberately
    // space-scoped, not parent-scoped — see confluence-test-server.ts /
    // ConfluenceWriteClient.findPageByTitle's own doc comments for the
    // disclosed collision limitation this accepts.
    const found = await writeClient.findPageByTitle(spaceKey, page.title);
    if (found === null) {
      const created = await writeClient.createPage(spaceKey, parentConfluenceId, page.title, storageHtml);
      await this.upsertPageMap(tenantId, wikiPageId, created);
      return { kind: "created", confluencePageId: created.id };
    }

    // Adopt into the map, then immediately sync content against the
    // discovered version — judgment call 2, this file's header comment.
    try {
      const adopted = await writeClient.updatePage(found.id, page.title, storageHtml, found.version);
      await this.upsertPageMap(tenantId, wikiPageId, adopted);
      return { kind: "updated", confluencePageId: adopted.id };
    } catch (error) {
      if (error instanceof ConfluenceWriteError && error.kind === "version_conflict") {
        // The same self-heal the already-mapped branch (updateExistingNode)
        // performs — a concurrent edit landed between this branch's own
        // `findPageByTitle` read and this `updatePage` write. There is no
        // page-map row yet to fall back to on a failed re-sync (this page
        // has never been mapped before), so the last-known id from the
        // ORIGINAL `findPageByTitle` lookup above (`found.id`) is the
        // fallback instead.
        const resynced = await writeClient.findPageByTitle(spaceKey, page.title);
        if (resynced !== null) {
          await this.upsertPageMap(tenantId, wikiPageId, resynced);
        }
        return { kind: "skipped_version_conflict", confluencePageId: resynced?.id ?? found.id };
      }
      throw error;
    }
  }

  /** `existing !== null` branch of `exportOneNode` — page already has a
   *  Confluence page-map row, so this is a plain update with 409 self-heal. */
  private async updateExistingNode(
    tenantId: string,
    wikiPageId: string,
    spaceKey: string,
    existing: ConfluenceExportPageMapRecord,
    page: PageContent,
    storageHtml: string,
    writeClient: ConfluenceWriteClient,
  ): Promise<NodeOutcome> {
    try {
      const updated = await writeClient.updatePage(existing.confluencePageId, page.title, storageHtml, existing.confluenceVersion);
      await this.upsertPageMap(tenantId, wikiPageId, updated);
      return { kind: "updated", confluencePageId: updated.id };
    } catch (error) {
      if (error instanceof ConfluenceWriteError && error.kind === "version_conflict") {
        // Self-heals rather than sticking forever (docs/plans/
        // plan-complete-wiki.md Phase 5, a `plan-review` blocking finding,
        // pass 2): re-fetch the page's CURRENT Confluence version so the
        // NEXT run's updatePage targets reality, without ever overwriting
        // the human's edit in the run that detected the conflict.
        const resynced = await writeClient.findPageByTitle(spaceKey, page.title);
        if (resynced !== null) {
          await this.upsertPageMap(tenantId, wikiPageId, resynced);
        }
        // If the re-sync lookup itself finds nothing (title changed/deleted
        // remotely since), the stale stored version is left as-is — the
        // next run hits the same 409 and retries the self-heal; never a
        // crash, never a force-overwrite. When the re-sync DOES find the
        // page, the returned id must be the RESYNCED one (not the stale
        // `existing.confluencePageId`) — a mismatch here would nest this
        // node's children under a parent id the map store no longer agrees
        // with.
        return { kind: "skipped_version_conflict", confluencePageId: resynced?.id ?? existing.confluencePageId };
      }
      throw error;
    }
  }
}
