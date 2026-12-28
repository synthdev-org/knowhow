// IngestSourcedPushEvent — sibling of the frozen `IngestPushEvent`
// (spec-agent-notes.md D1/D3). Same durable-enqueue contract, but the caller
// names its `source`, and may attach a per-event scopes override. Only sources
// registered at the composition root (`SourcedPushSource`) are accepted, each
// bound to its one container ref and a scopes allow-list predicate, so
// webhook decision 8 ("payloads may not supply scopes") stays structural.

import type { PushInboxStore, PushVisibility } from "../domain/push-inbox-store.js";
import type { SourcedPushSource } from "../domain/sourced-push-source.js";
import type { SyncEvent } from "../domain/spi.js";

export type SourcedPushRejectReason = "unregistered_source" | "container_mismatch" | "scopes_rejected" | "visibility_missing";

export class SourcedPushRejectedError extends Error {
  constructor(readonly reason: SourcedPushRejectReason) {
    super(`sourced push rejected: ${reason}`);
    this.name = "SourcedPushRejectedError";
  }
}

export interface IngestSourcedPushEventDeps {
  readonly pushInboxStore: Pick<PushInboxStore, "enqueue" | "deleteUpsertsForDocument" | "deleteUpsertsForPrefix">;
  readonly sources: readonly SourcedPushSource[];
  /** Feeds `connectors_push_rejected_total{source,reason}`; `source` is the registered name, or `unknown` for an unregistered one. Best-effort. */
  readonly onRejected?: (source: string, reason: SourcedPushRejectReason) => void;
}

export interface SourcedPushOptions {
  scopes?: readonly string[];
  visibility?: PushVisibility;
  ownerSubject?: string | null;
  /** Share stamp (sharer subject and ISO time); only meaningful on an org upsert. */
  sharedBy?: string | null;
  sharedAt?: string | null;
  /** ISO 8601 expiry; only meaningful on an upsert. */
  expiresAt?: string | null;
}

export class IngestSourcedPushEvent {
  private readonly bySource: ReadonlyMap<string, SourcedPushSource>;

  constructor(private readonly deps: IngestSourcedPushEventDeps) {
    this.bySource = new Map(deps.sources.map((s) => [s.source, s]));
  }

  async execute(
    tenantId: string,
    source: string,
    containerRef: string,
    event: SyncEvent,
    options?: SourcedPushOptions,
  ): Promise<void> {
    try {
      await this.executeUnobserved(tenantId, source, containerRef, event, options);
    } catch (error) {
      if (error instanceof SourcedPushRejectedError) {
        try {
          this.deps.onRejected?.(this.bySource.has(source) ? source : "unknown", error.reason);
        } catch {
          // telemetry is best-effort
        }
      }
      throw error;
    }
  }

  /** Drops every not-yet-applied upsert of one registered source whose document id starts with `sourceIdPrefix`
   *  (forget-all's pending half). The caller derives the prefix from an authenticated identity, never from input. Returns the count removed. */
  async dropUpsertsForPrefix(tenantId: string, source: string, containerRef: string, sourceIdPrefix: string, visibility?: string): Promise<number> {
    const registered = this.bySource.get(source);
    if (!registered) throw new SourcedPushRejectedError("unregistered_source");
    if (registered.containerRef !== containerRef) throw new SourcedPushRejectedError("container_mismatch");
    return this.deps.pushInboxStore.deleteUpsertsForPrefix(tenantId, containerRef, source, sourceIdPrefix, visibility);
  }

  private async executeUnobserved(
    tenantId: string,
    source: string,
    containerRef: string,
    event: SyncEvent,
    options?: SourcedPushOptions,
  ): Promise<void> {
    const registered = this.bySource.get(source);
    if (!registered) throw new SourcedPushRejectedError("unregistered_source");
    if (registered.containerRef !== containerRef) throw new SourcedPushRejectedError("container_mismatch");

    const scopes = options?.scopes ?? null;
    // An upsert must carry allowed scopes; a delete needs none.
    if (event.type === "upsert" && (scopes === null || !registered.scopesAllowed(scopes))) {
      throw new SourcedPushRejectedError("scopes_rejected");
    }

    const visibility = options?.visibility ?? null;
    const ownerSubject = options?.ownerSubject ?? null;
    const sharedBy = options?.sharedBy ?? null;
    const sharedAt = options?.sharedAt ?? null;
    const expiresAt = options?.expiresAt ?? null;
    if (event.type === "upsert" && registered.visibilityAllowed) {
      if (visibility === null || !registered.visibilityAllowed(visibility, ownerSubject, event.document.sourceId, sharedBy)) {
        throw new SourcedPushRejectedError("visibility_missing");
      }
    }

    await this.deps.pushInboxStore.enqueue({
      tenantId,
      source,
      containerRef,
      event,
      scopes: event.type === "upsert" ? scopes : null,
      ...(event.type === "upsert" && visibility !== null ? { visibility, ownerSubject, sharedBy, sharedAt } : {}),
      ...(event.type === "upsert" && expiresAt !== null ? { expiresAt } : {}),
    });

    if (event.type === "delete") {
      // The delete is durable above; now drop any not-yet-applied upsert of
      // the same key so a forget is not undone by a later drain (R20c).
      await this.deps.pushInboxStore.deleteUpsertsForDocument(tenantId, containerRef, source, event.sourceId);
    }
  }
}
