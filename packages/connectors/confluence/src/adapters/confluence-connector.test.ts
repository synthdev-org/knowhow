import { afterEach, describe, expect, it, vi } from "vitest";

import { decodeCursor, encodeCursor } from "../domain/cursor.js";
import { ConfluenceConnector, type ConfluenceInstanceConfig } from "./confluence-connector.js";
import {
  currentPage,
  draftPage,
  errorFetch,
  networkErrorFetch,
  nonPageResult,
  recordingScriptedFetch,
  scriptedFetch,
  trashedPage,
} from "./confluence-test-support.js";

const INSTANCE: ConfluenceInstanceConfig = {
  connectorInstance: "acme-confluence",
  tenantId: "acme",
  baseUrl: "https://acme.atlassian.net/wiki",
  apiToken: "test-token",
  containers: [{ containerKey: "ARCH", mode: "space" }],
};

function baseRequest(overrides: Partial<{ cursor: string | null; limit: number; containerKey: string; tenantId: string }> = {}) {
  return {
    tenantId: overrides.tenantId ?? "acme",
    containerKey: overrides.containerKey ?? "ARCH",
    cursor: overrides.cursor ?? null,
    limit: overrides.limit ?? 25,
  };
}

describe("ConfluenceConnector", () => {
  it("declares descriptor.source 'confluence' with sweep-backstopped deletion support", () => {
    const connector = new ConfluenceConnector([INSTANCE], scriptedFetch({}));

    expect(connector.descriptor).toEqual({
      source: "confluence",
      supportsIncremental: true,
      supportsDeletionEvents: true,
      containerNoun: "space",
    });
  });

  it("maps a single page of current pages into upsert events and a terminal cursor", async () => {
    const p1 = currentPage({ id: "1", version: { number: 1, when: "2026-06-01T10:00:00.000Z" } });
    const p2 = currentPage({ id: "2", version: { number: 1, when: "2026-06-01T10:05:00.000Z" } });
    const connector = new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [p1, p2], hasNext: false } }));

    const response = await connector.fetchChanges(baseRequest());

    expect(response.hasMore).toBe(false);
    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "1" }) },
      { type: "upsert", document: expect.objectContaining({ sourceId: "2" }) },
    ]);
    expect(decodeCursor(response.cursor)).toEqual({ since: "2026-06-01T10:05:00.000Z", start: 0, runMaxSeen: null });
  });

  it("maps a trashed page into a delete event", async () => {
    const p3 = trashedPage({ id: "3" });
    const connector = new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [p3], hasNext: false } }));

    const response = await connector.fetchChanges(baseRequest());

    expect(response.events).toEqual([{ type: "delete", sourceId: "3" }]);
  });

  it("skips a non-page search result (e.g. an attachment) without producing an event", async () => {
    const attachment = nonPageResult({ id: "99" });
    const connector = new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [attachment], hasNext: false } }));

    const response = await connector.fetchChanges(baseRequest());

    expect(response.events).toEqual([]);
  });

  it("skips a page whose status is neither 'current' nor 'trashed' (e.g. 'draft') without producing an event", async () => {
    const draft = draftPage({ id: "42" });
    const connector = new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [draft], hasNext: false } }));

    const response = await connector.fetchChanges(baseRequest());

    expect(response.events).toEqual([]);
  });

  it("advances the offset cursor by every result on the page, including ones skipped by type/status filtering", async () => {
    const attachment = nonPageResult({ id: "99" });
    const kept = currentPage({ id: "1", version: { number: 1, when: "2026-06-01T10:00:00.000Z" } });
    const connector = new ConfluenceConnector(
      [INSTANCE],
      scriptedFetch({ 0: { results: [attachment, kept], hasNext: true } }),
    );

    const response = await connector.fetchChanges(baseRequest());

    // Two results occupied this page's result slots (Confluence's own
    // `start` offset counts both), even though only one produced an event.
    // `runMaxSeen` carries the kept page's own `when` forward mid-run.
    expect(decodeCursor(response.cursor)).toEqual({ since: null, start: 2, runMaxSeen: "2026-06-01T10:00:00.000Z" });
    expect(response.events).toEqual([{ type: "upsert", document: expect.objectContaining({ sourceId: "1" }) }]);
  });

  it("pages across multiple HTTP responses, advancing the offset cursor and honoring hasMore", async () => {
    const p1 = currentPage({ id: "1", version: { number: 1, when: "2026-06-01T10:00:00.000Z" } });
    const p2 = currentPage({ id: "2", version: { number: 1, when: "2026-06-01T10:05:00.000Z" } });
    const connector = new ConfluenceConnector(
      [INSTANCE],
      scriptedFetch({
        0: { results: [p1], hasNext: true },
        1: { results: [p2], hasNext: false },
      }),
    );

    const firstPage = await connector.fetchChanges(baseRequest());
    expect(firstPage.hasMore).toBe(true);
    // Mid-run: `since` stays at the run's starting value (null), but
    // `runMaxSeen` carries p1's `when` forward to the next page.
    expect(decodeCursor(firstPage.cursor)).toEqual({ since: null, start: 1, runMaxSeen: "2026-06-01T10:00:00.000Z" });

    const secondPage = await connector.fetchChanges(baseRequest({ cursor: firstPage.cursor }));
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.events).toEqual([{ type: "upsert", document: expect.objectContaining({ sourceId: "2" }) }]);
    expect(decodeCursor(secondPage.cursor)).toEqual({ since: "2026-06-01T10:05:00.000Z", start: 0, runMaxSeen: null });
  });

  it("resumes from a persisted hi-water cursor, applying the lastModified >= filter on the next request", async () => {
    const p1 = currentPage({ id: "1", version: { number: 2, when: "2026-06-01T10:30:00.000Z" } });
    const { fetchImpl, calls } = recordingScriptedFetch({ 0: { results: [p1], hasNext: false } });
    const connector = new ConfluenceConnector([INSTANCE], fetchImpl);

    await connector.fetchChanges(baseRequest({ cursor: encodeCursor({ since: "2026-06-01T10:00:00.000Z", start: 0, runMaxSeen: null }) }));

    expect(calls).toHaveLength(1);
    expect(calls[0].searchParams.get("cql")).toContain('lastModified >= "2026-06-01 10:00"');
  });

  it("does not re-emit a page whose full-precision lastModified is at/before the exact hi-water instant, even though CQL's minute-truncated boundary would legitimately re-return it (cursor.ts's documented client-side de-duplication)", async () => {
    // p1 is the same page that produced the prior run's hi-water mark
    // (10:05:10.123Z, unchanged) and p2 is a genuinely new edit one minute
    // later. Confluence's CQL boundary truncates `since` down to "10:05" and
    // so legitimately re-returns p1 alongside p2 — the connector must filter
    // p1 back out itself rather than re-upserting unchanged content forever.
    const since = "2026-06-01T10:05:10.123Z";
    const p1 = currentPage({ id: "1", version: { number: 3, when: since } });
    const p2 = currentPage({ id: "2", version: { number: 1, when: "2026-06-01T10:06:00.000Z" } });
    const connector = new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [p1, p2], hasNext: false } }));

    const response = await connector.fetchChanges(baseRequest({ cursor: encodeCursor({ since, start: 0, runMaxSeen: null }) }));

    expect(response.events).toEqual([{ type: "upsert", document: expect.objectContaining({ sourceId: "2" }) }]);
    expect(decodeCursor(response.cursor)).toEqual({ since: "2026-06-01T10:06:00.000Z", start: 0, runMaxSeen: null });
  });

  it("carries the hi-water mark forward across a multi-page run even when the terminal page's own items are all filtered out by status (regression)", async () => {
    // p1 (non-terminal page) is a real, current-status upsert with a newer
    // lastModified than the run's starting `since`. The terminal page
    // returns only a draft — sorted last by `lastModified asc`, but
    // filtered out entirely by classifyResult — so its own maxSeenIso never
    // advances past the pre-run `since`. Without carrying p1's max forward
    // across pages, the persisted cursor would revert to the pre-run value,
    // causing the next incremental sync to re-fetch and re-upsert p1 forever.
    const since = "2026-06-01T09:00:00.000Z";
    const p1 = currentPage({ id: "1", version: { number: 2, when: "2026-06-01T10:00:00.000Z" } });
    const draftTail = draftPage({ id: "2", version: { number: 1, when: "2026-06-01T11:00:00.000Z" } });
    const connector = new ConfluenceConnector(
      [INSTANCE],
      scriptedFetch({
        0: { results: [p1], hasNext: true },
        1: { results: [draftTail], hasNext: false },
      }),
    );

    const firstPage = await connector.fetchChanges(baseRequest({ cursor: encodeCursor({ since, start: 0, runMaxSeen: null }) }));
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.events).toEqual([{ type: "upsert", document: expect.objectContaining({ sourceId: "1" }) }]);

    const secondPage = await connector.fetchChanges(baseRequest({ cursor: firstPage.cursor }));
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.events).toEqual([]);
    // The terminal page's own max (still `since`, since its only result was
    // filtered out) must not overwrite p1's already-observed, strictly
    // newer max from the earlier page.
    expect(decodeCursor(secondPage.cursor)).toEqual({ since: "2026-06-01T10:00:00.000Z", start: 0, runMaxSeen: null });
  });

  it("fetchAll ignores the lastModified hi-water mark and enumerates every current page, excluding trashed", async () => {
    const p1 = currentPage({ id: "1" });
    const p3 = trashedPage({ id: "3" });
    const { fetchImpl, calls } = recordingScriptedFetch({ 0: { results: [p1, p3], hasNext: false } });
    const connector = new ConfluenceConnector([INSTANCE], fetchImpl);

    const response = await connector.fetchAll(
      baseRequest({ cursor: encodeCursor({ since: "2026-06-01T10:00:00.000Z", start: 0, runMaxSeen: null }) }),
    );

    // "Ignores the hi-water mark" means no `lastModified >=` filter clause —
    // the harmless `order by lastModified asc` still legitimately contains
    // the substring "lastModified" and must not be mistaken for the filter.
    // The CQL carries no `status` clause at all (cursor.ts's own doc comment
    // — some real Confluence Cloud sites 400 on that field); "excluding
    // trashed" below is `classifyResult`'s client-side job, proven by the
    // scripted response including a trashed page (p3) that still doesn't
    // surface in `response.events`.
    expect(calls[0].searchParams.get("cql")).not.toContain("lastModified >=");
    expect(calls[0].searchParams.get("cql")).not.toContain("status");
    expect(response.events).toEqual([{ type: "upsert", document: expect.objectContaining({ sourceId: "1" }) }]);
  });

  it("throws a ConnectorError with kind 'permanent' for a request naming an unconfigured tenant/container pair", async () => {
    const connector = new ConfluenceConnector([INSTANCE], scriptedFetch({}));

    await expect(connector.fetchChanges(baseRequest({ containerKey: "UNKNOWN" }))).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "permanent",
    });
  });

  it("propagates a classified ConnectorError (rate_limited) when the API returns HTTP 429", async () => {
    const connector = new ConfluenceConnector([INSTANCE], errorFetch(429, { "retry-after": "5" }));

    await expect(connector.fetchChanges(baseRequest())).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "rate_limited",
      retryAfterSeconds: 5,
    });
  });

  it("propagates a classified ConnectorError (transient) on a network failure", async () => {
    const connector = new ConfluenceConnector([INSTANCE], networkErrorFetch("ECONNRESET"));

    await expect(connector.fetchChanges(baseRequest())).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "transient",
    });
  });

  it("rejects constructing two instances that configure the same container key for the same tenant", () => {
    const other: ConfluenceInstanceConfig = { ...INSTANCE, connectorInstance: "acme-confluence-2" };

    expect(() => new ConfluenceConnector([INSTANCE, other])).toThrow(/configured on both instance/);
  });

  it("allows two instances to reuse the same container key across different tenants", () => {
    const otherTenant: ConfluenceInstanceConfig = { ...INSTANCE, connectorInstance: "beta-confluence", tenantId: "beta" };

    expect(() => new ConfluenceConnector([INSTANCE, otherTenant])).not.toThrow();
  });

  describe("page_subtree mode (spec-manage-confluence-index.md WP1)", () => {
    const SUBTREE_INSTANCE: ConfluenceInstanceConfig = {
      connectorInstance: "acme-confluence",
      tenantId: "acme",
      baseUrl: "https://acme.atlassian.net/wiki",
      apiToken: "test-token",
      containers: [{ containerKey: "100", mode: "page_subtree", rootPageId: "100" }],
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("looks up a container's mode/rootPageId by containerKey and passes it to buildCql", async () => {
      const mixedInstance: ConfluenceInstanceConfig = {
        ...SUBTREE_INSTANCE,
        containers: [{ containerKey: "ARCH", mode: "space" }, ...SUBTREE_INSTANCE.containers],
      };
      const { fetchImpl, calls } = recordingScriptedFetch({ 0: { results: [], hasNext: false } });
      const connector = new ConfluenceConnector([mixedInstance], fetchImpl);

      await connector.fetchChanges(baseRequest({ containerKey: "ARCH" }));
      await connector.fetchChanges(baseRequest({ containerKey: "100" }));

      expect(calls[0]?.searchParams.get("cql")).toContain('space = "ARCH"');
      expect(calls[0]?.searchParams.get("cql")).not.toContain("ancestor");
      expect(calls[1]?.searchParams.get("cql")).toContain('(ancestor = "100" or id = "100")');
    });

    it("two overlapping containers (one space, one page_subtree) covering the same page each independently deliver an upsert for it (R4 — the runtime's existing idempotent upsert absorbs the redelivery, unchanged by this unit)", async () => {
      const mixedInstance: ConfluenceInstanceConfig = {
        ...SUBTREE_INSTANCE,
        containers: [{ containerKey: "ARCH", mode: "space" }, ...SUBTREE_INSTANCE.containers],
      };
      const overlappingPage = currentPage({ id: "101", version: { number: 1, when: "2026-06-01T10:00:00.000Z" } });
      const connector = new ConfluenceConnector(
        [mixedInstance],
        scriptedFetch({ 0: { results: [overlappingPage], hasNext: false } }),
      );

      const fromSpace = await connector.fetchChanges(baseRequest({ containerKey: "ARCH" }));
      const fromSubtree = await connector.fetchChanges(baseRequest({ containerKey: "100" }));

      expect(fromSpace.events).toEqual([{ type: "upsert", document: expect.objectContaining({ sourceId: "101" }) }]);
      expect(fromSubtree.events).toEqual([{ type: "upsert", document: expect.objectContaining({ sourceId: "101" }) }]);
    });

    it("logs a console.warn when a page_subtree container's full sweep (fetchAll) matches zero pages", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const connector = new ConfluenceConnector([SUBTREE_INSTANCE], scriptedFetch({ 0: { results: [], hasNext: false } }));

      await connector.fetchAll(baseRequest({ containerKey: "100" }));

      expect(warnSpy).toHaveBeenCalledWith(
        "connectors/confluence: page_subtree container matched zero pages — check rootPageId is correct and visible to this connector's credentials",
        expect.objectContaining({ tenantId: "acme", connectorInstance: "acme-confluence", containerKey: "100", rootPageId: "100" }),
      );
    });

    it("does not log the zero-pages warning when a page_subtree container's full sweep returns at least one page", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const page = currentPage({ id: "100" });
      const connector = new ConfluenceConnector([SUBTREE_INSTANCE], scriptedFetch({ 0: { results: [page], hasNext: false } }));

      await connector.fetchAll(baseRequest({ containerKey: "100" }));

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("does not log the zero-pages warning for a space-mode container returning zero pages", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const connector = new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [], hasNext: false } }));

      await connector.fetchAll(baseRequest());

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("does not log the zero-pages warning on an incremental (fetchChanges) call, even for a page_subtree container", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const connector = new ConfluenceConnector([SUBTREE_INSTANCE], scriptedFetch({ 0: { results: [], hasNext: false } }));

      await connector.fetchChanges(baseRequest({ containerKey: "100" }));

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });
});
