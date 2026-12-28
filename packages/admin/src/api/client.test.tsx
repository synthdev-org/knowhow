import { afterEach, describe, expect, it, vi } from "vitest";

import {
  bulkApproveConventionRules,
  decideConventionRule,
  listConventionRules,
  API_BASE_PATH,
  ApiHttpError,
  ApiNetworkError,
  LOGIN_ROUTE,
  apiGet,
  apiPost,
  clearConnectorQuarantine,
  deleteIndexingPolicy,
  getConflicts,
  getFailingDocuments,
  getIndexingDefault,
  getIndexingPolicies,
  getMemoryCosting,
  getMemoryCostingSpend,
  updateMemoryCosting,
  setIndexingDefault,
  setIndexingPolicy,
  getSession,
  listLlmUsageEntries,
  redeliverParkedEvents,
  retryConnectorSync,
  revertResolution,
} from "./client";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("apiGet", () => {
  it("attaches credentials, the accounts base path, and a timeout signal", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));

    await apiGet("/members", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${API_BASE_PATH}/members`);
    expect(init.credentials).toBe("include");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends no body and no content-type header for a bodyless request", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));

    await apiGet("/members", { fetchImpl });

    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBeUndefined();
    expect(init.headers).toBeUndefined();
  });

  it("navigates to the login route via window.location when no navigate override is supplied", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { error: "unauthenticated" }));
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, href: "" },
    });

    try {
      await expect(apiGet("/members", { fetchImpl })).rejects.toBeInstanceOf(ApiHttpError);
      expect(window.location.href).toBe(LOGIN_ROUTE);
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    }
  });

  it("retries once on a network failure and returns the successful result", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(jsonResponse(200, { members: [] }));

    const result = await apiGet<{ members: unknown[] }>("/members", { fetchImpl });

    expect(result).toEqual({ members: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("surfaces an ApiNetworkError once the retry also fails", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("network down"));

    await expect(apiGet("/members", { fetchImpl })).rejects.toBeInstanceOf(ApiNetworkError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("redirects to the login route and rejects on a 401 response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { error: "unauthenticated" }));
    const navigate = vi.fn();

    await expect(apiGet("/members", { fetchImpl, navigate })).rejects.toMatchObject({
      status: 401,
    });

    expect(navigate).toHaveBeenCalledWith(LOGIN_ROUTE);
  });

  it("rejects with ApiHttpError carrying the status and body for other failures", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { error: "forbidden" }));

    const error = await apiGet("/members", { fetchImpl }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiHttpError);
    expect((error as ApiHttpError).status).toBe(403);
    expect((error as ApiHttpError).body).toEqual({ error: "forbidden" });
  });

  it("uses the server-provided error string as the ApiHttpError's name and message", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { error: "forbidden" }));

    const error = await apiGet("/members", { fetchImpl }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiHttpError);
    expect((error as ApiHttpError).name).toBe("ApiHttpError");
    expect((error as ApiHttpError).message).toBe("forbidden");
  });

  it("falls back to a generic status message when the response body carries no error string", async () => {
    // An invalid-JSON body parses to `undefined` via parseJsonSafely, so
    // `body?.error` is undefined too — exercises the ApiHttpError
    // constructor's `??` fallback rather than the server-provided string.
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response("not json", { status: 500, headers: { "content-type": "text/plain" } }));

    const error = await apiGet("/members", { fetchImpl }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiHttpError);
    expect((error as ApiHttpError).message).toBe("request failed with status 500");
  });

  it("logs the method, path, and cause when a GET request fails after its retry", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = new TypeError("network down");
    const fetchImpl = vi.fn().mockRejectedValue(cause);

    await expect(apiGet("/members", { fetchImpl })).rejects.toBeInstanceOf(ApiNetworkError);

    expect(consoleError).toHaveBeenCalledWith("admin: request failed after retry", {
      method: "GET",
      path: "/members",
      cause,
    });
    consoleError.mockRestore();
  });
});

describe("apiPost", () => {
  it("never retries on a network failure", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("network down"));

    await expect(apiPost("/members/invite", { email: "a@b.com", role: "member" }, { fetchImpl })).rejects.toBeInstanceOf(
      ApiNetworkError,
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("carries a fixed name and message describing a network failure or timeout", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("network down"));

    const error = await apiPost("/members/invite", { email: "a@b.com", role: "member" }, { fetchImpl }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(ApiNetworkError);
    expect((error as ApiNetworkError).name).toBe("ApiNetworkError");
    expect((error as ApiNetworkError).message).toBe("request failed: network error or timeout");
  });

  it("logs the method, path, and cause when a non-GET request fails without retrying", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = new TypeError("network down");
    const fetchImpl = vi.fn().mockRejectedValue(cause);

    await expect(apiPost("/members/invite", { email: "a@b.com", role: "member" }, { fetchImpl })).rejects.toBeInstanceOf(
      ApiNetworkError,
    );

    expect(consoleError).toHaveBeenCalledWith("admin: request failed", {
      method: "POST",
      path: "/members/invite",
      cause,
    });
    consoleError.mockRestore();
  });

  it("surfaces a timeout as a network error state without retrying", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new DOMException("The operation was aborted.", "TimeoutError"));

    await expect(apiPost("/members/invite", { email: "a@b.com", role: "member" }, { fetchImpl })).rejects.toBeInstanceOf(
      ApiNetworkError,
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("attaches extra headers (e.g. the login screen's csrf token) alongside the JSON content-type", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));

    await apiPost("/login", { email: "a@b.com", password: "x" }, { fetchImpl }, { "x-csrf-token": "csrf-value" });

    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["x-csrf-token"]).toBe("csrf-value");
    expect(headers["content-type"]).toBe("application/json");
  });
});

// Code-review finding: AppShell's nav-gating role check and a wrapped
// screen's own role check each independently called GET /session, so a
// single navigation could fire two requests that raced against each other.
// getSession dedupes any calls sharing the real global fetch (the AppShell +
// screen pattern) into ONE in-flight request; a caller-supplied fetchImpl
// (every screen's test seam) always bypasses the cache so test isolation is
// unaffected.
describe("getSession", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("bypasses the shared cache and issues a fresh request every time a fetchImpl seam is supplied", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));

    await getSession({ fetchImpl });
    await getSession({ fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("dedupes concurrent calls against the real fetch into a single in-flight request", async () => {
    vi.resetModules();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));
    vi.stubGlobal("fetch", fetchMock);
    const { getSession: freshGetSession } = await import("./client");

    const [first, second] = await Promise.all([freshGetSession(), freshGetSession()]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${API_BASE_PATH}/session`);
    expect(first).toEqual({ userId: "u1", tenantId: "t1", role: "admin" });
    expect(second).toBe(first);
  });

  it("clears the cache on failure so the next call issues a fresh request rather than repeating the same rejection forever", async () => {
    vi.resetModules();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(500, { error: "unavailable" }))
      .mockResolvedValueOnce(jsonResponse(200, { userId: "u1", tenantId: "t1", role: "admin" }));
    vi.stubGlobal("fetch", fetchMock);
    // Re-imports ApiHttpError from the SAME fresh module instance
    // resetModules() creates — the top-level import's class and this one are
    // different identities after a reset, so `instanceof` against the
    // top-level import would spuriously fail.
    const { ApiHttpError: FreshApiHttpError, getSession: freshGetSession } = await import("./client");

    await expect(freshGetSession()).rejects.toBeInstanceOf(FreshApiHttpError);
    await expect(freshGetSession()).resolves.toEqual({ userId: "u1", tenantId: "t1", role: "admin" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("getConflicts", () => {
  it("encodes disposition, status, and limit into the query string when provided", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { conflicts: [], nextCursor: null }));

    await getConflicts({ disposition: "unresolved", status: "active", limit: 25 }, { fetchImpl });

    const [url] = fetchImpl.mock.calls[0] as [string];
    const query = new URL(url, "http://localhost").searchParams;
    expect(query.get("disposition")).toBe("unresolved");
    expect(query.get("status")).toBe("active");
    expect(query.get("limit")).toBe("25");
  });

  it("omits the query string entirely when no params are given", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { conflicts: [], nextCursor: null }));

    await getConflicts({}, { fetchImpl });

    const [url] = fetchImpl.mock.calls[0] as [string];
    expect(url).toBe(`${API_BASE_PATH}/conflicts`);
  });
});

describe("listLlmUsageEntries", () => {
  it("always encodes from/to, and only encodes optional filters/cursor/limit when provided", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { entries: [], nextCursor: null }));

    await listLlmUsageEntries({ from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" }, { fetchImpl });

    const [url] = fetchImpl.mock.calls[0] as [string];
    const query = new URL(url, "http://localhost").searchParams;
    expect(query.get("from")).toBe("2026-08-01T00:00:00.000Z");
    expect(query.get("to")).toBe("2026-08-08T00:00:00.000Z");
    expect(query.has("provider")).toBe(false);
    expect(query.has("model")).toBe(false);
    expect(query.has("callSite")).toBe(false);
    expect(query.has("status")).toBe(false);
    expect(query.has("cursor")).toBe(false);
    expect(query.has("limit")).toBe(false);
  });

  it("encodes every optional filter/cursor/limit when all are given", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { entries: [], nextCursor: null }));

    await listLlmUsageEntries(
      {
        from: "2026-08-01T00:00:00.000Z",
        to: "2026-08-08T00:00:00.000Z",
        provider: "openai",
        model: "gpt-4o",
        callSite: "wiki_page_synthesis",
        status: "error",
        cursor: "abc123",
        limit: 25,
      },
      { fetchImpl },
    );

    const [url] = fetchImpl.mock.calls[0] as [string];
    const query = new URL(url, "http://localhost").searchParams;
    expect(query.get("provider")).toBe("openai");
    expect(query.get("model")).toBe("gpt-4o");
    expect(query.get("callSite")).toBe("wiki_page_synthesis");
    expect(query.get("status")).toBe("error");
    expect(query.get("cursor")).toBe("abc123");
    expect(query.get("limit")).toBe("25");
  });
});

describe("revertResolution", () => {
  it("sends the note in the request body to the conflict's revert endpoint", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, undefined));

    await revertResolution("conflict-1", "reverting because X", { fetchImpl });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${API_BASE_PATH}/conflicts/conflict-1/revert`);
    expect(JSON.parse(init.body as string)).toEqual({ note: "reverting because X" });
  });
});

describe("clearConnectorQuarantine", () => {
  it("posts to the connector's clear-quarantine endpoint with the encoded ids", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, undefined));

    await clearConnectorQuarantine("confluence primary", "space docs", { fetchImpl });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `${API_BASE_PATH}/connectors/${encodeURIComponent("confluence primary")}/${encodeURIComponent("space docs")}/clear-quarantine`,
    );
    expect(init.method).toBe("POST");
  });
});

describe("retryConnectorSync", () => {
  it("posts to the connector instance's retry endpoint with the encoded ids", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { status: "requested" }));

    const result = await retryConnectorSync("confluence primary", "space docs", { fetchImpl });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `${API_BASE_PATH}/connectors/${encodeURIComponent("confluence primary")}/${encodeURIComponent("space docs")}/retry`,
    );
    expect(init.method).toBe("POST");
    expect(result).toEqual({ status: "requested" });
  });
});

describe("redeliverParkedEvents", () => {
  it("posts to the webhook container's redeliver endpoint with the encoded id", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { status: "requested" }));

    const result = await redeliverParkedEvents("container 1", { fetchImpl });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${API_BASE_PATH}/webhook-containers/${encodeURIComponent("container 1")}/redeliver`);
    expect(init.method).toBe("POST");
    expect(result).toEqual({ status: "requested" });
  });
});

describe("memory costing client", () => {
  it("hits the three routes with the right method, path and body", async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(200, {}));
    const deps = { fetchImpl };

    await getMemoryCosting(deps);
    await updateMemoryCosting({ period: "daily", alertPct: null }, deps);
    await getMemoryCostingSpend(deps);

    const seen = fetchImpl.mock.calls.map(([url, init]) => [(init as RequestInit).method, url, (init as RequestInit).body]);
    expect(seen).toEqual([
      ["GET", `${API_BASE_PATH}/memory-costing`, undefined],
      ["PUT", `${API_BASE_PATH}/memory-costing`, JSON.stringify({ period: "daily", alertPct: null })],
      ["GET", `${API_BASE_PATH}/memory-costing/spend`, undefined],
    ]);
  });
});

describe("indexing policy client", () => {
  it("hits the five routes with the right method, path and body", async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(200, {}));
    const deps = { fetchImpl };

    await getIndexingPolicies(deps);
    await setIndexingPolicy({ source: "code", containerKey: "a/b", llmEnrichment: false }, deps);
    await deleteIndexingPolicy("code", "a/b", deps);
    await getIndexingDefault(deps);
    await setIndexingDefault(false, deps);

    const seen = fetchImpl.mock.calls.map(([url, init]) => [(init as RequestInit).method, url, (init as RequestInit).body]);
    expect(seen).toEqual([
      ["GET", `${API_BASE_PATH}/indexing-policies`, undefined],
      ["PUT", `${API_BASE_PATH}/indexing-policies`, JSON.stringify({ source: "code", containerKey: "a/b", llmEnrichment: false })],
      ["DELETE", `${API_BASE_PATH}/indexing-policies?source=code&containerKey=a%2Fb`, undefined],
      ["GET", `${API_BASE_PATH}/indexing-default`, undefined],
      ["PUT", `${API_BASE_PATH}/indexing-default`, JSON.stringify({ llmEnrichmentDefault: false })],
    ]);
  });
});

describe("convention rules client", () => {
  const ok = (body: unknown) => vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));

  it("lists with only the defined, non-empty filters", async () => {
    const fetchImpl = ok({ rules: [], nextCursor: null });
    await listConventionRules({ status: "pending", profileId: "", cursor: undefined, limit: 100 }, { fetchImpl });
    expect(fetchImpl.mock.calls[0]![0]).toBe("/api/accounts/convention-rules?status=pending&limit=100");
  });

  it("encodes the rule id in the decision path and posts the body", async () => {
    const fetchImpl = ok({ rule: {}, changed: true, republish: "none" });
    await decideConventionRule("a/b c", { profileId: "p", decision: "approve", expectedStatus: "pending" }, { fetchImpl });
    expect(fetchImpl.mock.calls[0]![0]).toBe("/api/accounts/convention-rules/a%2Fb%20c/decision");
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1].body))).toEqual({ profileId: "p", decision: "approve", expectedStatus: "pending" });
  });

  it("posts bulk approve", async () => {
    const fetchImpl = ok({ approved: 1 });
    await bulkApproveConventionRules("p", "eslint", { fetchImpl });
    expect(fetchImpl.mock.calls[0]![0]).toBe("/api/accounts/convention-rules/bulk-approve");
  });
});

describe("getFailingDocuments", () => {
  it("GETs the admin-only route with both keys URL-encoded and the limit", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { documents: [], total: 0 }));
    await getFailingDocuments("my inst", "A/B", 10, { fetchImpl });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(`${API_BASE_PATH}/connectors/failing-documents?connectorInstance=my+inst&containerKey=A%2FB&limit=10`);
  });

  it("surfaces a member's 403 as an ApiHttpError", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { error: "forbidden" }));
    await expect(getFailingDocuments("a", "b", 10, { fetchImpl })).rejects.toMatchObject({ status: 403 });
  });
});
