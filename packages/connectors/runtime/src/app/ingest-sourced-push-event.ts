// IngestSourcedPushEvent — sibling of the frozen `IngestPushEvent`
// (spec-agent-notes.md D1/D3). Same durable-enqueue contract, but the caller
// names its `source`, and may attach a per-event scopes override. Only sources
// registered at the composition root (`SourcedPushSource`) are accepted, each
// bound to its one container ref and a scopes allow-list predicate, so
// webhook decision 8 ("payloads may not supply scopes") stays structural.

import type { PushInboxStore } from "../domain/push-inbox-store.js";
import type { SourcedPushSource } from "../domain/sourced-push-source.js";
import type { SyncEvent } from "../domain/spi.js";

export class SourcedPushRejectedError extends Error {
  constructor(readonly reason: "unregistered_source" | "container_mismatch" | "scopes_rejected") {
    super(`sourced push rejected: ${reason}`);
    this.name = "SourcedPushRejectedError";
  }
}

export interface IngestSourcedPushEventDeps {
  readonly pushInboxStore: Pick<PushInboxStore, "enqueue" | "deleteUpsertsForDocument">;
  readonly sources: readonly SourcedPushSource[];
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
    options?: { scopes?: readonly string[] },
  ): Promise<void> {
    const registered = this.bySource.get(source);
    if (!registered) throw new SourcedPushRejectedError("unregistered_source");
    if (registered.containerRef !== containerRef) throw new SourcedPushRejectedError("container_mismatch");

    const scopes = options?.scopes ?? null;
    // An upsert must carry allowed scopes; a delete needs none.
    if (event.type === "upsert" && (scopes === null || !registered.scopesAllowed(scopes))) {
      throw new SourcedPushRejectedError("scopes_rejected");
    }

    await this.deps.pushInboxStore.enqueue({
      tenantId,
      source,
      containerRef,
      event,
      scopes: event.type === "upsert" ? scopes : null,
    });

    if (event.type === "delete") {
      // The delete is durable above; now drop any not-yet-applied upsert of
      // the same key so a forget is not undone by a later drain (R20c).
      await this.deps.pushInboxStore.deleteUpsertsForDocument(tenantId, containerRef, source, event.sourceId);
    }
  }
}
