// lexlegis law (stateful property test) for the knowhow_search wire shape
// (docs/specs/spec-mcp-server.md "Shared shapes"; docs/specs/spec-axi.md R1-R4;
// packages/mcp-server/src/app/search-tool.ts, adapters/http/tool-registrations.ts successResult,
// packages/cursor-codec). Real handleSearchTool + successResult + real TOON encoder; the only fake is
// the SearchQueryPort. TOON text is decoded with the vendor library and compared to the JSON text.
//
// Invariants: (1) TOON text decodes to exactly the JSON-text data (undefined/null-normalized);
// (2) has_more === (next_cursor !== null) and content_truncated/content_full_length agree with the
// real content (code-point counts); (3) compact fact_context is a strict subset of the full one
// with identical values; (4) the composite cursor codec round-trips and rejects tampered input;
// (5) plan-rag-gaps-2026-12.md LX1 (INV-S1, I4): scope_match / in_scope_count are present exactly when the upstream result
// carries them, with the same value in JSON, decoded TOON and the knowhow-axi default view, and absent otherwise;
// (6) Phase 4: the same for `evidence` ({level, reasons}), present exactly when the upstream result carries it;
// (7) Phase 5: `injection_suspected` is `true` on exactly the hits the upstream flagged, in JSON, decoded TOON and the axi row, and a KEY ABSENT (never false) on every other hit.
// Gap closure: (a) the axi renderer is fed BOTH the JSON object and the TOON-decoded object (what a TOON-speaking client parses) and keeps every new key in
// the default, `--full` and `--full-context` views and under `--json` (the server object byte for byte); (b) `evidence.reasons` are drawn as arbitrary subsets of the
// CLOSED reason set (evidence.ts EVIDENCE_REASONS), in order; (c) `knowhow_fetch` details (chunk, document, proposition, summary) carry `injection_suspected` iff flagged
// through JSON, TOON and the axi fetch command, with the content untouched and the key absent (never false) when clean.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "../packages/cursor-codec/src/index.ts";
import { execute as axiFetch } from "../packages/knowhow-axi/src/app/fetch-command.ts";
import { execute as axiSearch } from "../packages/knowhow-axi/src/app/search-command.ts";
import { handleFetchTool, handleSearchTool, successResult, toonEncoder, type SearchQueryPort } from "../packages/mcp-server/src/index.ts";
import { EVIDENCE_REASONS } from "../packages/search/src/domain/evidence.ts";
// Vendor decoder is only installed under mcp-server's node_modules; used here as the independent oracle.
// @ts-expect-error no types resolvable from laws/
import { decode } from "../packages/mcp-server/node_modules/@toon-format/toon/dist/index.mjs";

const IDENTITY = { tenantId: "11111111-1111-1111-1111-111111111111", accessLevel: "internal" } as never;
const ALPHABET = ["a", "b", ", ", ": ", "\"", "\\", "\n", "|", "\t", "é", "😀", " ", "-", "[", "{", "null", "true"];
const CHUNK_LEN = [0, 1, 499, 500, 501, 1200];

interface Item {
  len: number;
  tok: number;
  ctx: boolean;
  related: boolean;
  /** 0 = no scope_match upstream; 1..5 index SCOPE_MATCHES. */
  sm: number;
  /** Phase 5: the upstream result flags this hit. */
  inj: boolean;
}
const SCOPE_MATCHES = ["project", "group", "global", "note", "other"] as const;

function contentOf(it: Item): string {
  let s = "";
  for (let i = 0; cp(s) < it.len; i++) s += ALPHABET[(it.tok + i * 7) % ALPHABET.length]!;
  return [...s].slice(0, it.len).join(""); // code-point slice: Postgres text never holds a lone surrogate
}

const cp = (s: string) => [...s].length;

// JSON round trip is the oracle shape: drops undefined, keeps null (TOON renders undefined as null).
const norm = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (x === undefined ? null : x)));

class McpWireEquivalenceLaw extends Law {
  items: Item[] = [];
  hasNext = false;
  compactEnabled = false;
  fullContext = false;
  inScopeCount: number | undefined;
  evidence: { level: string; reasons: string[] } | undefined;
  violations: string[] = [];

  given() {
    this.items = [];
    this.hasNext = false;
    this.compactEnabled = false;
    this.fullContext = false;
    this.inScopeCount = undefined;
    this.evidence = undefined;
    this.violations = [];
  }

  port(): SearchQueryPort {
    return {
      execute: async () => ({
        results: this.items.map((it, i) => ({
          ref: { type: "chunk" as const, id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` },
          content: contentOf(it),
          score: 1 - i / 100,
          factContext: it.ctx
            ? {
                scopes: ["project:go", "env:prod"],
                assertedAt: "2026-07-24T00:00:00Z",
                effectiveFrom: null,
                effectiveUntil: "2027-01-01T00:00:00Z",
                recurrence: null,
                epistemicStatus: "stated",
                trustTier: 2,
                sensitivity: "internal",
                environment: null,
                region: "eu",
                components: ["a,b"],
              }
            : null,
          conflictFlag: null,
          summary: null,
          matchedExcerpt: null,
          relatedEntities: it.related ? [{ entity: { id: "e1", name: "N: \"x\"", type: "t" }, rel: "uses" }] : undefined,
          ...(it.sm > 0 ? { scopeMatch: SCOPE_MATCHES[it.sm - 1] } : {}),
          ...(it.inj ? { injectionSuspected: true as const } : {}),
        })),
        ...(this.inScopeCount !== undefined ? { inScopeCount: this.inScopeCount } : {}),
        ...(this.evidence !== undefined ? { evidence: this.evidence } : {}),
        nextCursor: this.hasNext ? "cursor-token" : undefined,
        plan: { inference: { outcome: "skipped", widened: false } },
      }),
    } as never;
  }

  actions() {
    return [
      action("addItem", { len: Gen.choice(CHUNK_LEN), tok: Gen.int(0, 50), ctx: Gen.bool(), related: Gen.bool(), sm: Gen.int(0, 5), inj: Gen.bool() }, (it) => {
        this.items.push(it);
      }).when(() => this.items.length < 6),
      action("setInScopeCount", { present: Gen.bool(), n: Gen.int(0, 6) }, ({ present, n }) => {
        this.inScopeCount = present ? n : undefined;
      }),
      action("setEvidence", { present: Gen.bool(), level: Gen.choice(["sufficient", "weak", "none", "unknown"]), reasons: Gen.int(0, 2 ** EVIDENCE_REASONS.length - 1) }, ({ present, level, reasons }) => {
        // an arbitrary ordered subset of the closed reason set
        this.evidence = present ? { level, reasons: EVIDENCE_REASONS.filter((_, i) => (reasons >> i) & 1) } : undefined;
      }),
      action("setFlags", { next: Gen.bool(), compact: Gen.bool(), full: Gen.bool() }, ({ next, compact, full }) => {
        this.hasNext = next;
        this.compactEnabled = compact;
        this.fullContext = full;
      }),
      action("callAndCompare", {}, async () => {
        const deps = { search: this.port(), compactFactContextEnabled: this.compactEnabled };
        const out = await handleSearchTool({ query: "q", full_context: this.fullContext }, IDENTITY, deps);
        const asJson = successResult(out, { responseFormat: "json", toonEncodingEnabled: true });
        const asToon = successResult(out, { responseFormat: "toon", toonEncodingEnabled: true, encoder: toonEncoder });
        const jsonData = JSON.parse(asJson.content[0]!.text) as unknown;
        let toonData: unknown;
        try {
          toonData = decode(asToon.content[0]!.text);
        } catch (e) {
          this.violations.push(`TOON text failed to decode: ${String(e)}`);
          return;
        }
        // Known, accepted divergence (toon-encoding.ts header): an undefined optional field (related_entities)
        // is OMITTED in JSON but rendered as explicit null in TOON, so each format is checked against the source value.
        if (JSON.stringify(toonData) !== JSON.stringify(norm(out))) this.violations.push("TOON-decoded data differs from the handler output");
        if (JSON.stringify(jsonData) !== JSON.stringify(JSON.parse(JSON.stringify(out)))) this.violations.push("JSON text differs from the handler output");
        if (JSON.stringify(asToon.structuredContent) !== JSON.stringify(asJson.structuredContent)) this.violations.push("structuredContent differs by format");

        if (out.has_more !== (out.next_cursor !== null)) this.violations.push(`has_more ${out.has_more} vs next_cursor ${String(out.next_cursor)}`);
        if (out.has_more !== this.hasNext) this.violations.push(`has_more ${out.has_more} != upstream nextCursor presence ${this.hasNext}`);
        out.results.forEach((r, i) => {
          const full = contentOf(this.items[i]!);
          const fullLen = cp(full);
          if (r.content_full_length !== fullLen) this.violations.push(`item ${i}: content_full_length ${r.content_full_length} != ${fullLen}`);
          if (r.content_truncated !== (fullLen > 500)) this.violations.push(`item ${i}: content_truncated ${r.content_truncated} for length ${fullLen}`);
          if (r.content_truncated ? cp(r.content) > 500 || !full.startsWith(r.content) : r.content !== full) this.violations.push(`item ${i}: content not a faithful preview`);
          if (r.content_truncated && r.content_full_length <= cp(r.content)) this.violations.push(`item ${i}: truncated but preview not shorter`);
          // A truncated result must point at the full content.
          if (r.content_truncated && r.suggested_next.length === 0) this.violations.push(`item ${i}: truncated without suggested_next`);
        });
        if (out.results.length !== this.items.length) this.violations.push("result count differs from upstream");

        // LX1: the scope keys appear exactly when upstream has them, and the knowhow-axi default view keeps them.
        const wantCount = this.inScopeCount;
        if (("in_scope_count" in out) !== (wantCount !== undefined) || (wantCount !== undefined && out.in_scope_count !== wantCount)) this.violations.push(`in_scope_count ${String(out.in_scope_count)} want ${String(wantCount)}`);
        // LX1 (Phase 4): evidence is present exactly when upstream has it, with equal content, in JSON and the axi view.
        if (JSON.stringify(out.evidence) !== JSON.stringify(this.evidence)) this.violations.push(`evidence ${JSON.stringify(out.evidence)} want ${JSON.stringify(this.evidence)}`);
        if (("evidence" in out) !== (this.evidence !== undefined)) this.violations.push("evidence key presence differs from upstream");
        const client = (structured: unknown) =>
          ({ mcpClient: () => ({ callTool: async () => ({ content: [], structuredContent: structured }) }), config: { flags: { mcpUrl: "https://mcp.example.com" }, env: { KNOWHOW_API_KEY: "k" } } }) as never;
        // The axi renderer is fed the JSON object and the object parsed back from the real TOON text, in every view.
        const toonObject = toonData as Record<string, unknown>;
        const views = [["default", {}], ["full", { full: true }], ["full-context", { fullContext: true }]] as const;
        const axiViews: Array<[string, { in_scope_count?: number; evidence?: unknown; results: Array<Record<string, unknown>> }]> = [];
        for (const [source, structured] of [["json", out], ["toon", toonObject]] as const) {
          for (const [name, options] of views) {
            const axi = await axiSearch({ query: "q" }, client(structured), options);
            if (axi.stdout === undefined) { this.violations.push(`axi ${source}/${name} failed: ${JSON.stringify(axi)}`); return; }
            axiViews.push([`${source}/${name}`, decode(axi.stdout) as never]);
          }
        }
        const rawJson = await axiSearch({ query: "q" }, client(out), { json: true });
        if (rawJson.stdout !== JSON.stringify({ content: [], structuredContent: out }, null, 2)) this.violations.push("axi --json is not the server object byte for byte");
        for (const [view, axiOut] of axiViews) {
          if (JSON.stringify(axiOut.evidence) !== JSON.stringify(this.evidence)) this.violations.push(`axi ${view} evidence ${JSON.stringify(axiOut.evidence)} want ${JSON.stringify(this.evidence)}`);
          if (axiOut.in_scope_count !== wantCount) this.violations.push(`axi ${view} in_scope_count ${String(axiOut.in_scope_count)} want ${String(wantCount)}`);
        }
        this.items.forEach((it, i) => {
          const want = it.sm > 0 ? SCOPE_MATCHES[it.sm - 1] : undefined;
          if (out.results[i]!.scope_match !== want) this.violations.push(`item ${i}: scope_match ${String(out.results[i]!.scope_match)} want ${String(want)}`);
          for (const [view, axiOut] of axiViews) if (axiOut.results[i]?.scope_match !== want) this.violations.push(`item ${i}: axi ${view} row scope_match ${String(axiOut.results[i]?.scope_match)} want ${String(want)}`);
          // LX1 (Phase 5): the injection flag is true exactly where upstream flagged, key absent elsewhere, on every surface.
          for (const [surface, row] of [["json", out.results[i]], ...axiViews.map(([view, axiOut]) => [`axi ${view}`, axiOut.results[i]] as const)] as const) {
            const has = row !== undefined && "injection_suspected" in row;
            if (has !== it.inj || (has && (row as Record<string, unknown>).injection_suspected !== true)) this.violations.push(`item ${i}: ${surface} injection_suspected present=${has} want ${it.inj}`);
          }
          const toonRow = (toonData as { results: Array<Record<string, unknown>> }).results[i];
          if (("injection_suspected" in (toonRow ?? {})) !== it.inj) this.violations.push(`item ${i}: TOON injection_suspected presence differs from upstream`);
        });

        // compact vs full, same inputs
        const fc = (compact: boolean) =>
          handleSearchTool({ query: "q", full_context: !compact }, IDENTITY, { search: this.port(), compactFactContextEnabled: compact });
        const compact = await fc(true);
        const fullOut = await fc(false);
        compact.results.forEach((r, i) => {
          const c = r.fact_context as Record<string, unknown> | null;
          const f = fullOut.results[i]!.fact_context as Record<string, unknown> | null;
          if ((c === null) !== (f === null)) return void this.violations.push(`item ${i}: fact_context null mismatch`);
          if (c === null || f === null) return;
          const ck = Object.keys(c);
          if (!(ck.length < Object.keys(f).length)) this.violations.push(`item ${i}: compact not strictly smaller`);
          for (const k of ck) if (!(k in f) || JSON.stringify(c[k]) !== JSON.stringify(f[k])) this.violations.push(`item ${i}: compact.${k} not in/equal to full`);
        });
        // full_context:true must override a compact default
        if (this.fullContext && this.compactEnabled) {
          out.results.forEach((r, i) => {
            const f = fullOut.results[i]!;
            if (JSON.stringify(r.fact_context) !== JSON.stringify(f.fact_context)) this.violations.push(`item ${i}: full_context:true did not yield full shape`);
          });
        }
      }),
      // knowhow_fetch: every detail type carries `injection_suspected` iff flagged, through JSON, TOON and the axi fetch command; content untouched.
      action("fetchCompare", { type: Gen.int(0, 3), inj: Gen.bool(), len: Gen.choice(CHUNK_LEN), tok: Gen.int(0, 50) }, async ({ type, inj, len, tok }) => {
        const content = contentOf({ len, tok, ctx: false, related: false, sm: 0, inj });
        const id = "00000000-0000-4000-8000-000000000001";
        const mark = inj ? { injectionSuspected: true as const } : {};
        const details = [
          { ref: { type: "chunk", id }, documentRef: { type: "document", id }, content, factContext: null, summary: null, conflictFlag: null, ...mark },
          { ref: { type: "document", id }, title: "t", source: "manual", sourceURL: null, content, updatedAt: "2026-01-01T00:00:00Z", conflictFlag: null, ...mark },
          { ref: { type: "proposition", id }, chunkRef: { type: "chunk", id }, documentRef: { type: "document", id }, content, factContext: null, conflictFlag: null, ...mark },
          { ref: { type: "summary", id }, level: 1, content, memberRefs: [], ...mark },
        ];
        const refString = ["chunk", "doc", "prop", "summary"][type]! + ":" + id;
        const out = (await handleFetchTool({ ref: refString }, IDENTITY, { getRef: { execute: async () => details[type] } as never })) as unknown as Record<string, unknown>;
        const has = "injection_suspected" in out;
        if (has !== inj || (has && out.injection_suspected !== true)) this.violations.push(`fetch ${refString}: injection_suspected present=${has} want ${inj}`);
        if (out.content !== content) this.violations.push(`fetch ${refString}: content altered`);
        const toon = decode(successResult(out as never, { responseFormat: "toon", toonEncodingEnabled: true, encoder: toonEncoder }).content[0]!.text) as Record<string, unknown>;
        if (("injection_suspected" in toon) !== inj || toon.content !== content) this.violations.push(`fetch ${refString}: TOON flag/content differ`);
        const deps = (structured: unknown) => ({ mcpClient: () => ({ callTool: async () => ({ content: [], structuredContent: structured }) }), config: { flags: { mcpUrl: "https://mcp.example.com" }, env: { KNOWHOW_API_KEY: "k" } } }) as never;
        for (const [source, structured] of [["json", out], ["toon", toon]] as const) {
          for (const [name, options] of [["default", {}], ["full", { full: true }], ["full-context", { fullContext: true }]] as const) {
            const axi = decode((await axiFetch({ ref: refString }, deps(structured), options)).stdout!) as Record<string, unknown>;
            if (("injection_suspected" in axi) !== inj) this.violations.push(`axi fetch ${source}/${name} ${refString}: injection_suspected presence differs`);
            if ((name === "full" || content.length <= 500) && axi.content !== content) this.violations.push(`axi fetch ${source}/${name} ${refString}: content altered`);
          }
        }
      }),
      action("cursorRoundTrip", { field: Gen.choice(["createdAt", "detectedAt"] as const), day: Gen.int(1, 28), tok: Gen.int(0, 50) }, ({ field, day, tok }) => {
        const sortKey = `2026-07-${String(day).padStart(2, "0")}T12:34:56.789Z`;
        const id = `${ALPHABET[tok % ALPHABET.length]!}-${tok}`;
        const cur = encodeCompositeCursor(field, sortKey, id);
        const back = decodeCompositeCursor(field, cur);
        if (back.sortKey !== sortKey || back.id !== id) this.violations.push(`cursor round trip lost data: ${JSON.stringify(back)}`);
        const other = field === "createdAt" ? "detectedAt" : "createdAt";
        try {
          decodeCompositeCursor(other, cur);
          this.violations.push("cursor decoded under a different sort-key field name");
        } catch (e) {
          if (!(e instanceof MalformedCompositeCursorError)) this.violations.push(`wrong error for wrong field: ${String(e)}`);
        }
        // Tampered input: a well-formed payload whose sort key is not a date, and non-JSON bytes, are both rejected.
        for (const bad of [encodeCompositeCursor(field, "not-a-date", id), Buffer.from("{not json", "utf8").toString("base64")]) {
          try {
            decodeCompositeCursor(field, bad);
            this.violations.push(`tampered cursor accepted: ${bad}`);
          } catch (e) {
            if (!(e instanceof MalformedCompositeCursorError)) this.violations.push(`wrong error for tampered cursor: ${String(e)}`);
          }
        }
        try {
          decodeCompositeCursor(field, cur, () => false);
          this.violations.push("id validator ignored");
        } catch (e) {
          if (!(e instanceof MalformedCompositeCursorError)) this.violations.push(`wrong error for rejected id: ${String(e)}`);
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new McpWireEquivalenceLaw());
