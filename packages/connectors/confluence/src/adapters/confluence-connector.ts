// ConfluenceConnector — implements connectors/runtime's `Connector` SPI
// (spec-connectors.md, plan-phase-3.md "The four v1 connectors": confluence
// column). Owns the Confluence REST/CQL HTTP client and all Confluence-
// specific mapping/normalization; the runtime never imports this class
// directly (the composition root's one registration line injects it into
// the runtime's registry, keyed by source name — architecture rule 3/5).
import { ConnectorError, type Connector, type ConnectorDescriptor, type FetchRequest, type FetchResponse, type SyncEvent } from "@knowhow/connectors-runtime";

import { buildCql, decodeCursor, encodeCursor, maxIso, type ConfluenceContainerConfig, type ConfluenceCursor } from "../domain/cursor.js";
import { mapConfluencePageToSourceDocument, type ConfluencePageApiPayload } from "../domain/map-page.js";
import type { ConfluenceInstanceResolver, ResolvedConfluenceContainer } from "../domain/instance-resolver.js";
import { ConfluenceApiClient, type FetchImpl } from "./confluence-api-client.js";

export type { ConfluenceContainerConfig } from "../domain/cursor.js";

/**
 * One configured Confluence instance (spec-connectors.md "Configuration":
 * "An instance binds one connector type to one tenant with one credential
 * set"). `containers` are the per-container selection configs this instance
 * is configured to sync (`connectors.instances[].containers[]`) — each
 * either `mode: 'space'` (today's only mode; `containerKey` is a space key)
 * or `mode: 'page_subtree'` (spec-manage-confluence-index.md Decision 1;
 * `containerKey` is the root page id, `rootPageId` is the same value again
 * for `buildCql`'s use). Resolving auth refs to an actual token value is the
 * composition root's job, not this module's — by the time this shape is
 * constructed, `apiToken` is already the resolved secret.
 */
export interface ConfluenceInstanceConfig {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly baseUrl: string;
  readonly apiToken: string;
  /** Present for Atlassian Cloud instances — switches the API client to
   *  Basic auth (email + token) instead of Bearer (see
   *  ConfluenceApiClient's own doc comment). Absent for Data Center/Server. */
  readonly email?: string;
  readonly containers: readonly ConfluenceContainerConfig[];
}

/** Project-built (restricted) instances only: an id that is not a plain space key or numeric page id never reaches CQL. */
const RESTRICTED_SPACE_KEY = /^[A-Za-z0-9]{1,255}$/;
const RESTRICTED_PAGE_ID = /^[0-9]{1,19}$/;

/**
 * JUDGMENT CALL (documented in this stage's final report): the runtime's
 * `ConnectorRegistry` is keyed by SOURCE NAME only (`connectors/runtime/src/
 * app/types.ts`'s `ConnectorRegistry = ReadonlyMap<string, Connector>`, and
 * `SyncContainer` looks it up via `connectorRegistry.get(config.source)`),
 * and the frozen `FetchRequest` carries `tenantId`/`containerKey` but no
 * `connectorInstance` field to disambiguate which configured instance (and
 * therefore which base URL/credential) a request belongs to when a source
 * has more than one instance. Rather than widen the frozen SPI for this,
 * `ConfluenceConnector` is constructed with the FULL list of configured
 * Confluence instances (potentially several, e.g. two Atlassian sites for
 * two tenants, or two sites for the same tenant) and resolves
 * `(tenantId, containerKey) -> instance` itself at construction time — the
 * same "credentials are already baked into the Connector the registry
 * holds" property `ConnectorInstanceConfig`'s own doc comment describes.
 * `containerKey` uniqueness is enforced PER TENANT across all instances of
 * this source (constructor throws on a collision) since that's the only
 * information a `FetchRequest` carries to disambiguate.
 */
export class ConfluenceConnector implements Connector {
  readonly descriptor: ConnectorDescriptor = {
    source: "confluence",
    supportsIncremental: true,
    // Trashed pages report as deleted — a partial signal (a permanently
    // purged page that skips the trash entirely is never observed this
    // way). The whole-source sweep, built by the kernel, is the real
    // backstop (spec-connectors.md "Deletion events: partial (trashed) ->
    // sweep"). JUDGMENT CALL: `true`, since CQL's `status = trashed` filter
    // makes trash-detection cheap to implement and it materially shortens
    // the deletion-staleness window between sweeps.
    supportsDeletionEvents: true,
    containerNoun: "space",
  };

  private readonly resolver: ConfluenceInstanceResolver;

  /**
   * An array is the env form (wrapped in a static resolver, duplicate check kept); a resolver is the project form.
   * `restrictedFetch` serves ONLY instances the resolver marks `restricted` (SSRF guard, no redirects, capped body: R4);
   * env instances keep `fetchImpl` and behave exactly as before (R6).
   */
  constructor(
    instances: ConfluenceInstanceResolver | readonly ConfluenceInstanceConfig[],
    private readonly fetchImpl?: FetchImpl,
    private readonly restrictedFetch?: FetchImpl,
  ) {
    this.resolver = Array.isArray(instances)
      ? staticConfluenceInstanceResolver(instances as readonly ConfluenceInstanceConfig[])
      : (instances as ConfluenceInstanceResolver);
  }

  fetchChanges(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, { includeTrashed: true });
  }

  fetchAll(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, { includeTrashed: false });
  }

  private async resolveValidated(req: FetchRequest): Promise<ResolvedConfluenceContainer> {
    let resolved: ResolvedConfluenceContainer | undefined;
    try {
      resolved = await this.resolver.resolve(req.tenantId, req.containerKey);
    } catch {
      // Fixed text: a resolver failure's own message is never trusted to be free of credential detail.
      throw new ConnectorError("transient", `ConfluenceConnector: credential for space "${req.containerKey}" could not be resolved`);
    }
    if (!resolved) {
      throw new ConnectorError(
        "permanent",
        `ConfluenceConnector: no configured instance for tenant "${req.tenantId}" space "${req.containerKey}"`,
      );
    }
    if (resolved.restricted && !isSafeRestrictedContainer(resolved.container)) {
      throw new ConnectorError("permanent", "ConfluenceConnector: the stored container id is not valid");
    }
    if (resolved.restricted && !isPlainOrigin(resolved.baseUrl)) {
      // Fixed text: the stored URL may carry userinfo, which must never reach an error or a log.
      throw new ConnectorError("permanent", "ConfluenceConnector: the stored base URL is not valid");
    }
    if (resolved.restricted && !this.restrictedFetch) {
      throw new ConnectorError("permanent", "ConfluenceConnector: restricted fetch is not configured");
    }
    return resolved;
  }

  private async fetch(req: FetchRequest, opts: { readonly includeTrashed: boolean }): Promise<FetchResponse> {
    const resolved = await this.resolveValidated(req);
    const { container } = resolved;
    const client = new ConfluenceApiClient(resolved.baseUrl, resolved.apiToken, resolved.restricted ? this.restrictedFetch : this.fetchImpl, resolved.email);

    const cursor = decodeCursor(req.cursor);
    const cql = buildCql(container, cursor, opts.includeTrashed);
    const page = await client.searchContent(cql, cursor.start, req.limit);

    const { events, maxSeenIso } = collectSyncEvents(page.results, opts, resolved, cursor.since);

    const hasMore = Boolean(page._links?.next);
    // Confluence's own offset advances by every result this page returned,
    // regardless of the client-side type/status filtering above (a
    // non-"page" result still occupies a result slot Confluence's `start`
    // parameter must account for).
    const nextStart = cursor.start + page.results.length;

    // Accumulate across every page of this run rather than trusting the
    // terminal page's own `maxSeenIso` alone — see `ConfluenceCursor`'s
    // `runMaxSeen` doc comment for why the terminal page's own max isn't
    // always the run's true max once status filtering is in play.
    const runMaxSeen = maxIso(cursor.runMaxSeen, maxSeenIso);

    const nextCursor: ConfluenceCursor = hasMore
      ? { since: cursor.since, start: nextStart, runMaxSeen }
      : { since: runMaxSeen, start: 0, runMaxSeen: null };

    warnIfEmptySubtreeMatch(container, opts, req, resolved, cursor, events, hasMore);

    return { events, cursor: encodeCursor(nextCursor), hasMore };
  }
}

/**
 * Classifies each raw Confluence result into a `SyncEvent` (or skips it) and
 * tracks the hi-water mark `since` advances to (see `fetch`'s former inline
 * loop, extracted only to shrink Cognitive Complexity — behavior unchanged).
 *
 * Also implements the client-side de-duplication `cursor.ts`'s own doc
 * comment promises: because the CQL `lastModified >=` bound is truncated
 * down to the minute (`toCqlDateLiteral`), a page whose full-precision
 * `version.when` is at/before the exact `since` instant can legitimately be
 * re-returned by Confluence within that boundary minute. Without this
 * filter, such a page is re-emitted as an `upsert` on every subsequent
 * incremental tick for as long as no newer edit lands in a later minute —
 * wasted re-ingestion, and each re-ingest resets the page's extracted facts'
 * `assertedAt`, artificially keeping them "fresh" in `RankingPolicy`'s
 * staleness decay forever. Only relevant to a delta query with a `since`
 * bound (`opts.includeTrashed && since !== null`) — `fetchAll` never applies
 * `since` to its CQL at all, so it has nothing to re-return that this needs
 * to filter.
 */
function collectSyncEvents(
  results: readonly ConfluencePageApiPayload[],
  opts: { readonly includeTrashed: boolean },
  config: { readonly baseUrl: string },
  since: string | null,
): { readonly events: SyncEvent[]; readonly maxSeenIso: string | null } {
  const events: SyncEvent[] = [];
  let maxSeenIso = since;

  for (const result of results) {
    if (result.type !== "page") continue;
    if (opts.includeTrashed && since !== null && result.version.when <= since) continue;

    const event = classifyResult(result, opts.includeTrashed, config.baseUrl);
    if (!event) continue;
    events.push(event);

    if (maxSeenIso === null || result.version.when > maxSeenIso) {
      maxSeenIso = result.version.when;
    }
  }

  return { events, maxSeenIso };
}

function classifyResult(result: ConfluencePageApiPayload, includeTrashed: boolean, baseUrl: string): SyncEvent | undefined {
  if (result.status === "trashed") {
    // A full/live enumeration must never include trashed pages — they are
    // not part of the live set (spec-connectors.md's sweep union would
    // otherwise "resurrect" a just-trashed page).
    return includeTrashed ? { type: "delete", sourceId: result.id } : undefined;
  }
  if (result.status === "current") {
    return { type: "upsert", document: mapConfluencePageToSourceDocument(result, baseUrl) };
  }
  return undefined;
}

// Misconfiguration signal (spec-manage-confluence-index.md WP1): a
// rootPageId that doesn't exist, or isn't visible to this connector's
// credentials, produces a CQL query that matches zero pages — otherwise
// indistinguishable from "correctly configured, genuinely empty subtree" or
// "not yet synced". Because the page_subtree CQL branch always includes
// `id = rootPageId` (Decision 1), the check needs no cross-call aggregation:
// a single fetchAll (full enumeration) call whose FIRST page
// (cursor.start === 0) returns zero events and no further pages is
// sufficient to mean "this subtree, as currently configured, matches
// nothing." Gated to full enumerations (`!opts.includeTrashed`) rather than
// every incremental fetchChanges tick — full sweeps run far less often,
// keeping log volume low; an incremental fetchChanges call legitimately
// returns zero events on every quiet period regardless of
// misconfiguration, so checking it there would be noise, not signal.
function warnIfEmptySubtreeMatch(
  container: ConfluenceContainerConfig,
  opts: { readonly includeTrashed: boolean },
  req: FetchRequest,
  config: { readonly connectorInstance?: string },
  cursor: ConfluenceCursor,
  events: readonly SyncEvent[],
  hasMore: boolean,
): void {
  if (container.mode === "page_subtree" && !opts.includeTrashed && cursor.start === 0 && events.length === 0 && !hasMore) {
    console.warn(
      "connectors/confluence: page_subtree container matched zero pages — check rootPageId is correct and visible to this connector's credentials",
      { tenantId: req.tenantId, ...(config.connectorInstance !== undefined ? { connectorInstance: config.connectorInstance } : {}), containerKey: req.containerKey, rootPageId: container.rootPageId },
    );
  }
}

function isSafeRestrictedContainer(container: ConfluenceContainerConfig): boolean {
  return container.mode === "page_subtree"
    ? RESTRICTED_PAGE_ID.test(container.rootPageId ?? "") && container.containerKey === container.rootPageId
    : RESTRICTED_SPACE_KEY.test(container.containerKey);
}

/** The env form: `(tenant, container) -> instance` fixed at construction; a container on two instances of one tenant is a config error. */
export function staticConfluenceInstanceResolver(instances: readonly ConfluenceInstanceConfig[]): ConfluenceInstanceResolver {
  const index = new Map<string, { config: ConfluenceInstanceConfig; container: ConfluenceContainerConfig }>();
  for (const config of instances) {
    for (const container of config.containers) {
      const key = indexKey(config.tenantId, container.containerKey);
      const existing = index.get(key);
      if (existing) {
        throw new Error(
          `ConfluenceConnector: space "${container.containerKey}" for tenant "${config.tenantId}" is configured on both ` +
            `instance "${existing.config.connectorInstance}" and "${config.connectorInstance}" — a container key ` +
            "must be unique per tenant for this source (FetchRequest carries no connectorInstance to disambiguate further).",
        );
      }
      index.set(key, { config, container });
    }
  }
  return {
    resolve: async (tenantId, containerKey) => {
      const found = index.get(indexKey(tenantId, containerKey));
      if (!found) return undefined;
      const { config, container } = found;
      return { baseUrl: config.baseUrl, apiToken: config.apiToken, email: config.email, container, connectorInstance: config.connectorInstance };
    },
  };
}

function indexKey(tenantId: string, containerKey: string): string {
  return `${tenantId}\0${containerKey}`;
}

/** Project-built instances only: a stored base URL with userinfo, query or fragment is refused at fetch, as it is at write. */
function isPlainOrigin(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.username === "" && u.password === "" && u.search === "" && u.hash === "";
  } catch {
    return false;
  }
}
