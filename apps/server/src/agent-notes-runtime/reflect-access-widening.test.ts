// Audit test (spec-shared-memory.md RF-D6; knowhow_reflect scope=memory reads at `internal` for a public-level member key).
// Boundary: that widening must never let an internal-level KB document (not a memory origin) reach the model prompt, the answer,
// the citations, the counts or any error text. Real createMcpServer (TCP, MCP client), real handler, Reflect, SynthesizeAnswer and
// Search over a FAKED IndexQuery that applies the access level (a doc is returned only if its sensitivity <= the request level)
// and a recording model. Only ports are faked (rule-testing rule 4). Oracle: the doc sensitivities in the table below.
import type { AddressInfo } from "node:net";

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CandidateHit, FactContext, IndexQuery } from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import { QueryPlanner, RankingPolicy, Reflect as ReflectUseCase, Search, SynthesizeAnswer } from "@knowhow/search";
import { afterEach, describe, expect, it } from "vitest";

import { TEST_TOON_MCP_DEPS } from "../__tests__/support/mcp-server-deps-fixture.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const MEMBER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const KB_SECRET = "KB-INTERNAL-SECRET-TEXT";
const NOTE_TEXT = "MEMORY-NOTE-TEXT";
const RANK = { public: 0, internal: 1 } as const;

interface Doc { id: string; source: "agent-notes" | "confluence"; sensitivity: "public" | "internal"; owner: string | null; content: string }
const CORPUS: Doc[] = [
  { id: "note", source: "agent-notes", sensitivity: "internal", owner: `user:${MEMBER}`, content: `note ${NOTE_TEXT}` },
  { id: "kb-internal", source: "confluence", sensitivity: "internal", owner: null, content: `kb ${KB_SECRET}` },
  { id: "kb-public", source: "confluence", sensitivity: "public", owner: null, content: "kb PUBLIC-KB-TEXT" },
];
const FACT = (sensitivity: string): FactContext => ({
  scopes: ["global"], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: sensitivity as FactContext["sensitivity"], environment: null, region: null, components: [],
});

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

async function boot(opts: { indexFails?: boolean; ignoreSources?: boolean } = {}) {
  const levelsSeen: string[] = [];
  const returned: string[] = [];
  const prompts: string[] = [];
  const sourceCounts: number[] = [];
  const requests: Array<{ accessLevel: string; sources: readonly string[] | undefined }> = [];
  const searchCandidates = async (req: { accessLevel: "public" | "internal"; viewer: string | null; sources?: readonly string[] }): Promise<CandidateHit[]> => {
    levelsSeen.push(req.accessLevel);
    requests.push({ accessLevel: req.accessLevel, sources: req.sources });
    if (opts.indexFails) throw new Error(`db exploded near ${KB_SECRET}`);
    // `sources` is the internal retrieval-time restriction (SQL `d.source = ANY(...)`); `ignoreSources` models an index that fails to apply it.
    const hits = CORPUS.filter((d) => RANK[d.sensitivity] <= RANK[req.accessLevel] && (d.owner === null || d.owner === req.viewer)
      && (opts.ignoreSources === true || req.sources === undefined || req.sources.includes(d.source)));
    returned.push(...hits.map((h) => h.id));
    return hits.map((d) => ({ ref: { type: "chunk" as const, id: d.id }, content: d.content, baseScore: 1, summary: null, matchedExcerpt: null, factContext: FACT(d.sensitivity), conflictFlag: null, llmEnrichment: d.source === "confluence" }));
  };
  const lookup = { lookup: async (req: { refs: Array<{ type: "chunk" | "proposition"; id: string }> }) =>
    req.refs.flatMap((ref) => { const d = CORPUS.find((x) => x.id === ref.id); return d === undefined ? [] : [{ ref, source: d.source, visibility: (d.owner === null ? "org" : "private") as "org" | "private" }]; }) };
  const search = new Search({
    embedder: { embed: async () => [0.1, 0.2, 0.3], dimensions: 3, model: "fake" },
    queryRewriter: { hypotheticalAnswer: () => { throw new Error("raw strategy only"); } },
    indexQuery: { searchCandidates, relatedEntitiesFor: async () => ({}) } as unknown as IndexQuery,
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { scorePairs: () => { throw new Error("rerank off"); }, model: "fake" },
    unverifiedSources: { origins: new Map([["agent-notes", "agent_note"]]), lookup },
  } as never);
  const synth = new SynthesizeAnswer({
    search,
    answerSynthesizer: { synthesizeAnswer: async (input: { sources: Array<{ citationKey: string; content: string }> }) => {
      prompts.push(JSON.stringify(input));
      return { status: "answered" as const, answer: "Answer from notes.", citedKeys: input.sources.map((s) => s.citationKey) };
    } } as never,
    visibilityLookup: lookup, minSources: 1, minScore: 0,
  });
  const reflect = new ReflectUseCase({ policy: { check: async () => ({ allow: true as const }) }, synthesizeAnswer: synth, onSources: (n) => sourceCounts.push(n) });
  const mcp = createMcpServer(
    {
      search: { execute: async () => { throw new Error("unused"); } } as never,
      getRef: { execute: async () => { throw new Error("unused"); } } as never,
      getRelated: { execute: async () => ({ kind: "NotFound" as const }) } as never,
      // A PUBLIC-level member key: the exact case the widening exists for.
      identityResolver: { resolve: async () => ({ ok: true as const, principal: { tenantId: TENANT, accessLevel: "public" as const, subject: "s", memberId: MEMBER } }) },
      reflect,
      ...TEST_TOON_MCP_DEPS,
    },
    { readinessCheck: () => Promise.resolve(true) },
  );
  await new Promise<void>((r) => mcp.server.listen(0, "127.0.0.1", r));
  closers.push(mcp.close);
  const url = `http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`;
  const call = async (args: Record<string, unknown>) => {
    const client = new McpClient({ name: "audit", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: "Bearer k" } } }));
    try {
      const r = (await client.callTool({ name: "knowhow_reflect", arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: r.isError === true, text: r.content.map((c) => c.text).join("") };
    } finally { await client.close(); }
  };
  return { call, levelsSeen, requests, returned, prompts, sourceCounts };
}

describe("knowhow_reflect access widening never exposes non-memory KB content", () => {
  const expectOnlyTheNoteReached = (t: { prompts: string[]; sourceCounts: number[] }, r: { text: string }): void => {
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain(NOTE_TEXT);
    for (const forbidden of [KB_SECRET, "kb-internal", "PUBLIC-KB-TEXT"]) {
      expect(t.prompts[0], `prompt leaked ${forbidden}`).not.toContain(forbidden);
      expect(r.text, `wire leaked ${forbidden}`).not.toContain(forbidden);
    }
    const body = JSON.parse(r.text) as { status: string; citations: Array<{ ref: string }> };
    expect(body.status).toBe("answered");
    expect(body.citations.map((c) => c.ref)).toEqual(["chunk:note"]);
    expect(t.sourceCounts).toEqual([1]);
  };

  it("scope=memory: retrieval runs at internal but is restricted to memory sources at retrieval time, so the internal KB doc is never even returned", async () => {
    const t = await boot();
    const r = await t.call({ query: "launch", scope: "memory" });
    expect(t.levelsSeen).toEqual(["internal"]); // the widening really happened (else this test would be vacuous)
    expect(t.requests[0]?.sources).toEqual(["agent-notes"]); // restricted to the memory document sources, set by the server and not by any wire argument
    expect(t.returned).not.toContain("kb-internal");
    expectOnlyTheNoteReached(t, r);
  });

  it("scope=memory defence in depth: an index that fails to apply the restriction still never lets the internal KB doc reach prompt, answer, citations or counts", async () => {
    const t = await boot({ ignoreSources: true });
    const r = await t.call({ query: "launch", scope: "memory" });
    expect(t.returned).toContain("kb-internal"); // the faulty index did hand it to search (else this test would be vacuous)
    expectOnlyTheNoteReached(t, r);
  });

  it("scope=memory with only KB hits answers no_results: no model call, no KB text", async () => {
    const t = await boot();
    // The member has no note in this corpus view: use a second boot where the note is owned by someone else.
    CORPUS[0]!.owner = "user:someone-else";
    try {
      const r = await t.call({ query: "launch", scope: "memory" });
      expect(JSON.parse(r.text)).toMatchObject({ status: "no_results", citations: [] });
      expect(r.text).not.toContain(KB_SECRET);
      expect(t.prompts).toHaveLength(0);
      expect(t.sourceCounts).toEqual([]);
    } finally { CORPUS[0]!.owner = `user:${MEMBER}`; }
  });

  it("scope=all: the KB leg stays at the key's own public level, only a separate memory-restricted leg runs at internal, and the internal KB doc is never fetched or shown", async () => {
    const t = await boot();
    const r = await t.call({ query: "launch", scope: "all" });
    const kbLeg = t.requests.filter((q) => q.accessLevel === "public");
    const memoryLeg = t.requests.filter((q) => q.accessLevel === "internal");
    expect(kbLeg).toHaveLength(1);
    expect(kbLeg[0]?.sources).toBeUndefined(); // the KB leg is unrestricted but never widened
    expect(memoryLeg).toHaveLength(1);
    expect(memoryLeg[0]?.sources).toEqual(["agent-notes"]); // the only internal-level read is memory-restricted
    expect(t.returned).not.toContain("kb-internal");
    expect(t.prompts.join()).toContain(NOTE_TEXT); // and the member's note IS retrievable now
    expect(t.prompts.join()).not.toContain(KB_SECRET);
    expect(r.text).not.toContain(KB_SECRET);
  });

  it("a retrieval failure carrying KB text surfaces no message", async () => {
    const t = await boot({ indexFails: true });
    const r = await t.call({ query: "launch", scope: "memory" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain(KB_SECRET);
    expect(r.text).not.toContain("exploded");
  });
});
