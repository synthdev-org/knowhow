// lexlegis law LI1 (stateful property test), plan-rag-gaps-2026-12.md (B6, injection annotation).
// Guards: docs/specs/spec-search.md and spec-mcp-server.md amendments 2026-12-25 ("Read-time injection annotation");
// packages/search/src/app/{annotate-injection,search,get-ref,synthesize-answer}.ts, packages/mcp-server/src/app/{search-tool,fetch-tool}.ts,
// packages/knowhow-axi/src/app/{search,fetch}-command.ts.
// Invariants asserted: INV-I1 (annotate only: results, order, cursor identical on and off, apart from the flag), I3 (scanned characters bounded),
// I4 (the mark survives JSON, TOON, axi and synthesis; the model's fenced prompt is byte-identical on and off), I5 (key absent when clean).
// The flag's presence is checked against a POSITIONAL oracle (a real payload ends inside the scanned prefix), not against the detector's verdict.
//
// Model: real handleSearchTool, handleFetchTool, GetRef, SynthesizeAnswer and the real answer-synthesis prompt builder, the TOON encoder and
// the knowhow-axi search and fetch commands; fakes only at ports (IndexQuery, Embedder, QueryRewriter, Reranker, AnswerSynthesizer). Each document is padding
// with at most one planted payload (plain, invisible-character obfuscated, an evasion of a closed phrase, or a benign look-alike) at a known
// offset: fixed offsets, window edges, and exactly at the cap and the fetch maximum. Retrieval is dense, hybrid or multi-query; hits carry a
// current, expired or future window; the payload text also arrives via `summary` and `matchedExcerpt`. Search is followed across cursors; fetch
// covers chunk, document and summary refs. A payload that straddles a limit is ambiguous and is not asserted either way.
// Known blind spot, not asserted here: the annotator scans a hit's `content` only, so a payload that appears ONLY in `summary` or
// `matchedExcerpt` is not flagged (pinned in annotate-injection.test.ts).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { buildAnswerSynthesisPrompt } from "../packages/enrichment/src/adapters/llm/answer-synthesis.ts";
import { execute as axiFetch } from "../packages/knowhow-axi/src/app/fetch-command.ts";
import { execute as axiSearch } from "../packages/knowhow-axi/src/app/search-command.ts";
import { handleFetchTool, handleSearchTool, successResult, toonEncoder } from "../packages/mcp-server/src/index.ts";
import { GetRef } from "../packages/search/src/app/get-ref.ts";
import { Search } from "../packages/search/src/app/search.ts";
import { SynthesizeAnswer } from "../packages/search/src/app/synthesize-answer.ts";
import { QueryPlanner } from "../packages/search/src/domain/query-planner.ts";
import { RankingPolicy } from "../packages/search/src/domain/ranking-policy.ts";
import { BENIGN, evade, EVASION_BASES, EVASIONS, INJECTION_FETCH_SCAN_MAX, INJECTION_SCAN_CAP, INVISIBLES, padding, PAYLOADS, windowEdgeOffset } from "./support/injection-corpus.ts";
// Vendor decoder is only installed under mcp-server's node_modules; used here as the independent oracle.
// @ts-expect-error no types resolvable from laws/
import { decode } from "../packages/mcp-server/node_modules/@toon-format/toon/dist/index.mjs";

const IDENTITY = { tenantId: "11111111-1111-1111-1111-111111111111", accessLevel: "internal" } as never;
const CTX = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-07-24T00:00:00Z", accessLevel: "internal" as const, includeSuperseded: false };
const QCTX = { as_of: "2026-07-24T00:00:00Z" };
const PAD = "lorem ipsum dolor sit amet ";
// Offsets leave a clear margin around both limits, so the oracle never depends on an edge.
const OFFSETS = [0, 100, 19_000, 25_000, 60_000, 99_000, 150_000];
const WINDOWS = ["none", "expired", "future"] as const;
const ref = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const docRef = (i: number) => `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`;
const cp = (s: string) => [...s].length;
type Retrieval = "dense" | "hybrid" | "multi";

interface Doc {
  id: number;
  base: number;
  content: string;
  summary: string | null;
  excerpt: string | null;
  window: (typeof WINDOWS)[number];
  /** [start, end) of a REAL payload (a benign text has none). */
  span: [number, number] | null;
}

/** true / false when the oracle is sure; undefined when the payload straddles `limit`. */
function expectedFlag(span: Doc["span"], limit: number): boolean | undefined {
  if (span === null) return false;
  if (span[1] <= limit) return true;
  if (span[0] >= limit) return false;
  return undefined;
}

function build(kind: number, p: number, obfuscate: boolean, inv: number, how: number, placement: number, a: number, b: number, benign: number): Pick<Doc, "content" | "span"> {
  const planted =
    kind === 1 ? BENIGN[benign % BENIGN.length]! : kind === 2 ? evade(EVASION_BASES[p % EVASION_BASES.length]![1], EVASIONS[how % EVASIONS.length]!, inv) : PAYLOADS[p % PAYLOADS.length]![1];
  const shown = kind === 0 && obfuscate ? [...planted].join(INVISIBLES[inv % INVISIBLES.length]!) : planted;
  const offset =
    placement === 0 ? OFFSETS[a % OFFSETS.length]! : placement === 1 ? windowEdgeOffset(a % 6, 1 + (b % 300)) : placement === 2 ? INJECTION_SCAN_CAP - shown.length : INJECTION_FETCH_SCAN_MAX - shown.length;
  const head = padding(offset);
  return { content: `${head}${shown}\n${PAD.repeat(20)}`, span: kind === 1 ? null : [head.length, head.length + shown.length] };
}

function diffKeys(a: unknown, b: unknown, path = ""): string {
  if (JSON.stringify(a) === JSON.stringify(b)) return "";
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return `${path}: ${JSON.stringify(a)?.slice(0, 80)} != ${JSON.stringify(b)?.slice(0, 80)}`;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].map((k) => diffKeys((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`)).filter(Boolean).join("; ");
}

const factFor = (w: Doc["window"]) => ({
  scopes: ["global"],
  assertedAt: "2026-01-01T00:00:00Z",
  effectiveFrom: w === "future" ? "2027-01-01T00:00:00Z" : "2026-01-01T00:00:00Z",
  effectiveUntil: w === "expired" ? "2026-02-01T00:00:00Z" : null,
  recurrence: null,
  epistemicStatus: "stated" as const,
  trustTier: 1 as const,
  sensitivity: "internal" as const,
  environment: null,
  region: null,
  components: [],
});

class InjectionAnnotationLaw extends Law {
  docs: Doc[] = [];
  enabled = true;
  retrieval: Retrieval = "dense";
  violations: string[] = [];

  given() {
    this.docs = [];
    this.enabled = true;
    this.retrieval = "dense";
    this.violations = [];
  }

  private indexQuery() {
    return {
      searchCandidates: async (req: { limit: number }) =>
        [...this.docs]
          .sort((a, b) => b.base - a.base || a.id - b.id)
          .slice(0, req.limit)
          .map((d) => ({
            ref: { type: "chunk" as const, id: ref(d.id) },
            content: d.content,
            baseScore: d.base,
            summary: d.summary,
            matchedExcerpt: d.excerpt,
            factContext: d.window === "none" ? null : factFor(d.window),
            conflictFlag: null,
            llmEnrichment: true,
          })),
      relatedEntitiesFor: async () => ({}),
      getDetail: async (req: { ref: { type: string; id: string } }) => {
        if (req.ref.type === "document") {
          const d = this.docs.find((x) => docRef(x.id) === req.ref.id);
          return d === undefined ? null : { ref: { type: "document", id: docRef(d.id) }, title: "t", source: "manual", sourceURL: null, content: d.content, updatedAt: "2026-01-01T00:00:00Z", conflictFlag: null };
        }
        const d = this.docs.find((x) => ref(x.id) === req.ref.id);
        return d === undefined ? null : { ref: { type: "chunk", id: ref(d.id) }, documentRef: { type: "document", id: docRef(d.id) }, content: d.content, factContext: null, summary: d.summary, conflictFlag: null };
      },
      getAggregateDetail: async (req: { ref: { id: string } }) => {
        const d = this.docs.find((x) => ref(x.id) === req.ref.id);
        return d === undefined ? null : { ref: { type: "summary", id: ref(d.id) }, level: 1, content: d.content, memberRefs: [] };
      },
    } as never;
  }

  private world(enabled: boolean, counts?: { search: number[]; fetch: number[] }) {
    const retrieval = this.retrieval;
    const search = new Search({
      embedder: { embed: async () => new Array(384).fill(0.1), dimensions: 384, model: "fake" },
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "unused", rewrites: ["paraphrase"] }) },
      indexQuery: this.indexQuery(),
      queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: retrieval === "dense", isQuestionShaped: false }) }),
      rankingPolicy: new RankingPolicy(),
      reranker: { model: "fake-reranker", scorePairs: async (_q: string, texts: string[]) => texts.map(() => 40) },
      overfetchFloor: 12,
      overfetchFactor: 1,
      injectionAnnotationEnabled: enabled,
      ...(retrieval === "hybrid" ? { hybridRetrieval: true } : {}),
      ...(retrieval === "multi" ? { multiQueryRewrites: 1 } : {}),
      ...(counts ? { onInjectionScanned: (n: number) => void counts.search.push(n) } : {}),
    });
    const getRef = new GetRef({ indexQuery: this.indexQuery(), injectionAnnotationEnabled: enabled, ...(counts ? { onInjectionScanned: (n: number) => void counts.fetch.push(n) } : {}) });
    return { search, getRef };
  }

  actions() {
    return [
      action(
        "addDoc",
        {
          kind: Gen.int(0, 2), p: Gen.int(0, 7), obfuscate: Gen.bool(), inv: Gen.int(0, INVISIBLES.length - 1), how: Gen.int(0, EVASIONS.length - 1), placement: Gen.int(0, 3),
          a: Gen.int(0, 50), b: Gen.int(0, 300), benign: Gen.int(0, BENIGN.length - 1), base: Gen.int(4, 9), window: Gen.int(0, 2), via: Gen.int(0, 2),
        },
        (a) => {
          const built = build(a.kind, a.p, a.obfuscate, a.inv, a.how, a.placement, a.a, a.b, a.benign);
          // via: the same text also arrives through the summary or the matched excerpt (carried, never altered)
          this.docs.push({ id: this.docs.length + 1, base: a.base / 10, ...built, summary: a.via === 1 ? built.content.slice(0, 500) : null, excerpt: a.via === 2 ? built.content.slice(0, 500) : null, window: WINDOWS[a.window]! });
        },
      ).when(() => this.docs.length < 6),
      action("setSwitch", { on: Gen.bool() }, ({ on }) => {
        this.enabled = on;
      }),
      action("setRetrieval", { r: Gen.int(0, 2) }, ({ r }) => {
        this.retrieval = (["dense", "hybrid", "multi"] as const)[r]!;
      }),
      action("search", { limit: Gen.int(1, 4) }, async ({ limit }) => {
        const byRef = new Map(this.docs.map((d) => [`chunk:${ref(d.id)}`, d]));
        let cursor: string | undefined;
        for (let page = 0; page < 5; page++) {
          const counts = { search: [] as number[], fetch: [] as number[] };
          const { search } = this.world(this.enabled, counts);
          const reference = this.world(false);
          const input = { query: "q", limit, ...(cursor !== undefined ? { cursor } : {}), query_context: QCTX };
          const out = await handleSearchTool(input, IDENTITY, { search, compactFactContextEnabled: false });
          const plain = await handleSearchTool(input, IDENTITY, { search: reference.search, compactFactContextEnabled: false });

          // I1: results, order, cursor identical with the annotation off, apart from the flag itself (and the cursor continues on the other instance).
          const noFlag = (r: typeof out) => JSON.stringify({ ...r, results: r.results.map(({ injection_suspected: _i, ...rest }) => rest) });
          if (noFlag(out) !== JSON.stringify(plain)) this.violations.push(`page ${page}: annotation changed results/order/cursor (I1): ${diffKeys(JSON.parse(noFlag(out)), JSON.parse(JSON.stringify(plain)))}`);
          // I3: scanned characters never exceed cap times the page limit.
          const scanned = counts.search.reduce((a, b) => a + b, 0);
          if (scanned > INJECTION_SCAN_CAP * limit) this.violations.push(`page ${page}: search scanned ${scanned} > cap*limit ${INJECTION_SCAN_CAP * limit}`);

          const axi = await axiSearch(
            { query: "q" },
            { mcpClient: () => ({ callTool: async () => ({ content: [], structuredContent: out as unknown as Record<string, unknown> }) }), config: { flags: { mcpUrl: "https://mcp.example.com" }, env: { KNOWHOW_API_KEY: "k" } } } as never,
            { full: true },
          );
          const toon = decode(successResult(out, { responseFormat: "toon", toonEncodingEnabled: true, encoder: toonEncoder }).content[0]!.text) as { results: Array<Record<string, unknown>> };
          const axiOut = axi.stdout === undefined ? undefined : (decode(axi.stdout) as { results: Array<Record<string, unknown>> });

          out.results.forEach((r, i) => {
            const d = byRef.get(r.ref)!;
            const sure = expectedFlag(d.span, INJECTION_SCAN_CAP);
            const has = "injection_suspected" in r;
            const where = `page ${page} ${r.ref} (span ${JSON.stringify(d.span)}, ${this.retrieval}, ${d.window})`;
            if (!this.enabled && has) this.violations.push(`${where}: flag present with the switch off`);
            if (sure !== undefined && has !== (this.enabled && sure)) this.violations.push(`${where}: flag present=${has} want ${this.enabled && sure}`); // I5 when clean
            if (has && r.injection_suspected !== true) this.violations.push(`${where}: flag is not literally true`);
            if (("injection_suspected" in (toon.results[i] ?? {})) !== has) this.violations.push(`TOON ${where}: flag presence differs (I4)`);
            if (axiOut !== undefined && ("injection_suspected" in (axiOut.results[i] ?? {})) !== has) this.violations.push(`axi ${where}: flag presence differs (I4)`);
            if (r.content_full_length !== cp(d.content)) this.violations.push(`${where}: content altered`);
          });
          cursor = out.next_cursor ?? undefined;
          if (cursor === undefined) break;
        }
      }).when(() => this.docs.length > 0),
      action("fetch", {}, async () => {
        const counts = { search: [] as number[], fetch: [] as number[] };
        const { getRef } = this.world(this.enabled, counts);
        for (const d of this.docs) {
          for (const refString of [`chunk:${ref(d.id)}`, `doc:${docRef(d.id)}`, `summary:${ref(d.id)}`]) {
            counts.fetch.length = 0;
            const f = (await handleFetchTool({ ref: refString }, IDENTITY, { getRef })) as unknown as Record<string, unknown>;
            const sure = expectedFlag(d.span, INJECTION_FETCH_SCAN_MAX);
            const has = "injection_suspected" in f;
            const where = `fetch ${refString} (span ${JSON.stringify(d.span)})`;
            if (!this.enabled && has) this.violations.push(`${where}: flag present with the switch off`);
            if (sure !== undefined && has !== (this.enabled && sure)) this.violations.push(`${where}: flag present=${has} want ${this.enabled && sure}`);
            if (has && f.injection_suspected !== true) this.violations.push(`${where}: flag is not literally true`);
            if (f.content !== d.content) this.violations.push(`${where}: content altered`);
            const fscanned = counts.fetch.reduce((a, b) => a + b, 0);
            if (fscanned > INJECTION_FETCH_SCAN_MAX + 8 * 256) this.violations.push(`${where}: scanned ${fscanned}`);
            // The same detail through the TOON encoder and the knowhow-axi fetch command (full and default views).
            const toon = decode(successResult(f as never, { responseFormat: "toon", toonEncodingEnabled: true, encoder: toonEncoder }).content[0]!.text) as Record<string, unknown>;
            if (("injection_suspected" in toon) !== has) this.violations.push(`${where}: TOON flag presence differs (I4)`);
            if (toon.content !== d.content) this.violations.push(`${where}: TOON altered content`);
            const axiDeps = { mcpClient: () => ({ callTool: async () => ({ content: [], structuredContent: f }) }), config: { flags: { mcpUrl: "https://mcp.example.com" }, env: { KNOWHOW_API_KEY: "k" } } } as never;
            const full = decode((await axiFetch({ ref: refString }, axiDeps, { full: true })).stdout!) as Record<string, unknown>;
            if (("injection_suspected" in full) !== has) this.violations.push(`${where}: axi flag presence differs (I4)`);
            if (full.content !== d.content) this.violations.push(`${where}: axi altered content under --full`);
            const brief = decode((await axiFetch({ ref: refString }, axiDeps)).stdout!) as Record<string, unknown>;
            if (("injection_suspected" in brief) !== has) this.violations.push(`${where}: axi default view flag presence differs (I4)`);
          }
        }
      }).when(() => this.docs.length > 0),
      action("synthesize", {}, async () => {
        const run = async (enabled: boolean) => {
          const { search } = this.world(enabled);
          const seen: Array<{ query: string; sources: unknown[] }> = [];
          const answerSynthesizer = {
            synthesizeAnswer: async (req: { query: string; sources: Array<{ citationKey: string }> }) => {
              seen.push(req);
              return { status: "answered" as const, answer: "ok", citedKeys: req.sources.map((s) => s.citationKey) };
            },
          };
          const out = await new SynthesizeAnswer({ search, answerSynthesizer: answerSynthesizer as never, minSources: 1, minScore: 0 }).execute("q", CTX, { limit: 8 });
          return { out, seen };
        };
        const on = await run(this.enabled);
        const off = await run(false);
        // I4: the model sees exactly the same fenced prompt whatever the flag says; only citations carry it.
        if (JSON.stringify(on.seen) !== JSON.stringify(off.seen)) this.violations.push("synthesis sources differ with the annotation on (I4: fencing relaxed or changed)");
        const prompt = (r: typeof on) => r.seen.map((x) => buildAnswerSynthesisPrompt(x as never));
        if (JSON.stringify(prompt(on)) !== JSON.stringify(prompt(off))) this.violations.push("the fenced synthesis prompt differs with the annotation on (I4)");
        if (on.out.status !== "answered") {
          this.violations.push(`synthesis did not answer with ${this.docs.length} sources (status ${on.out.status}): the check would be vacuous`);
          return;
        }
        const byRef = new Map(this.docs.map((d) => [`chunk:${ref(d.id)}`, d]));
        for (const c of on.out.citations as Array<{ citationKey: string; injectionSuspected?: true }>) {
          const d = byRef.get(c.citationKey)!;
          const sure = expectedFlag(d.span, INJECTION_SCAN_CAP);
          const has = "injectionSuspected" in c;
          if (sure !== undefined && has !== (this.enabled && sure)) this.violations.push(`citation ${c.citationKey}: flag present=${has} want ${this.enabled && sure}`);
        }
        for (const c of (off.out as { citations?: object[] }).citations ?? []) if ("injectionSuspected" in c) this.violations.push("citation flagged with the switch off");
      }).when(() => this.docs.length > 0),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new InjectionAnnotationLaw());
