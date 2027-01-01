// Unit tests for knowhow_sources: a real McpServer + SDK Client over InMemoryTransport; only the SourceCatalogPort is
// faked (rule-testing rule 4). The handler is thin, so these pin what it owns: registration, the strict no-argument schema,
// that the caller reaches the port from the resolved principal only, grouping/ordering/totals, TOON, and the description.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { decode } from "@toon-format/toon";
import { describe, expect, it, vi } from "vitest";

import type { McpServerDeps, SourceCatalogCaller, SourceCatalogEntry, SourceCatalogPort } from "../../app/ports.js";
import type { ResolvedIdentityForQuery } from "../../domain/query-context.js";
import { toonEncoder } from "../toon-encoding.js";
import { registerTools, SOURCES_TOOL_DESCRIPTION } from "./tool-registrations.js";

const ME: ResolvedIdentityForQuery = { tenantId: "t1", accessLevel: "restricted", memberId: "m1", groupIds: ["g1"] };

const entry = (o: Partial<SourceCatalogEntry> = {}): SourceCatalogEntry => ({
  source: "code",
  label: "repo-a",
  project: null,
  enabled: true,
  documents: 3,
  lastIndexedAt: "2026-12-01T00:00:00.000Z",
  lastSyncAt: "2026-12-01T00:00:00.000Z",
  syncState: "ok",
  errorClass: null,
  llmEnrichment: "on",
  policyTier: "tenant_default",
  ...o,
});

function deps(catalog?: SourceCatalogPort): McpServerDeps {
  return {
    search: { execute: async () => { throw new Error("unused"); } },
    getRef: { execute: async () => { throw new Error("unused"); } },
    getRelated: { execute: async () => ({ kind: "NotFound" as const }) },
    identityResolver: { resolve: async () => ({ ok: false, reason: "unauthenticated" }) },
    compactFactContextEnabled: false,
    toonEncodingEnabled: true,
    toonEncoder,
    ...(catalog ? { sourceCatalog: catalog } : {}),
  };
}

async function connect(d: McpServerDeps, identity: ResolvedIdentityForQuery = ME) {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, d, identity);
  const [s, c] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const textOf = (r: unknown): string => ((r as { content: Array<{ text: string }> }).content[0] as { text: string }).text;

describe("knowhow_sources", () => {
  it("is registered only when a SourceCatalogPort is wired, as a read-only tool", async () => {
    const off = await connect(deps());
    expect((await off.client.listTools()).tools.map((t) => t.name)).not.toContain("knowhow_sources");
    await off.close();
    const on = await connect(deps({ list: async () => ({ sources: [], projectsEnabled: false, truncated: false }) }));
    const tool = (await on.client.listTools()).tools.find((t) => t.name === "knowhow_sources")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(Object.keys((tool.inputSchema as { properties: object }).properties)).toEqual(["response_format"]);
    await on.close();
  });

  it("gives the port the caller from the resolved principal only", async () => {
    const list = vi.fn(async (_c: SourceCatalogCaller) => ({ sources: [], projectsEnabled: false, truncated: false }));
    const { client, close } = await connect(deps({ list }));
    await client.callTool({ name: "knowhow_sources", arguments: {} });
    expect(list).toHaveBeenCalledWith({ tenantId: "t1", accessLevel: "restricted", viewer: "user:m1", viewerGroups: ["g1"] });
    await close();
  });

  it("gives an anonymous-org caller no viewer and no groups", async () => {
    const list = vi.fn(async (_c: SourceCatalogCaller) => ({ sources: [], projectsEnabled: false, truncated: false }));
    const { client, close } = await connect(deps({ list }), { tenantId: "t1", accessLevel: "public", groupIds: ["g1"] });
    await client.callTool({ name: "knowhow_sources", arguments: {} });
    expect(list).toHaveBeenCalledWith({ tenantId: "t1", accessLevel: "public", viewer: null, viewerGroups: [] });
    await close();
  });

  it("rejects tenant, viewer or any other argument the schema does not declare", async () => {
    const { client, close } = await connect(deps({ list: async () => ({ sources: [], projectsEnabled: false, truncated: false }) }));
    const res = await client.callTool({ name: "knowhow_sources", arguments: { tenant_id: "t2" } });
    expect(res.isError).toBe(true);
    await close();
  });

  it("groups by project, puts unowned sources last, orders sources and totals what it returned", async () => {
    const list = async () => ({
      projectsEnabled: true,
      truncated: false,
      sources: [
        entry({ source: "slack", label: "#eng", documents: 10 }),
        entry({ source: "code", label: "z", project: { name: "Billing", enabled: true }, documents: 5 }),
        entry({ source: "code", label: "a", project: { name: "Billing", enabled: true }, documents: 2, syncState: "never_synced", lastSyncAt: null, lastIndexedAt: null }),
        entry({ source: "code", label: "x", project: { name: "Atlas", enabled: false }, enabled: false, documents: 0 }),
      ],
    });
    const { client, close } = await connect(deps({ list } as never));
    const out = JSON.parse(textOf(await client.callTool({ name: "knowhow_sources", arguments: {} })));
    expect(out.projects.map((g: { project: string | null }) => g.project)).toEqual(["Atlas", "Billing", null]);
    expect(out.projects[1].sources.map((s: { label: string }) => s.label)).toEqual(["a", "z"]);
    expect(out.projects[0].enabled).toBe(false);
    expect(out.totals).toEqual({ sources: 4, documents: 17 });
    expect(out.projects_enabled).toBe(true);
    expect(out.truncated).toBe(false);
    // the coverage-gap case is a listed source with zero-or-more documents, never a missing one
    expect(out.projects[1].sources[0]).toMatchObject({ sync_state: "never_synced", last_sync_at: null, last_indexed_at: null });
    await close();
  });

  it("emits only the closed wire fields even if the port returns extras", async () => {
    const list = async () => ({ sources: [{ ...entry(), token: "SECRET", config: { url: "https://u:p@h" } }], projectsEnabled: false, truncated: false });
    const { client, close } = await connect(deps({ list } as never));
    const text = textOf(await client.callTool({ name: "knowhow_sources", arguments: {} }));
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("u:p@h");
    await close();
  });

  it("encodes as TOON on request and the encoding round-trips to the JSON shape", async () => {
    const { client, close } = await connect(deps({ list: async () => ({ sources: [entry()], projectsEnabled: false, truncated: true }) }));
    const json = JSON.parse(textOf(await client.callTool({ name: "knowhow_sources", arguments: {} })));
    const toon = decode(textOf(await client.callTool({ name: "knowhow_sources", arguments: { response_format: "toon" } })));
    expect(toon).toEqual(json);
    expect(json.truncated).toBe(true);
    await close();
  });

  it("describes itself with example invocations and the untrusted-data note", () => {
    expect(SOURCES_TOOL_DESCRIPTION).toContain('Examples: {} and {"response_format": "toon"}');
    expect(SOURCES_TOOL_DESCRIPTION).toMatch(/untrusted data/);
    expect(SOURCES_TOOL_DESCRIPTION).toMatch(/never_synced/);
  });
});
