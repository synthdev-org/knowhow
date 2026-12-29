// lexlegis law (spec-shared-memory.md finding 10; plan-agent-memory.md Phase 1 entry gate 4): the viewer comes ONLY
// from the principal. Every tool in the real registry (captured from registerTools, not a hand list) rejects a wire
// query_context.viewer / owner / visibility with INVALID_ARGUMENT, never reaches its port, and a principal memberId
// (not the wire) is the only source of QueryContext.viewer. A tool added to the registry without an arguments entry
// below fails the liveness check.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { toonEncoder } from "../packages/mcp-server/src/index.ts";
import { registerTools } from "../packages/mcp-server/src/adapters/http/tool-registrations.ts";

// plan-memory-groups.md G2: a group set (or id) on the wire is rejected exactly like `viewer`; the set comes from the principal only.
const KEYS = ["viewer", "owner", "visibility", "groups", "group_id", "groupIds", "group"] as const;
const GROUP = "33333333-3333-4333-8333-333333333333";
const VALUES = ["user:attacker", "org", "private", null, 1, {}, ["user:x"]];
const ARGS: Record<string, Record<string, unknown>> = {
  knowhow_search: { query: "q" },
  knowhow_fetch: { ref: "chunk:00000000-0000-4000-8000-000000000001" },
  knowhow_related: { entity_ref: "e1", entity_type: "t" },
  knowhow_remember: { key: "k", title: "t", body: "b" },
  knowhow_share: { key: "k" },
  knowhow_forget: { key: "k" },
  knowhow_my_memories: {},
  knowhow_reflect: { query: "q" },
};
// Memory tools have no query_context: the viewer/owner is never an argument at all, so the wire rejection is the
// strict input schema (an `owner` / `viewer` / `tenant_id` argument fails to parse), checked on the registered schema.
// `visibility` is the share TARGET on those tools, not a viewer, so it is not probed here.
const MEMORY_TOOLS = new Set(["knowhow_remember", "knowhow_share", "knowhow_forget", "knowhow_my_memories", "knowhow_reflect"]);
const MEMORY_FORBIDDEN = ["viewer", "owner", "tenant_id", "member_id", "groups", "group_id", "groupIds"] as const;

class McpWireViewerRejectedLaw extends Law {
  violations: string[] = [];
  portCalls = 0;
  handlers = new Map<string, (args: unknown) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
  schemas = new Map<string, { safeParse: (v: unknown) => { success: boolean } }>();
  contexts: Array<{ viewer?: string | null; viewerGroups?: readonly string[] }> = [];

  given() {
    this.violations = [];
    this.portCalls = 0;
    this.contexts = [];
    this.handlers = new Map();
    this.schemas = new Map();
    const record = async (...a: unknown[]) => {
      this.portCalls++;
      this.contexts.push(a.find((x) => typeof x === "object" && x !== null && "tenantId" in x) as never);
      return { kind: "NotFound" as const };
    };
    const deps = {
      search: { execute: async (...a: unknown[]) => (await record(...a), { results: [], plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } } }) },
      getRef: { execute: record },
      getRelated: { execute: record },
      identityResolver: { resolve: async () => ({ ok: false, reason: "unauthenticated" }) },
      compactFactContextEnabled: false,
      toonEncodingEnabled: true,
      toonEncoder,
      memoryWrite: { remember: record, share: record, unshare: record, forget: record, list: record },
      reflect: { execute: async (...a: unknown[]) => { await record(...a); return { status: "no_results" as const }; } },
    };
    const server = {
      registerTool: (name: string, cfg: { inputSchema?: never }, h: never) => {
        this.handlers.set(name, h);
        if (cfg.inputSchema) this.schemas.set(name, cfg.inputSchema);
      },
      registerResource: () => undefined,
    };
    registerTools(server as never, deps as never, { tenantId: "t", accessLevel: "internal", memberId: "m1", groupIds: [GROUP], displayName: "k", memoryWrite: true });
  }

  actions() {
    return [
      action("wireKey", { key: Gen.int(0, KEYS.length - 1), val: Gen.int(0, VALUES.length - 1), memberOnWire: Gen.bool() }, async ({ key, val, memberOnWire }) => {
        for (const [name, args] of Object.entries(ARGS)) {
          const h = this.handlers.get(name);
          if (!h) continue;
          if (MEMORY_TOOLS.has(name)) {
            const forbidden = MEMORY_FORBIDDEN[key % MEMORY_FORBIDDEN.length]!;
            if (this.schemas.get(name)?.safeParse({ ...args, [forbidden]: VALUES[val] }).success !== false) this.violations.push(`${name} accepted wire ${forbidden}`);
            continue;
          }
          const qc = { [KEYS[key]!]: VALUES[val], ...(memberOnWire ? { scopes: ["x"] } : {}) };
          const before = this.portCalls;
          const res = await h({ ...args, query_context: qc });
          if (!res.isError || !JSON.stringify(res.content).includes("INVALID_ARGUMENT")) this.violations.push(`${name} accepted wire ${KEYS[key]}`);
          if (this.portCalls !== before) this.violations.push(`${name} reached its port with wire ${KEYS[key]}`);
        }
      }),
      action("cleanCall", {}, async () => {
        this.contexts = [];
        for (const [name, args] of Object.entries(ARGS)) if (!MEMORY_TOOLS.has(name)) await this.handlers.get(name)?.(args);
        if (this.contexts.length !== Object.keys(ARGS).length - MEMORY_TOOLS.size || this.contexts.some((c) => c?.viewer !== "user:m1")) {
          this.violations.push(`viewer not taken from principal: ${JSON.stringify(this.contexts.map((c) => c?.viewer))}`);
        }
        if (this.contexts.some((c) => JSON.stringify(c?.viewerGroups) !== JSON.stringify([GROUP]))) {
          this.violations.push(`viewerGroups not taken from principal: ${JSON.stringify(this.contexts.map((c) => c?.viewerGroups))}`);
        }
      }),
    ];
  }

  check(c: C) {
    const unknownTools = [...this.handlers.keys()].filter((n) => !(n in ARGS));
    c.verify(this.handlers.size > 0 && unknownTools.length === 0, `registry/ARGS drift: ${[...this.handlers.keys()].join(",")}`);
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new McpWireViewerRejectedLaw());
