import { describe, expect, it } from "vitest";

import { decodeCursor, encodeCursor } from "../domain/cursor.js";
import { GitHubConnector, type GitHubInstanceConfig } from "./github-connector.js";
import {
  comment,
  errorFetch,
  networkErrorFetch,
  openIssue,
  pullRequest,
  recordingScriptedFetch,
  review,
  scriptedFetch,
} from "./github-test-support.js";

const INSTANCE: GitHubInstanceConfig = {
  connectorInstance: "acme-github",
  tenantId: "acme",
  baseUrl: "https://api.github.com",
  apiToken: "test-token",
  containerKeys: ["acme/widgets"],
};

function baseRequest(overrides: Partial<{ cursor: string | null; limit: number; containerKey: string; tenantId: string }> = {}) {
  return {
    tenantId: overrides.tenantId ?? "acme",
    containerKey: overrides.containerKey ?? "acme/widgets",
    cursor: overrides.cursor ?? null,
    limit: overrides.limit ?? 25,
  };
}

describe("GitHubConnector", () => {
  it("declares descriptor.source 'github' with sweep-only deletion detection", () => {
    const connector = new GitHubConnector([INSTANCE], scriptedFetch({}));

    expect(connector.descriptor).toEqual({
      source: "github",
      supportsIncremental: true,
      supportsDeletionEvents: false,
      containerNoun: "repository",
    });
  });

  it("maps a single page of issues into upsert events and a terminal cursor", async () => {
    const i1 = openIssue({ number: 1, updated_at: "2026-06-01T10:00:00.000Z" });
    const i2 = openIssue({ number: 2, updated_at: "2026-06-01T10:05:00.000Z" });
    const connector = new GitHubConnector([INSTANCE], scriptedFetch({ 1: { issues: [i1, i2], hasNext: false } }));

    const response = await connector.fetchChanges(baseRequest());

    expect(response.hasMore).toBe(false);
    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "acme/widgets#issue/1" }) },
      { type: "upsert", document: expect.objectContaining({ sourceId: "acme/widgets#issue/2" }) },
    ]);
    expect(decodeCursor(response.cursor)).toEqual({ since: "2026-06-01T10:05:00.000Z", page: 1 });
  });

  it("maps a pull request into an upsert event with a 'pull'-qualified sourceId", async () => {
    const pr = pullRequest({ number: 9 });
    const connector = new GitHubConnector([INSTANCE], scriptedFetch({ 1: { issues: [pr], hasNext: false } }));

    const response = await connector.fetchChanges(baseRequest());

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "acme/widgets#pull/9" }) },
    ]);
  });

  it("fetches and inlines comments for an issue that reports comments > 0", async () => {
    const i1 = openIssue({ number: 1, comments: 1 });
    const c1 = comment({ body: "Confirmed." });
    const connector = new GitHubConnector([INSTANCE], scriptedFetch({ 1: { issues: [i1], hasNext: false } }, { 1: [c1] }));

    const response = await connector.fetchChanges(baseRequest());

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ content: expect.stringContaining("Confirmed.") }) },
    ]);
  });

  it("never requests comments for an issue that reports zero comments", async () => {
    const i1 = openIssue({ number: 1, comments: 0 });
    const { fetchImpl, calls } = recordingScriptedFetch({ 1: { issues: [i1], hasNext: false } });
    const connector = new GitHubConnector([INSTANCE], fetchImpl);

    await connector.fetchChanges(baseRequest());

    expect(calls.some((url) => url.pathname.includes("/comments"))).toBe(false);
  });

  it("fetches and inlines PR review comments and review verdicts for a pull request", async () => {
    const pr = pullRequest({ number: 9 });
    const reviewComment = comment({ user: { login: "carol" }, body: "nit: extract this" });
    const prReview = review({ user: { login: "dave" }, body: "Ship it once addressed." });
    const connector = new GitHubConnector(
      [INSTANCE],
      scriptedFetch({ 1: { issues: [pr], hasNext: false } }, {}, { 9: [reviewComment] }, { 9: [prReview] }),
    );

    const response = await connector.fetchChanges(baseRequest());

    const content = (response.events[0] as { document: { content: string } }).document.content;
    expect(content).toContain("nit: extract this");
    expect(content).toContain("Ship it once addressed.");
  });

  it("never requests review comments/reviews for a plain issue (not a pull request)", async () => {
    const i1 = openIssue({ number: 1 });
    const { fetchImpl, calls } = recordingScriptedFetch({ 1: { issues: [i1], hasNext: false } });
    const connector = new GitHubConnector([INSTANCE], fetchImpl);

    await connector.fetchChanges(baseRequest());

    expect(calls.some((url) => url.pathname.includes("/pulls/"))).toBe(false);
  });

  it("pages across multiple HTTP responses, advancing the page cursor and honoring hasMore", async () => {
    const i1 = openIssue({ number: 1, updated_at: "2026-06-01T10:00:00.000Z" });
    const i2 = openIssue({ number: 2, updated_at: "2026-06-01T10:05:00.000Z" });
    const connector = new GitHubConnector(
      [INSTANCE],
      scriptedFetch({
        1: { issues: [i1], hasNext: true },
        2: { issues: [i2], hasNext: false },
      }),
    );

    const firstPage = await connector.fetchChanges(baseRequest());
    expect(firstPage.hasMore).toBe(true);
    expect(decodeCursor(firstPage.cursor)).toEqual({ since: null, page: 2 });

    const secondPage = await connector.fetchChanges(baseRequest({ cursor: firstPage.cursor }));
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "acme/widgets#issue/2" }) },
    ]);
    expect(decodeCursor(secondPage.cursor)).toEqual({ since: "2026-06-01T10:05:00.000Z", page: 1 });
  });

  it("resumes from a persisted hi-water cursor, applying the since filter on the next request", async () => {
    const i1 = openIssue({ number: 1, updated_at: "2026-06-01T10:30:00.000Z" });
    const { fetchImpl, calls } = recordingScriptedFetch({ 1: { issues: [i1], hasNext: false } });
    const connector = new GitHubConnector([INSTANCE], fetchImpl);

    await connector.fetchChanges(baseRequest({ cursor: encodeCursor({ since: "2026-06-01T10:00:00.000Z", page: 1 }) }));

    expect(calls).toHaveLength(1);
    expect(calls[0].searchParams.get("since")).toBe("2026-06-01T10:00:00.000Z");
  });

  it("skips re-emitting an issue whose updated_at exactly equals the since hi-water mark, since GitHub's since filter is inclusive", async () => {
    const stale = openIssue({ number: 1, updated_at: "2026-06-01T10:00:00.000Z" });
    const fresh = openIssue({ number: 2, updated_at: "2026-06-01T10:05:00.000Z" });
    const { fetchImpl, calls } = recordingScriptedFetch({ 1: { issues: [stale, fresh], hasNext: false } });
    const connector = new GitHubConnector([INSTANCE], fetchImpl);

    const response = await connector.fetchChanges(
      baseRequest({ cursor: encodeCursor({ since: "2026-06-01T10:00:00.000Z", page: 1 }) }),
    );

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "acme/widgets#issue/2" }) },
    ]);
    expect(calls.some((url) => url.pathname.includes("/issues/1/comments"))).toBe(false);
    expect(decodeCursor(response.cursor)).toEqual({ since: "2026-06-01T10:05:00.000Z", page: 1 });
  });

  it("fetchAll omits the since filter even when a hi-water cursor is present, enumerating the full live set", async () => {
    const i1 = openIssue({ number: 1 });
    const { fetchImpl, calls } = recordingScriptedFetch({ 1: { issues: [i1], hasNext: false } });
    const connector = new GitHubConnector([INSTANCE], fetchImpl);

    const response = await connector.fetchAll(
      baseRequest({ cursor: encodeCursor({ since: "2026-06-01T10:00:00.000Z", page: 1 }) }),
    );

    expect(calls[0].searchParams.get("since")).toBeNull();
    expect(calls[0].searchParams.get("state")).toBe("all");
    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "acme/widgets#issue/1" }) },
    ]);
  });

  it("throws a ConnectorError with kind 'permanent' for a request naming an unconfigured tenant/container pair", async () => {
    const connector = new GitHubConnector([INSTANCE], scriptedFetch({}));

    await expect(connector.fetchChanges(baseRequest({ containerKey: "unknown/repo" }))).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "permanent",
    });
  });

  it("propagates a classified ConnectorError (rate_limited) when the API returns HTTP 429", async () => {
    const connector = new GitHubConnector([INSTANCE], errorFetch(429, { "retry-after": "5" }));

    await expect(connector.fetchChanges(baseRequest())).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "rate_limited",
      retryAfterSeconds: 5,
    });
  });

  it("propagates a classified ConnectorError (rate_limited) when the API returns HTTP 403 with X-RateLimit-Remaining: 0", async () => {
    const connector = new GitHubConnector(
      [INSTANCE],
      errorFetch(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 30) }),
    );

    await expect(connector.fetchChanges(baseRequest())).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "rate_limited",
    });
  });

  it("propagates a classified ConnectorError (auth) when the API returns HTTP 401", async () => {
    const connector = new GitHubConnector([INSTANCE], errorFetch(401));

    await expect(connector.fetchChanges(baseRequest())).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "auth",
    });
  });

  it("propagates a classified ConnectorError (transient) on a network failure", async () => {
    const connector = new GitHubConnector([INSTANCE], networkErrorFetch("ECONNRESET"));

    await expect(connector.fetchChanges(baseRequest())).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "transient",
    });
  });

  it("rejects constructing two instances that configure the same container key for the same tenant", () => {
    const other: GitHubInstanceConfig = { ...INSTANCE, connectorInstance: "acme-github-2" };

    expect(() => new GitHubConnector([INSTANCE, other])).toThrow(/configured on both instance/);
  });

  it("allows two instances to reuse the same container key across different tenants", () => {
    const otherTenant: GitHubInstanceConfig = { ...INSTANCE, connectorInstance: "beta-github", tenantId: "beta" };

    expect(() => new GitHubConnector([INSTANCE, otherTenant])).not.toThrow();
  });
});
