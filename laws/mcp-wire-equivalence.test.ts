// lexlegis law (stateful property test) for the knowhow_search wire shape
// (docs/specs/spec-mcp-server.md "Shared shapes"; docs/specs/spec-axi.md R1-R4;
// packages/mcp-server/src/app/search-tool.ts, adapters/http/tool-registrations.ts successResult,
// packages/cursor-codec). Real handleSearchTool + successResult + real TOON encoder; the only fake is
// the SearchQueryPort. TOON text is decoded with the vendor library and compared to the JSON text.
//
// Invariants: (1) TOON text decodes to exactly the JSON-text data (undefined/null-normalized);
// (2) has_more === (next_cursor !== null) and content_truncated/content_full_length agree with the
// real content (code-point counts); (3) compact fact_context is a strict subset of the full one
// with identical values; (4) the composite cursor codec round-trips and rejects tampered input.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "../packages/cursor-codec/src/index.ts";
import { handleSearchTool, successResult, toonEncoder, type SearchQueryPort } from "../packages/mcp-server/src/index.ts";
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
}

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
  violations: string[] = [];

  given() {
    this.items = [];
    this.hasNext = false;
    this.compactEnabled = false;
    this.fullContext = false;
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
                epistemicStatus: "asserted",
                trustTier: "reviewed",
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
        })),
        nextCursor: this.hasNext ? "cursor-token" : undefined,
        plan: { inference: { outcome: "skipped", widened: false } },
      }),
    } as never;
  }

  actions() {
    return [
      action("addItem", { len: Gen.choice(CHUNK_LEN), tok: Gen.int(0, 50), ctx: Gen.bool(), related: Gen.bool() }, (it) => {
        this.items.push(it);
      }).when(() => this.items.length < 6),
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
