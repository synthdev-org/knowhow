// The ONE integration contract test for this connector (rule-testing.md:
// "few, one per adapter"; plan-phase-3.md: "Per connector, one integration
// contract test against its real source API"). Mirrors the Bedrock/Vertex
// precedent (spec-indexing.md's provider contract tests) the same way
// confluence's own integration test does: a recorded-response variant runs
// routinely against a REAL local HTTP server standing in for GitHub's API
// (there's no real GitHub credential in this environment), catching
// request/response-shape regressions; a live variant is gated behind
// GITHUB_LIVE_TEST and never blocks CI without real credentials.
import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GitHubConnector, type GitHubInstanceConfig } from "./github-connector.js";

describe("GitHubConnector — recorded-response contract test", () => {
  let server: Server;
  let baseUrl: string;
  const expectedToken = "acme-test-token";

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }

      if (url.pathname === "/repos/acme/widgets/issues") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              number: 101,
              title: "Runbook gap",
              body: "The runbook is missing a rollback step.",
              html_url: "https://github.com/acme/widgets/issues/101",
              state: "open",
              updated_at: "2026-06-10T09:00:00.000Z",
              comments: 1,
              user: { login: "alice" },
            },
          ]),
        );
        return;
      }

      if (url.pathname === "/repos/acme/widgets/issues/101/comments") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            { body: "Agreed, filing a fix.", created_at: "2026-06-10T09:30:00.000Z", user: { login: "bob" } },
          ]),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  function instance(overrides: Partial<GitHubInstanceConfig> = {}): GitHubInstanceConfig {
    return {
      connectorInstance: "acme-github",
      tenantId: "acme",
      baseUrl,
      apiToken: expectedToken,
      containerKeys: ["acme/widgets"],
      ...overrides,
    };
  }

  it("fetches issues, inlines their comments, and maps a real HTTP response into a normalized SourceDocument upsert event", async () => {
    const connector = new GitHubConnector([instance()]);

    const response = await connector.fetchChanges({ tenantId: "acme", containerKey: "acme/widgets", cursor: null, limit: 25 });

    expect(response.hasMore).toBe(false);
    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({
          sourceId: "acme/widgets#issue/101",
          title: "Runbook gap",
          format: "markdown",
          assertedAt: "2026-06-10T09:00:00.000Z",
          sourceUrl: "https://github.com/acme/widgets/issues/101",
          content: expect.stringContaining("Agreed, filing a fix."),
        }),
      },
    ]);
  });

  it("surfaces an HTTP 401 from the real server as a ConnectorError of kind 'auth'", async () => {
    const connector = new GitHubConnector([instance({ apiToken: "wrong-token" })]);

    await expect(
      connector.fetchChanges({ tenantId: "acme", containerKey: "acme/widgets", cursor: null, limit: 25 }),
    ).rejects.toMatchObject({ name: "ConnectorError", kind: "auth" });
  });
});

// -- Live variant — gated, never blocks CI without real credentials --------
describe.skipIf(!process.env.GITHUB_LIVE_TEST)("GitHubConnector — live GitHub API (gated)", () => {
  it("fetches at least a first page from a real sandbox repository without throwing", async () => {
    const baseUrl = process.env.GITHUB_LIVE_BASE_URL ?? "https://api.github.com";
    const apiToken = process.env.GITHUB_LIVE_TOKEN;
    const containerKey = process.env.GITHUB_LIVE_REPO;
    if (!apiToken || !containerKey) {
      throw new Error("GITHUB_LIVE_TEST is set but GITHUB_LIVE_TOKEN/GITHUB_LIVE_REPO are not");
    }

    const connector = new GitHubConnector([
      { connectorInstance: "live", tenantId: "live", baseUrl, apiToken, containerKeys: [containerKey] },
    ]);

    const response = await connector.fetchAll({ tenantId: "live", containerKey, cursor: null, limit: 1 });

    expect(Array.isArray(response.events)).toBe(true);
    expect(typeof response.cursor).toBe("string");
  });
});
