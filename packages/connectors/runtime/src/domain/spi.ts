// The `Connector` SPI (docs/plans/plan-phase-3.md "The Connector SPI",
// spec-connectors.md "The Connector SPI"). Owned by
// `connectors/runtime/domain` per architecture rule 3 — the SPI's consumer
// is the runtime, and each connector plugin *implements* it as an adapter,
// exactly as adapters implement domain-owned ports. The runtime never
// imports a concrete connector; the composition root injects a registry
// (`source name -> Connector`) at wiring time (rule 5).
//
// Everything here is plain data (rule 10) — every shape below would survive
// JSON serialization over a network, which is what keeps "run a connector as
// its own process/service" a wiring change rather than a rewrite.
//
// `DocumentFormat` is imported from `@knowhow/indexing`, NOT redeclared here.
// It is the handshake with indexing/'s `Chunker` (spec-connectors.md
// "Normalization contract"; plan-seams.md's Connector-SPI register row) — a
// second, independent copy of this union would silently drift the moment
// indexing's Chunker adds a format the SPI doesn't know about (or vice
// versa). Re-exported from this module's barrel (index.ts) so connector
// plugins — which have a module-graph edge only to `connectors-runtime`,
// never to `indexing` directly (tools/module-graph.json) — can still name
// the type without a boundary-lint violation.
export type { DocumentFormat } from "@knowhow/indexing";

import type { DocumentFormat } from "@knowhow/indexing";

/**
 * Static capability/identity description of one connector type. One
 * `ConnectorDescriptor` per connector *module* (not per instance/container —
 * `confluence/` has one descriptor even though a tenant may configure many
 * Confluence instances/spaces).
 */
export interface ConnectorDescriptor {
  /** `'confluence' | 'slack' | 'github' | 'code' | ...` — matches
   *  `IndexDocumentInput.source` and the `connectors.instances[].source`
   *  config key. */
  readonly source: string;
  /** `false` => every sync this connector runs is a `fetchAll` sweep; there
   *  is no cheaper incremental path. */
  readonly supportsIncremental: boolean;
  /** `false` => this source never reports removals directly; deletions are
   *  detected only by sweep-diffing (every connector gets sweep diffing
   *  regardless — this flag only shortens the staleness window). */
  readonly supportsDeletionEvents: boolean;
  /** Human-facing noun for config/UX — `'space' | 'channel' | 'repository'`. */
  readonly containerNoun: string;
}

/**
 * One page-fetch request for one container. `tenantId` is lowercase-`d` per
 * the established named-DTO-field convention (spec-tenancy.md "Port",
 * carried through llm-usage's `LlmCallContext` and indexing's
 * `IndexDocumentInput`).
 */
export interface FetchRequest {
  readonly tenantId: string;
  /** Which space/channel/repo, from config — never inferred by the connector. */
  readonly containerKey: string;
  /** Opaque to the runtime; connector-defined. `null` means "start from the
   *  beginning" — every connector must tolerate this (re-sync from scratch). */
  readonly cursor: string | null;
  /** Max events this page may return — backpressure control. */
  readonly limit: number;
}

/**
 * One ingest-side document as the connector normalizes it. `sourceId` is
 * BARE — i.e. NOT instance-qualified. A bare id is stable and unique only
 * *within one connector instance* (a Confluence page id is unique within one
 * Atlassian site, not across two sites); the runtime is what qualifies it
 * with the owning `connector_instance` (`{connector_instance}:{sourceId}`,
 * see `instance-identity.ts`) before it ever reaches `indexing/`'s
 * `(tenant, source, source_id)` upsert key. Connectors never see or produce
 * the qualified form — that composition is the runtime's job alone
 * (plan-phase-3.md "Sweep-diff deletion", instance-scoped identity).
 */
export interface SourceDocument {
  readonly sourceId: string;
  readonly sourceUrl: string | null;
  readonly title: string | null;
  /** Normalized text in the declared `format` — the connector's only
   *  transformation job; no chunking, no enrichment. */
  readonly content: string;
  readonly format: DocumentFormat;
  /** ISO-8601 timestamp, per the connector *type*'s fixed derivation rule
   *  (e.g. Confluence: page version created-at; git: last commit author
   *  date). Becomes chunk `fact_context.asserted_at` — never ingestion time. */
  readonly assertedAt: string;
  /** Source-specific extras. Nothing in here is load-bearing for indexing. */
  readonly metadata: Record<string, unknown>;
}

export type SyncEvent =
  | { readonly type: "upsert"; readonly document: SourceDocument }
  | { readonly type: "delete"; readonly sourceId: string };

export interface FetchResponse {
  readonly events: SyncEvent[];
  /** Position after this page; the runtime persists this durably once the
   *  page's events have been delivered (cursor-first-delivered-then-saved —
   *  see plan-phase-3.md "At-least-once delivery"). */
  readonly cursor: string;
  readonly hasMore: boolean;
}

/**
 * The consumer-owned port itself (rule 3). The runtime loops each method
 * until `hasMore: false`, delivering events and persisting the returned
 * cursor after each page (that loop lives in `connectors/runtime/app`, a
 * later stage — not this domain-only slice).
 */
export interface Connector {
  readonly descriptor: ConnectorDescriptor;
  /** One page of *changes* for one container since `req.cursor`. Used for
   *  steady-state incremental syncs. */
  fetchChanges(req: FetchRequest): Promise<FetchResponse>;
  /** One page of the container's *full current enumeration* — used for
   *  first sync (cursor `null`) and for the whole-source deletion sweep's
   *  live-set enumeration. Paginated the same way as `fetchChanges`. */
  fetchAll(req: FetchRequest): Promise<FetchResponse>;
}
