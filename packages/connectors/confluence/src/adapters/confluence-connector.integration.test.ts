// The ONE integration contract test for this connector (rule-testing.md:
// "few, one per adapter"; plan-phase-3.md: "Per connector, one integration
// contract test against its real source API"). Mirrors the Bedrock/Vertex
// precedent (spec-indexing.md's provider contract tests): a recorded-
// response variant runs routinely against a REAL local HTTP server standing
// in for Confluence (there's no real Confluence credential in this
// environment), catching request/response-shape regressions; a live variant
// is gated behind CONFLUENCE_LIVE_TEST and never blocks CI without real
// credentials.
import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConfluenceConnector, type ConfluenceInstanceConfig } from "./confluence-connector.js";

describe("ConfluenceConnector — recorded-response contract test", () => {
  let server: Server;
  let baseUrl: string;
  const expectedToken = "acme-test-token";

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "unauthorized" }));
        return;
      }

      if (url.pathname !== "/rest/api/content/search") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "not found" }));
        return;
      }

      // Distinguishes a `space` CQL query from a `page_subtree` one (the
      // `ancestor = ...` clause) so this one recorded server can back both
      // the existing space-mode contract test and the new page_subtree one
      // (WP1) without a second server.
      const cql = url.searchParams.get("cql") ?? "";
      const results = cql.includes("ancestor")
        ? [
            {
              id: "202",
              type: "page",
              status: "current",
              title: "Subtree Child",
              space: { key: "ARCH" },
              version: { number: 3, when: "2026-06-11T09:00:00.000Z" },
              body: { storage: { value: "<p>Subtree child body</p>" } },
              _links: { webui: "/spaces/ARCH/pages/202/Subtree-Child" },
            },
          ]
        : [
            {
              id: "101",
              type: "page",
              status: "current",
              title: "Runbook",
              space: { key: "ARCH" },
              version: { number: 5, when: "2026-06-10T09:00:00.000Z" },
              body: { storage: { value: '<ac:structured-macro ac:name="toc" /><p>Runbook body</p>' } },
              _links: { webui: "/spaces/ARCH/pages/101/Runbook" },
            },
          ];

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results, size: results.length, start: 0, limit: 25, _links: {} }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  function instance(overrides: Partial<ConfluenceInstanceConfig> = {}): ConfluenceInstanceConfig {
    return {
      connectorInstance: "acme-confluence",
      tenantId: "acme",
      baseUrl,
      apiToken: expectedToken,
      containers: [{ containerKey: "ARCH", mode: "space" }],
      ...overrides,
    };
  }

  it("fetches and maps a real HTTP response into a normalized SourceDocument upsert event", async () => {
    const connector = new ConfluenceConnector([instance()]);

    const response = await connector.fetchChanges({ tenantId: "acme", containerKey: "ARCH", cursor: null, limit: 25 });

    expect(response.hasMore).toBe(false);
    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({
          sourceId: "101",
          title: "Runbook",
          content: "<p>Runbook body</p>",
          format: "html",
          assertedAt: "2026-06-10T09:00:00.000Z",
          sourceUrl: `${baseUrl}/spaces/ARCH/pages/101/Runbook`,
        }),
      },
    ]);
  });

  it("surfaces an HTTP 401 from the real server as a ConnectorError of kind 'auth'", async () => {
    const connector = new ConfluenceConnector([instance({ apiToken: "wrong-token" })]);

    await expect(
      connector.fetchChanges({ tenantId: "acme", containerKey: "ARCH", cursor: null, limit: 25 }),
    ).rejects.toMatchObject({ name: "ConnectorError", kind: "auth" });
  });

  it("fetches and maps a page_subtree CQL query's real HTTP response into the expected page set (WP1)", async () => {
    const connector = new ConfluenceConnector([
      instance({ containers: [{ containerKey: "200", mode: "page_subtree", rootPageId: "200" }] }),
    ]);

    const response = await connector.fetchChanges({ tenantId: "acme", containerKey: "200", cursor: null, limit: 25 });

    expect(response.hasMore).toBe(false);
    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({
          sourceId: "202",
          title: "Subtree Child",
          sourceUrl: `${baseUrl}/spaces/ARCH/pages/202/Subtree-Child`,
        }),
      },
    ]);
  });
});

// -- Live variant — gated, never blocks CI without real credentials --------
describe.skipIf(!process.env.CONFLUENCE_LIVE_TEST)("ConfluenceConnector — live Confluence API (gated)", () => {
  it("fetches at least a first page from a real sandbox space without throwing", async () => {
    const baseUrl = process.env.CONFLUENCE_LIVE_BASE_URL;
    const apiToken = process.env.CONFLUENCE_LIVE_TOKEN;
    const containerKey = process.env.CONFLUENCE_LIVE_SPACE_KEY;
    if (!baseUrl || !apiToken || !containerKey) {
      throw new Error(
        "CONFLUENCE_LIVE_TEST is set but CONFLUENCE_LIVE_BASE_URL/CONFLUENCE_LIVE_TOKEN/CONFLUENCE_LIVE_SPACE_KEY are not",
      );
    }

    const connector = new ConfluenceConnector([
      { connectorInstance: "live", tenantId: "live", baseUrl, apiToken, containers: [{ containerKey, mode: "space" }] },
    ]);

    const response = await connector.fetchAll({ tenantId: "live", containerKey, cursor: null, limit: 1 });

    expect(Array.isArray(response.events)).toBe(true);
    expect(typeof response.cursor).toBe("string");
  });
});
