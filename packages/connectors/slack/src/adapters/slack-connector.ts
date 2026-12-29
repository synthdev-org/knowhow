// SlackConnector — implements connectors/runtime's `Connector` SPI
// (spec-connectors.md, plan-phase-3.md "The four v1 connectors": slack
// column). Owns the Slack Web API client and all Slack-specific mapping/
// normalization/thread-and-digest assembly; the runtime never imports this
// class directly (the composition root's one registration line injects it
// into the runtime's registry, keyed by source name — architecture rule 3/5).
import { ConnectorError, type Connector, type ConnectorDescriptor, type FetchRequest, type FetchResponse, type SyncEvent } from "@knowhow/connectors-runtime";

import { compareTs, decodeCursor, encodeCursor, maxTs, type SlackCursor, type SlackOpenThread } from "../domain/cursor.js";
import { digestBucketBounds, digestQueryOldest, groupByDigestBucket, type SlackDigestGranularity } from "../domain/digest-bucket.js";
import { mapDigestToSourceDocument } from "../domain/map-digest.js";
import { mapThreadToSourceDocument } from "../domain/map-thread.js";
import { isBareReply, isThreadRoot, type SlackMessageApiPayload } from "../domain/slack-message.js";
import type { SlackInstanceResolver } from "../domain/instance-resolver.js";
import { SlackApiClient, type FetchImpl } from "./slack-api-client.js";

const DEFAULT_DIGEST_GRANULARITY: SlackDigestGranularity = "day";
/** Backstop against a pathologically long-lived Slack thread producing an
 *  unbounded `conversations.replies` drain within a single outer page —
 *  mirrors the conformance suite's own 1000-page paging-loop guard. */
const MAX_INNER_PAGES = 1_000;

/** One channel this connector instance is configured to sync
 *  (spec-connectors.md "Configuration"). `digestGranularity` overrides the
 *  instance default for THIS channel only — the same instance-default/
 *  container-override composition `resolveContextDefaults` (connectors/
 *  runtime, a different config axis) already establishes elsewhere. */
export interface SlackChannelConfig {
  readonly containerKey: string;
  readonly digestGranularity?: SlackDigestGranularity;
}

/**
 * One configured Slack instance (spec-connectors.md "Configuration": "An
 * instance binds one connector type to one tenant with one credential set" —
 * "a tenant with two Slack workspaces runs two instances"). Resolving the
 * `bot_token` auth ref to an actual secret value is the composition root's
 * job, not this module's — by the time this shape is constructed, `botToken`
 * is already the resolved secret.
 */
export interface SlackInstanceConfig {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly botToken: string;
  /** Instance-wide default; per-channel `digestGranularity` overrides it.
   *  Defaults to `'day'` if neither is set (this stage's brief). */
  readonly digestGranularity?: SlackDigestGranularity;
  readonly channels: readonly SlackChannelConfig[];
}

/**
 * JUDGMENT CALL (documented in this stage's final report): same shape as
 * `ConfluenceConnector`'s — the runtime's `ConnectorRegistry` is keyed by
 * SOURCE NAME only and the frozen `FetchRequest` carries no
 * `connectorInstance` field, so `SlackConnector` is constructed with the FULL
 * list of configured Slack instances and resolves `(tenantId, containerKey)
 * -> instance` itself at construction time. `containerKey` (channel id)
 * uniqueness is enforced PER TENANT across all instances of this source
 * (constructor throws on a collision).
 */
export class SlackConnector implements Connector {
  readonly descriptor: ConnectorDescriptor = {
    source: "slack",
    supportsIncremental: true,
    // Slack doesn't reliably report deletions (spec-connectors.md "Deletion
    // events: no"); correctness relies entirely on the kernel's whole-source
    // sweep-diff backstop.
    supportsDeletionEvents: false,
    containerNoun: "channel",
  };

  private readonly resolver: SlackInstanceResolver;
  /** Display names are cosmetic and per-channel: kept per `(tenant, channel)`, never keyed by or holding a token.
   *  shortcut: never evicted when a channel goes away; a name map per channel is small, bound it if channels churn. */
  private readonly displayNameCaches = new Map<string, Map<string, string>>();

  /** An array is the env form (wrapped in a static resolver, duplicate check kept); a resolver is the project form. */
  constructor(
    instances: SlackInstanceResolver | readonly SlackInstanceConfig[],
    private readonly fetchImpl?: FetchImpl,
  ) {
    this.resolver = Array.isArray(instances) ? staticSlackInstanceResolver(instances as readonly SlackInstanceConfig[]) : (instances as SlackInstanceResolver);
  }

  fetchChanges(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, { fullSweep: false });
  }

  fetchAll(req: FetchRequest): Promise<FetchResponse> {
    return this.fetch(req, { fullSweep: true });
  }

  private async resolveInstance(req: FetchRequest) {
    let resolved;
    try {
      resolved = await this.resolver.resolve(req.tenantId, req.containerKey);
    } catch {
      // Fixed text: a resolver failure's own message is never trusted to be free of credential detail.
      throw new ConnectorError("transient", `SlackConnector: credential for channel "${req.containerKey}" could not be resolved`);
    }
    if (!resolved) {
      throw new ConnectorError(
        "permanent",
        `SlackConnector: no configured instance for tenant "${req.tenantId}" channel "${req.containerKey}"`,
      );
    }
    return resolved;
  }

  private async fetch(req: FetchRequest, opts: { readonly fullSweep: boolean }): Promise<FetchResponse> {
    const resolved = await this.resolveInstance(req);
    const client = new SlackApiClient(resolved.botToken, this.fetchImpl);
    const displayNameCache = this.displayNameCacheFor(indexKey(req.tenantId, req.containerKey));

    const cursor = decodeCursor(req.cursor);
    // fetchAll (the full live-set enumeration for first-sync / whole-source
    // sweep) must ignore the hi-water mark entirely — same reasoning as
    // confluence's fetchAll ignoring `lastModified`: a still-live-but-
    // unmodified-since message must still appear in the live set.
    const oldest = opts.fullSweep ? null : cursor.sinceTs;
    const page = await client.history(req.containerKey, { oldest, cursor: cursor.historyCursor, limit: req.limit });

    const { threadRoots, unthreaded, maxSeenTs } = classifyPage(page.messages, startingMaxTs(cursor, opts.fullSweep));

    const events: SyncEvent[] = [];

    // Newly-discovered thread roots this page — drained/emitted in full, and
    // recorded so a FUTURE incremental sync can tell whether they're still
    // gaining replies once their root's `ts` has scrolled behind the next
    // `sinceTs` hi-water mark (see cursor.ts's `SlackOpenThread` doc
    // comment for why this exists).
    const newlyTrackedThreads: SlackOpenThread[] = [];
    for (const root of threadRoots) {
      const threadMessages = await this.drainReplies(client, req.containerKey, root.ts, req.limit);
      const displayNames = await this.resolveDisplayNames(client, displayNameCache, threadMessages);
      events.push({ type: "upsert", document: mapThreadToSourceDocument(req.containerKey, threadMessages, displayNames) });
      newlyTrackedThreads.push({ rootTs: root.ts, replyCount: threadMessages.length - 1 });
    }

    const granularity = resolved.digestGranularity ?? DEFAULT_DIGEST_GRANULARITY;
    await this.emitDigests(client, req, displayNameCache, unthreaded, granularity, events);

    const openThreads = await this.carryOpenThreads(client, req, displayNameCache, cursor, opts.fullSweep, newlyTrackedThreads, events);

    const nextCursor: SlackCursor = page.hasMore
      ? { sinceTs: cursor.sinceTs, historyCursor: page.nextCursor, openThreads, runMaxTs: maxSeenTs }
      : { sinceTs: maxSeenTs, historyCursor: null, openThreads, runMaxTs: null };

    return { events, cursor: encodeCursor(nextCursor), hasMore: page.hasMore };
  }

  private async emitDigests(
    client: SlackApiClient,
    req: FetchRequest,
    displayNameCache: Map<string, string>,
    unthreaded: readonly SlackMessageApiPayload[],
    granularity: SlackDigestGranularity,
    events: SyncEvent[],
  ): Promise<void> {
    const touchedBuckets = groupByDigestBucket(unthreaded, granularity);
    for (const bucketLabel of touchedBuckets.keys()) {
      // Re-fetch the bucket's FULL message range, not just this page's slice
      // — see map-digest.ts's doc comment: a digest document must always
      // reflect the whole bucket so it never regresses on re-emission.
      const bucketMessages = await this.drainDigestRange(client, req.containerKey, bucketLabel, granularity, req.limit);
      const displayNames = await this.resolveDisplayNames(client, displayNameCache, bucketMessages);
      events.push({
        type: "upsert",
        document: mapDigestToSourceDocument(req.containerKey, granularity, bucketLabel, bucketMessages, displayNames),
      });
    }
  }

  /** `openThreads` carry-forward (see cursor.ts's doc comment):
   *  - A full sweep already re-drains every live thread root unconditionally — reset.
   *  - The FIRST page of a fresh incremental sync (`historyCursor: null`) is the one
   *    point re-checking tracked threads exactly once is safe.
   *  - A later page of the same sync just accumulates this page's new roots. */
  private async carryOpenThreads(
    client: SlackApiClient,
    req: FetchRequest,
    displayNameCache: Map<string, string>,
    cursor: SlackCursor,
    fullSweep: boolean,
    newlyTrackedThreads: readonly SlackOpenThread[],
    events: SyncEvent[],
  ): Promise<readonly SlackOpenThread[]> {
    if (fullSweep) return [];
    if (cursor.historyCursor !== null) return [...cursor.openThreads, ...newlyTrackedThreads];
    const survivors: SlackOpenThread[] = [];
    for (const openThread of cursor.openThreads) {
      const recheck = await this.recheckOpenThread(client, req.containerKey, displayNameCache, req.limit, openThread);
      if (recheck.event) events.push(recheck.event);
      if (recheck.survivor) survivors.push(recheck.survivor);
    }
    return [...survivors, ...newlyTrackedThreads];
  }

  private displayNameCacheFor(key: string): Map<string, string> {
    let cache = this.displayNameCaches.get(key);
    if (!cache) this.displayNameCaches.set(key, (cache = new Map()));
    return cache;
  }

  /** Re-drains a thread tracked from a PREVIOUS incremental sync as still
   *  possibly-growing (see cursor.ts's `SlackOpenThread` doc comment) and
   *  compares its actual message count against the count last observed.
   *  Growth re-emits the updated thread document and keeps tracking it;
   *  no growth (the thread has gone quiet) or the thread being unreachable
   *  at all (deleted, or a transient Slack error) both stop tracking it —
   *  a dropped thread that's actually still live falls back to the
   *  whole-source sweep's existing staleness bound, never a hard failure of
   *  the whole incremental sync over one thread. */
  private async recheckOpenThread(
    client: SlackApiClient,
    containerKey: string,
    displayNameCache: Map<string, string>,
    limit: number,
    openThread: SlackOpenThread,
  ): Promise<{ event: SyncEvent | null; survivor: SlackOpenThread | null }> {
    let threadMessages: SlackMessageApiPayload[];
    try {
      threadMessages = await this.drainReplies(client, containerKey, openThread.rootTs, limit);
    } catch {
      return { event: null, survivor: null };
    }

    const replyCount = threadMessages.length - 1;
    if (replyCount === openThread.replyCount) {
      return { event: null, survivor: null };
    }

    const displayNames = await this.resolveDisplayNames(client, displayNameCache, threadMessages);
    return {
      event: { type: "upsert", document: mapThreadToSourceDocument(containerKey, threadMessages, displayNames) },
      survivor: { rootTs: openThread.rootTs, replyCount },
    };
  }

  /** Drains `conversations.replies` to completion — a thread document must
   *  be assembled from its COMPLETE message set, never a partial page. */
  private async drainReplies(
    client: SlackApiClient,
    containerKey: string,
    threadTs: string,
    limit: number,
  ): Promise<SlackMessageApiPayload[]> {
    const messages: SlackMessageApiPayload[] = [];
    let cursor: string | null = null;
    let hasMore = true;
    let pagesSeen = 0;

    while (hasMore) {
      pagesSeen += 1;
      if (pagesSeen > MAX_INNER_PAGES) {
        throw new Error(`SlackConnector: conversations.replies for thread "${threadTs}" exceeded ${MAX_INNER_PAGES} pages`);
      }
      const page = await client.replies(containerKey, threadTs, cursor, limit);
      messages.push(...page.messages);
      cursor = page.nextCursor;
      hasMore = page.hasMore;
    }

    return messages;
  }

  /** Drains `conversations.history` over one digest bucket's full
   *  `[startTs, endTs)` range, filtering to only unthreaded messages (thread
   *  roots/replies in the same time range are assembled as their own
   *  documents, never folded into a digest). */
  private async drainDigestRange(
    client: SlackApiClient,
    containerKey: string,
    bucketLabel: string,
    granularity: SlackDigestGranularity,
    limit: number,
  ): Promise<SlackMessageApiPayload[]> {
    const { startTs, endTs } = digestBucketBounds(bucketLabel, granularity);
    const oldest = digestQueryOldest(startTs);
    const messages: SlackMessageApiPayload[] = [];
    let cursor: string | null = null;
    let hasMore = true;
    let pagesSeen = 0;

    while (hasMore) {
      pagesSeen += 1;
      if (pagesSeen > MAX_INNER_PAGES) {
        throw new Error(`SlackConnector: conversations.history digest range "${bucketLabel}" exceeded ${MAX_INNER_PAGES} pages`);
      }
      const page = await client.history(containerKey, { oldest, latest: endTs, cursor, limit });
      for (const message of page.messages) {
        if (message.subtype === undefined && !isThreadRoot(message) && !isBareReply(message)) {
          messages.push(message);
        }
      }
      cursor = page.nextCursor;
      hasMore = page.hasMore;
    }

    return messages.sort((a, b) => compareTs(a.ts, b.ts));
  }

  private async resolveDisplayNames(
    client: SlackApiClient,
    cache: Map<string, string>,
    messages: readonly SlackMessageApiPayload[],
  ): Promise<ReadonlyMap<string, string>> {
    const userIds = new Set<string>();
    for (const message of messages) {
      if (message.user) userIds.add(message.user);
      // Also resolve users only ever MENTIONED in message text (`<@U123>`),
      // not just authors — otherwise a mention of a user who never posted in
      // this thread/bucket would render as their raw id.
      for (const match of message.text.matchAll(/<@([A-Z0-9]+)>/g)) {
        userIds.add(match[1]);
      }
    }

    for (const userId of userIds) {
      if (cache.has(userId)) continue;
      const displayName = await client.userDisplayName(userId);
      if (displayName) cache.set(userId, displayName);
    }

    return cache;
  }
}

function indexKey(tenantId: string, containerKey: string): string {
  return `${tenantId} ${containerKey}`;
}

/** The env form: `(tenant, channel) -> instance` fixed at construction; a channel on two instances of one tenant is a config error. */
export function staticSlackInstanceResolver(instances: readonly SlackInstanceConfig[]): SlackInstanceResolver {
  const index = new Map<string, { config: SlackInstanceConfig; channel: SlackChannelConfig }>();
  for (const config of instances) {
    for (const channel of config.channels) {
      const key = indexKey(config.tenantId, channel.containerKey);
      const existing = index.get(key);
      if (existing) {
        throw new Error(
          `SlackConnector: channel "${channel.containerKey}" for tenant "${config.tenantId}" is configured on ` +
            `both instance "${existing.config.connectorInstance}" and "${config.connectorInstance}" — a ` +
            "container key must be unique per tenant for this source (FetchRequest carries no connectorInstance to disambiguate further).",
        );
      }
      index.set(key, { config, channel });
    }
  }
  return {
    resolve: async (tenantId, channelKey) => {
      const found = index.get(indexKey(tenantId, channelKey));
      if (!found) return undefined;
      return { botToken: found.config.botToken, digestGranularity: found.channel.digestGranularity ?? found.config.digestGranularity };
    },
  };
}

/** Slack's `conversations.history` returns messages NEWEST-first, so a multi-page run's terminal page
 *  typically holds the OLDEST messages: the running max is carried across pages via `cursor.runMaxTs`
 *  (see cursor.ts). The first page (`historyCursor === null`) starts fresh for a full sweep, or from
 *  the persisted hi-water mark for an incremental run. */
function startingMaxTs(cursor: SlackCursor, fullSweep: boolean): string | null {
  if (cursor.historyCursor !== null) return cursor.runMaxTs;
  return fullSweep ? null : cursor.sinceTs;
}

function classifyPage(
  messages: readonly SlackMessageApiPayload[],
  startMax: string | null,
): { threadRoots: SlackMessageApiPayload[]; unthreaded: SlackMessageApiPayload[]; maxSeenTs: string | null } {
  const threadRoots: SlackMessageApiPayload[] = [];
  const unthreaded: SlackMessageApiPayload[] = [];
  let maxSeenTs = startMax;
  for (const message of messages) {
    if (message.subtype !== undefined) continue; // system messages carry no document content
    if (isThreadRoot(message)) {
      threadRoots.push(message);
    } else if (!isBareReply(message)) {
      unthreaded.push(message);
    }
    maxSeenTs = maxTs(maxSeenTs, message.ts);
  }
  return { threadRoots, unthreaded, maxSeenTs };
}
