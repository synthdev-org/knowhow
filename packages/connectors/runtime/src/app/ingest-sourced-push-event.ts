// IngestSourcedPushEvent — sibling of the frozen `IngestPushEvent`
// (spec-agent-notes.md D1/D3). Same durable-enqueue contract, but the caller
// names its `source`, and may attach a per-event scopes override. Only sources
// registered at the composition root (`SourcedPushSource`) are accepted, each
// bound to its one container ref and a scopes allow-list predicate, so
// webhook decision 8 ("payloads may not supply scopes") stays structural.

import type { PushInboxStore, PushVisibility } from "../domain/push-inbox-store.js";
import type { SourcedPushSource } from "../domain/sourced-push-source.js";
import type { SyncEvent } from "../domain/spi.js";

export type SourcedPushRejectReason = "unregistered_source" | "container_mismatch" | "scopes_rejected" | "visibility_missing" | "group_invalid";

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
  /** Required with `visibility: "group"`, rejected otherwise. */
  groupId?: string | null;
  /** Share stamp (sharer subject and ISO time); only meaningful on an org upsert. */
  sharedBy?: string | null;
  sharedAt?: string | null;
  /** ISO 8601 expiry; only meaningful on an upsert. */
  expiresAt?: string | null;
}

/** Fail closed: no checker, a throwing checker or a false answer all reject (the owner is a validated `user:<uuid>` by now). */
function groupMembershipAllowed(tenantId: string, registered: SourcedPushSource, options?: SourcedPushOptions): Promise<boolean> {
  const check = registered.groupAllowed;
  if (check === undefined) return Promise.resolve(false);
  // `.then` also turns a synchronous throw into a rejection, so every failure lands in `.catch`.
  return Promise.resolve()
    .then(() => check(tenantId, options?.ownerSubject ?? "", options?.groupId ?? ""))
    .catch(() => false);
}

/** The visibility the source gates, or a rejection. */
function requireVisibility(allowed: NonNullable<SourcedPushSource["visibilityAllowed"]>, sourceId: string, options: SourcedPushOptions = {}): PushVisibility {
  const { visibility = null, ownerSubject = null, sharedBy = null, groupId = null } = options;
  if (visibility === null || !allowed(visibility, ownerSubject, sourceId, sharedBy, groupId)) {
    throw new SourcedPushRejectedError("visibility_missing");
  }
  return visibility;
}

/** An upsert must carry allowed scopes and (when the source gates it) an allowed visibility; a delete needs neither. */
async function assertUpsertAllowed(tenantId: string, registered: SourcedPushSource, event: SyncEvent, scopes: readonly string[] | null, options?: SourcedPushOptions): Promise<void> {
  if (event.type !== "upsert") return;
  if (scopes === null || !registered.scopesAllowed(scopes)) throw new SourcedPushRejectedError("scopes_rejected");
  if (!registered.visibilityAllowed) return;
  const visibility = requireVisibility((...args) => registered.visibilityAllowed?.(...args) ?? false, event.document.sourceId, options);
  if (visibility === "group" && !(await groupMembershipAllowed(tenantId, registered, options))) throw new SourcedPushRejectedError("group_invalid");
}

function upsertExtras(event: SyncEvent, options?: SourcedPushOptions): Record<string, unknown> {
  if (event.type !== "upsert") return {};
  const visibility = options?.visibility ?? null;
  const expiresAt = options?.expiresAt ?? null;
  return {
    ...(visibility !== null ? { visibility, ownerSubject: options?.ownerSubject ?? null, groupId: options?.groupId ?? null, sharedBy: options?.sharedBy ?? null, sharedAt: options?.sharedAt ?? null } : {}),
    ...(expiresAt !== null ? { expiresAt } : {}),
  };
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
    await assertUpsertAllowed(tenantId, registered, event, scopes, options);

    await this.deps.pushInboxStore.enqueue({
      tenantId,
      source,
      containerRef,
      event,
      scopes: event.type === "upsert" ? scopes : null,
      ...upsertExtras(event, options),
    });

    if (event.type === "delete") {
      // The delete is durable above; now drop any not-yet-applied upsert of
      // the same key so a forget is not undone by a later drain (R20c).
      await this.deps.pushInboxStore.deleteUpsertsForDocument(tenantId, containerRef, source, event.sourceId);
    }
  }
}
