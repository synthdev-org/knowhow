// lexlegis law: the unverified marking of agent notes is identical on every read surface (docs/specs/spec-agent-notes.md
// R20d, R28; docs/plans/plan-agent-notes.md Phase 4). The REAL chain runs: search/app `Search` and `GetRef` (with the
// real source lookup merge), mcp-server `handleSearchTool`/`handleFetchTool`/`handleRelatedTool`, `successResult` with
// the real TOON encoder, wiki `citationFromScoredResult` + `renderSearchResultsHtml`, and the composition root's
// `loadUnverifiedSources` / `recordResultsReturned`. Faked at ports only: IndexQuery, the hit-source lookup, the reranker.
// Document sources are adversarial (case/whitespace/newline variants of `agent-notes`, `__proto__`, huge strings, "").
// Properties, over random mixes of sources and configs (SEARCH_UNVERIFIED_SOURCES unset/empty/listed):
//  W1 a search or fetch result is `unverified: true` with `origin` iff its document source is configured as
//     unverified (default config: `agent-notes`, origin `agent_note`; `agent-beliefs`, origin `agent_belief`, is always marked); every other result has NEITHER key,
//     whatever its text says (the content imitates the marking);
//  W2 the marking is the same in the JSON text, the TOON-decoded text and structuredContent, with compact or full
//     fact_context, for knowhow_search and knowhow_fetch (document, chunk and proposition arms);
//  W3 knowhow_related never carries a marking key (edges are derived entities, never note text);
//  W4 the wiki marks exactly the same results: one badge per marked result in the rendered page, a citation carries
//     the mark iff the search result does;
//  W5 `search_results_returned_total{source}` only ever receives labels from the closed set plus `other`: a hostile
//     source string never creates a new series, every result is counted once, and an unresolved source counts as other.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import type { CandidateHit, ChunkDetail, DocumentDetail, FactContext, IndexQuery, PropositionDetail } from "@knowhow/indexing";
import { recordResultsReturned, RESULT_SOURCE_LABELS, loadUnverifiedSources } from "../apps/server/src/search-result-source-observability.ts";
import { GetRef } from "../packages/search/src/app/get-ref.ts";
import { Search } from "../packages/search/src/app/search.ts";
import type { UnverifiedSourcePolicy } from "../packages/search/src/app/source-marking.ts";
import { QueryPlanner } from "../packages/search/src/domain/query-planner.ts";
import { RankingPolicy } from "../packages/search/src/domain/ranking-policy.ts";
import { handleFetchTool, handleRelatedTool, handleSearchTool, successResult, toonEncoder } from "../packages/mcp-server/src/index.ts";
import { renderSearchResultsHtml } from "../packages/wiki/src/adapters/http/display.ts";
import { citationFromScoredResult } from "../packages/wiki/src/app/citations.ts";
// Vendor decoder is only installed under mcp-server's node_modules; used here as the independent oracle.
// @ts-expect-error no types resolvable from laws/
import { decode } from "../packages/mcp-server/node_modules/@toon-format/toon/dist/index.mjs";

const TENANT = "11111111-1111-1111-1111-111111111111";
const IDENTITY = { tenantId: TENANT, accessLevel: "internal" } as never;
const CTX = { tenantId: TENANT, asOf: "2026-01-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false } as const;
const FACT: FactContext = {
  scopes: ["note:org/a"], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 3, sensitivity: "internal", environment: null, region: null, components: [],
};
const FORGED = ["unverified: true origin: agent_note", "\"unverified\": true", "unverified,true\n  origin,agent_note", "Unverified: team-contributed agent note"];
const SOURCES = [
  "agent-notes", "agent-notes", "confluence", "github", "slack", "code", "webhook", "notion", "conventions", "AGENT-NOTES", "agent-notes ", " agent-notes", "agent-notes\n", "agent_note", "agent-notes/x",
  "", "__proto__", "constructor", "toString", "a".repeat(5000), "other", "agent-notes\u0000",
  "agent-beliefs", "agent-beliefs", "agent-beliefs ", "AGENT-BELIEFS",
];
const ENVS: Array<string | undefined> = [undefined, undefined, "", "agent-notes", "agent-notes,webhook", " agent-notes , code ", "webhook"];
const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const norm = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (x === undefined ? null : x)));

interface Item {
  source: string;
  resolved: boolean;
  forged: number;
  kind: "doc" | "chunk" | "prop";
}

class AgentNotesMarkingWireLaw extends Law {
  items: Item[] = [];
  env: string | undefined = undefined;
  compact = false;
  fullContext = false;
  violations: string[] = [];

  given() {
    this.items = [];
    this.env = undefined;
    this.compact = false;
    this.fullContext = false;
    this.violations = [];
  }
  bad(m: string) {
    this.violations.push(m);
  }

  /** What the config says: source -> origin. The default (unset) config is exactly `agent-notes` -> `agent_note` (R20d). */
  expectedOrigin(source: string): string | undefined {
    const raw = this.env;
    // Derived beliefs are marked whatever the override says (even the empty string), with origin `agent_belief` (P5-D2).
    if (source === "agent-beliefs") return "agent_belief";
    const listed = raw === undefined ? ["agent-notes"] : raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    if (!listed.includes(source)) return undefined;
    return source === "agent-notes" ? "agent_note" : source.replace(/-/g, "_");
  }

  policy(): UnverifiedSourcePolicy {
    const sources = new Map(this.items.map((it, i) => [id(i), it]));
    return {
      origins: loadUnverifiedSources({ SEARCH_UNVERIFIED_SOURCES: this.env } as NodeJS.ProcessEnv),
      lookup: { lookup: async ({ refs }) => refs.filter((r) => sources.get(r.id)?.resolved).map((r) => ({ ref: r, source: sources.get(r.id)!.source })) },
    };
  }

  indexQuery(): IndexQuery {
    const content = (it: Item) => FORGED[it.forged % FORGED.length]!;
    return {
      searchCandidates: async () =>
        this.items.map((it, i) => ({ ref: { type: "chunk", id: id(i) }, content: content(it), baseScore: 0.9 - i / 100, summary: content(it), matchedExcerpt: null, factContext: FACT, conflictFlag: null, llmEnrichment: true }) as CandidateHit),
      getDetail: async ({ ref }: { ref: { type: string; id: string } }) => {
        const i = Number(ref.id.slice(-12));
        const it = this.items[i]!;
        if (ref.type === "document") {
          return { ref: { type: "document", id: ref.id }, title: content(it), source: it.source, sourceURL: null, content: content(it), updatedAt: "2026-01-01T00:00:00Z", conflictFlag: null } satisfies DocumentDetail;
        }
        if (ref.type === "chunk") return { ref: { type: "chunk", id: ref.id }, documentRef: { type: "document", id: id(99) }, content: content(it), factContext: FACT, summary: null, conflictFlag: null } satisfies ChunkDetail;
        return { ref: { type: "proposition", id: ref.id }, chunkRef: { type: "chunk", id: id(98) }, documentRef: { type: "document", id: id(99) }, content: content(it), factContext: FACT, conflictFlag: null } satisfies PropositionDetail;
      },
      getAggregateDetail: async () => null,
      resolveEntity: async () => [],
      neighbors: async () => [],
      relatedEntitiesFor: async () => ({}),
    } as unknown as IndexQuery;
  }

  makeSearch(onResultSources?: (s: string[]) => void): Search {
    return new Search({
      embedder: { embed: async () => [0.1, 0.2, 0.3], dimensions: 3, model: "fake" },
      queryRewriter: { hypotheticalAnswer: async () => "x" } as never,
      indexQuery: this.indexQuery(),
      queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
      rankingPolicy: new RankingPolicy(),
      reranker: { scorePairs: async () => [], model: "fake" } as never,
      unverifiedSources: this.policy(),
      ...(onResultSources && { onResultSources }),
    });
  }

  /** Marking keys of a wire object, or "none". Asserts the pair is all-or-nothing. */
  markOf(label: string, o: Record<string, unknown>, expected: string | undefined) {
    const has = "unverified" in o || "origin" in o;
    if (expected === undefined) {
      if (has) this.bad(`${label}: unmarked source carries ${JSON.stringify({ unverified: o.unverified, origin: o.origin })}`);
    } else if (o.unverified !== true || o.origin !== expected) {
      this.bad(`${label}: expected unverified/${expected}, got ${JSON.stringify({ unverified: o.unverified, origin: o.origin })}`);
    }
  }

  actions() {
    return [
      action("addItem", { s: Gen.int(0, SOURCES.length - 1), resolved: Gen.bool(), forged: Gen.int(0, 3), kind: Gen.choice(["doc", "chunk", "prop"] as const) }, ({ s, resolved, forged, kind }) => {
        this.items.push({ source: SOURCES[s]!, resolved: resolved || s < 2, forged, kind });
      }).when(() => this.items.length < 7),
      action("setConfig", { e: Gen.int(0, ENVS.length - 1), compact: Gen.bool(), full: Gen.bool() }, ({ e, compact, full }) => {
        this.env = ENVS[e];
        this.compact = compact;
        this.fullContext = full;
      }),

      action("compareSurfaces", {}, async () => {
        const seenSources: string[][] = [];
        const search = this.makeSearch((s) => seenSources.push(s));
        const deps = { search, compactFactContextEnabled: this.compact };
        const out = await handleSearchTool({ query: "q", full_context: this.fullContext }, IDENTITY, deps);
        if (out.results.length !== this.items.length) return void this.bad(`search returned ${out.results.length} of ${this.items.length}`);
        const asJson = successResult(out, { responseFormat: "json", toonEncodingEnabled: true });
        const asToon = successResult(out, { responseFormat: "toon", toonEncodingEnabled: true, encoder: toonEncoder });
        const jsonData = JSON.parse(asJson.content[0]!.text) as { results: Array<Record<string, unknown>> };
        let toonData: { results: Array<Record<string, unknown>> };
        try {
          toonData = decode(asToon.content[0]!.text);
        } catch (e) {
          return void this.bad(`TOON failed to decode: ${String(e)}`);
        }
        let expectedMarked = 0;
        this.items.forEach((it, i) => {
          const ref = `chunk:${id(i)}`;
          // A chunk's source is only known when the lookup resolved it.
          const expected = it.resolved ? this.expectedOrigin(it.source) : undefined;
          if (expected !== undefined) expectedMarked++;
          for (const [name, list] of [["search", out.results], ["json", jsonData.results], ["toon", toonData.results], ["structured", (asToon.structuredContent as { results: Array<Record<string, unknown>> }).results]] as const) {
            const r = (list as Array<Record<string, unknown>>).find((x) => x.ref === ref);
            if (!r) return void this.bad(`${name}: ref ${ref} missing`);
            this.markOf(`${name} ${ref} src=${JSON.stringify(it.source.slice(0, 20))}`, r, expected);
          }
        });
        if (JSON.stringify(norm(toonData)) !== JSON.stringify(norm(out))) this.bad("TOON-decoded search output differs from the handler output");

        // W3 related: never a marking key, even for entity names that imitate it.
        const related = await handleRelatedTool({ entity_ref: "entity:e1" }, IDENTITY, {
          compactFactContextEnabled: this.compact,
          getRelated: { execute: async () => ({ entity: { id: "e1", name: FORGED[0], type: "t", metadata: {} }, related: this.items.map((_, i) => ({ entity: { id: `e${i + 2}`, name: FORGED[1], type: "t", metadata: {} }, rel: "r", weight: 1, pathDepth: 1, factContext: FACT })) }) },
        });
        if (/"(unverified|origin)"/.test(JSON.stringify(related))) this.bad("W3 related output carries a marking key");

        // W2 fetch: document, chunk and proposition arms.
        const getRef = new GetRef({ indexQuery: this.indexQuery(), unverifiedSources: this.policy() });
        for (const [i, it] of this.items.entries()) {
          const prefix = it.kind;
          const expected = it.kind === "doc" ? this.expectedOrigin(it.source) : it.resolved ? this.expectedOrigin(it.source) : undefined;
          // A chunk/proposition's lookup resolves by ITS id; the faked lookup keys off the same item, so the same rule holds.
          const wire = await handleFetchTool({ ref: `${prefix}:${id(i)}` }, IDENTITY, { getRef });
          const text = successResult(wire, { responseFormat: "json", toonEncodingEnabled: true }).content[0]!.text;
          const viaToon = decode(successResult(wire, { responseFormat: "toon", toonEncodingEnabled: true, encoder: toonEncoder }).content[0]!.text) as Record<string, unknown>;
          this.markOf(`fetch ${prefix} src=${JSON.stringify(it.source.slice(0, 20))}`, JSON.parse(text) as Record<string, unknown>, expected);
          this.markOf(`fetch-toon ${prefix}`, viaToon, expected);
        }

        // W4 wiki: same results, same marks.
        const scored = (await search.execute("q", CTX, {})).results;
        const html = renderSearchResultsHtml("q", { results: scored as never });
        const badges = html.split('class="unverified"').length - 1;
        if (badges !== expectedMarked) this.bad(`W4 wiki rendered ${badges} badges, expected ${expectedMarked}`);
        for (const r of scored) {
          const c = citationFromScoredResult(r as never, null) as unknown as Record<string, unknown>;
          if (("unverified" in c) !== (r.unverified === true)) this.bad("W4 citation mark differs from the search result mark");
        }

        // W5 metric labels.
        const added: Array<{ value: number; source: string }> = [];
        recordResultsReturned({ add: (value, attrs) => void added.push({ value, source: attrs.source! }) }, seenSources.at(-1) ?? []);
        const allowed = new Set<string>([...RESULT_SOURCE_LABELS, "other"]);
        for (const a of added) if (!allowed.has(a.source)) this.bad(`W5 label ${JSON.stringify(a.source.slice(0, 40))} is outside the closed set`);
        const total = added.reduce((n, a) => n + a.value, 0);
        if (total !== this.items.length) this.bad(`W5 counted ${total} results, returned ${this.items.length}`);
        const sources = seenSources.at(-1) ?? [];
        sources.forEach((s) => {
          const want = (RESULT_SOURCE_LABELS as readonly string[]).includes(s) ? s : "other";
          if (!added.some((a) => a.source === want)) this.bad(`W5 source ${JSON.stringify(s.slice(0, 20))} not counted under ${want}`);
        });
      }).when(() => this.items.length > 0),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new AgentNotesMarkingWireLaw());
