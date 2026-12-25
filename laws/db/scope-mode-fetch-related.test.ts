// lexlegis law LS6 (stateful property test), plan-rag-gaps-2026-12.md Phase 2 (B2, strict scoping: fetch and related are exempt).
// Guards: docs/specs/spec-mcp-server.md amendment 2026-12-25 ("scope_mode is honoured by knowhow_search only");
// packages/mcp-server/src/domain/query-context.ts (buildQueryContext `forSearch`), app/fetch-tool.ts, app/related-tool.ts.
// Invariants: INV-S5 (strict narrows `Search` only), INV-S11 (a strict request fails closed on `Search` only).
//
// Placement: under laws/db/ because the plan names that path; the law needs NO database (every port is a fake), so it is never skipped.
// Model: the REAL handleFetchTool and handleRelatedTool (and buildQueryContext) over fake GetRef/GetRelated ports that return a
// result computed from the ref and the tenant only and record the QueryContext they were given.
// Asserted, exactly, for every wire scope set (none, `[]`, 1-30 tags, padded and 101-character tags, a 21-entry credential default)
// crossed with every scope_mode value (absent, "strict", an unknown string, null): the handler gives the SAME output (or the same
// NOT_FOUND error) as the same call without scope_mode; it never throws for scope_mode or the tag shape; the QueryContext the port
// received never carries a scopeMode; the scopes it carried are the wire's, else the principal's default, untouched (no strict
// trimming or capping on this path). Control: the same wire sent through the SEARCH builder with strict IS rejected when its tags are
// invalid or absent, so the law cannot pass by never exercising strict.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { McpToolError } from "../../packages/mcp-server/src/domain/errors.ts";
import { buildQueryContext, type WireQueryContext } from "../../packages/mcp-server/src/domain/query-context.ts";
import { handleFetchTool } from "../../packages/mcp-server/src/app/fetch-tool.ts";
import { handleRelatedTool } from "../../packages/mcp-server/src/app/related-tool.ts";

const TENANTS = ["tenant-a", "tenant-b"];
const SCOPE_SETS: Array<string[] | undefined> = [
  undefined,
  [],
  ["project:a"],
  ["project:a", "group:g", "global", "note:r"],
  [" project:a", "project:b "],
  ["", "   "],
  ["project:\u0000a"],
  [`project:${"x".repeat(93)}`],
  Array.from({ length: 20 }, (_, i) => `project:p${i}`),
  Array.from({ length: 21 }, (_, i) => `project:p${i}`),
  Array.from({ length: 30 }, (_, i) => `project:p${i}`),
];
const MODES: unknown[] = [undefined, "strict", "bogus", null, "STRICT"];
const DEFAULT_SCOPES: Array<string[] | undefined> = [undefined, ["project:default"], Array.from({ length: 21 }, (_, i) => `group:d${i}`)];
/** Which of the search-side control requests must be rejected: strict with tags that are absent or invalid. */
const searchRejects = (scopes: string[] | undefined, def: string[] | undefined): boolean => {
  const eff = scopes ?? def;
  return eff === undefined || eff.length > 20 || eff.some((t) => t.trim().length === 0 || t !== t.trim() || t.length > 100 || /[\u0000-\u001f\u007f]/.test(t));
};

class ScopeModeFetchRelatedLaw extends Law {
  seen: Array<Record<string, unknown>> = [];
  problems: string[] = [];

  given() {
    this.seen = [];
    this.problems = [];
  }

  private getRef() {
    return {
      execute: async (ref: string, ctx: Record<string, unknown>) => {
        this.seen.push(ctx);
        if (ref === "chunk:missing") return { kind: "NotFound" as const };
        return { ref: { type: "chunk" as const, id: ref.slice(6) }, documentRef: { type: "document" as const, id: `d-${String(ctx.tenantId)}` }, content: `body of ${ref} for ${String(ctx.tenantId)}`, factContext: null, summary: null, conflictFlag: null };
      },
    } as never;
  }

  private getRelated() {
    return {
      execute: async (ref: string, _type: unknown, _depth: number, _rel: unknown, ctx: Record<string, unknown>) => {
        this.seen.push(ctx);
        if (ref === "entity:missing") return { kind: "NotFound" as const };
        return { entity: { id: "e1", name: `Widget ${String(ctx.tenantId)}`, type: "product", metadata: {} }, related: [{ entity: { id: "e2", name: "Gadget", type: "product", metadata: {} }, rel: "depends_on", weight: 0.5, pathDepth: 1, factContext: null }] };
      },
    } as never;
  }

  private async outcome(run: () => Promise<unknown>): Promise<string> {
    try {
      return `ok:${JSON.stringify(await run())}`;
    } catch (e) {
      return `err:${e instanceof McpToolError ? `${e.code}:${e.message}` : String(e)}`;
    }
  }

  actions() {
    const draw = { t: Gen.int(0, TENANTS.length - 1), s: Gen.int(0, SCOPE_SETS.length - 1), m: Gen.int(0, MODES.length - 1), d: Gen.int(0, DEFAULT_SCOPES.length - 1), missing: Gen.bool() };
    const identity = (t: number, d: number) => ({ tenantId: TENANTS[t]!, accessLevel: "internal" as const, ...(DEFAULT_SCOPES[d] ? { scopes: DEFAULT_SCOPES[d] } : {}) });
    const wire = (s: number, m?: number): WireQueryContext => ({ ...(SCOPE_SETS[s] !== undefined ? { scopes: SCOPE_SETS[s] } : {}), ...(m !== undefined && MODES[m] !== undefined ? { scope_mode: MODES[m] } : {}) });

    const compare = async (what: string, strict: () => Promise<unknown>, plain: () => Promise<unknown>, t: number, s: number, d: number) => {
      const before = this.seen.length;
      const withMode = await this.outcome(strict);
      const without = await this.outcome(plain);
      if (withMode.startsWith("err:") && !withMode.includes("NOT_FOUND")) this.problems.push(`${what} with scope_mode threw ${withMode.slice(0, 120)}`);
      if (withMode !== without) this.problems.push(`${what} differs with scope_mode: ${withMode.slice(0, 100)} vs ${without.slice(0, 100)}`);
      for (const ctx of this.seen.slice(before)) {
        if ("scopeMode" in ctx && ctx.scopeMode !== undefined) this.problems.push(`${what}: the port received scopeMode ${String(ctx.scopeMode)}`);
        const expected = SCOPE_SETS[s] ?? DEFAULT_SCOPES[d];
        if (JSON.stringify(ctx.scopes ?? null) !== JSON.stringify(expected ?? null)) this.problems.push(`${what}: scopes ${JSON.stringify(ctx.scopes)?.slice(0, 60)} != wire/default ${JSON.stringify(expected)?.slice(0, 60)}`);
        if (ctx.tenantId !== TENANTS[t]) this.problems.push(`${what}: tenant ${String(ctx.tenantId)} != principal's`);
      }
    };

    return [
      action("fetch", draw, async ({ t, s, m, d, missing }) => {
        const ref = missing ? "chunk:missing" : "chunk:c1";
        await compare("fetch", () => handleFetchTool({ ref, query_context: wire(s, m) }, identity(t, d), { getRef: this.getRef() }), () => handleFetchTool({ ref, query_context: wire(s) }, identity(t, d), { getRef: this.getRef() }), t, s, d);
      }),

      action("related", draw, async ({ t, s, m, d, missing }) => {
        const entity_ref = missing ? "entity:missing" : "entity:e1";
        const deps = { getRelated: this.getRelated(), compactFactContextEnabled: false };
        await compare("related", () => handleRelatedTool({ entity_ref, query_context: wire(s, m) }, identity(t, d), deps), () => handleRelatedTool({ entity_ref, query_context: wire(s) }, identity(t, d), deps), t, s, d);
      }),

      // Control: the search builder DOES enforce strict on the very same wire, so a law that never reached strict would fail here.
      action("searchControl", { t: Gen.int(0, TENANTS.length - 1), s: Gen.int(0, SCOPE_SETS.length - 1), d: Gen.int(0, DEFAULT_SCOPES.length - 1) }, async ({ t, s, d }) => {
        let rejected = false;
        try {
          buildQueryContext(identity(t, d), wire(s, 1));
        } catch (e) {
          rejected = e instanceof McpToolError && e.code === "INVALID_ARGUMENT";
          if (!rejected) this.problems.push(`strict search builder threw ${String(e)}`);
        }
        // Empty effective scopes are rejected later, in Search (StrictScopeError); the builder rejects invalid/oversized tags itself.
        const effective = SCOPE_SETS[s] ?? DEFAULT_SCOPES[d];
        const builderMustReject = effective !== undefined && searchRejects(effective, undefined);
        if (builderMustReject && !rejected) this.problems.push(`strict search builder accepted ${JSON.stringify(effective).slice(0, 60)}`);
        if (!builderMustReject && rejected) this.problems.push(`strict search builder rejected valid ${JSON.stringify(effective)?.slice(0, 60)}`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new ScopeModeFetchRelatedLaw());
