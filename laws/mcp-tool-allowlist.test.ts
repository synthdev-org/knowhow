// lexlegis law (docs/plans/plan-agent-memory.md Phase 2, P2-07; spec-shared-memory.md D9, R19/R20): the MCP tool list is
// a closed allow-list with no proxy or wildcard tool, and the write tools expose no owner, viewer or tenant argument
// (the owner comes from the principal only). Captured from the real registry, not a hand list.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { toonEncoder } from "../packages/mcp-server/src/index.ts";
import { registerTools } from "../packages/mcp-server/src/adapters/http/tool-registrations.ts";

const READ = ["knowhow_search", "knowhow_fetch", "knowhow_related"];
const WRITE = ["knowhow_remember", "knowhow_share", "knowhow_forget", "knowhow_my_memories"];
// plan-memory-reflect.md Phase 3: registered only when a ReflectPort is wired; read-only, strict, no owner/viewer/tenant/limit/model argument.
const REFLECT = ["knowhow_reflect"];
// spec-mcp-server.md "knowhow_sources": registered only when a SourceCatalogPort is wired; read-only, and it takes no argument but the wire encoding, so no tenant, viewer or scope can be supplied.
const SOURCES = ["knowhow_sources"];
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  knowhow_remember: { key: "k", title: "t", body: "b" },
  knowhow_share: { key: "k" },
  knowhow_forget: { key: "k" },
  knowhow_my_memories: {},
  knowhow_reflect: { query: "q" },
  knowhow_sources: {},
};
const FORBIDDEN_ARGS = /owner|viewer|tenant|member|subject|user|scope/i;
// Reflect additionally takes no result limit, model or group argument (it spends tokens; the viewer set is the principal's).
const REFLECT_FORBIDDEN_ARGS = /limit|model|group/i;

class McpToolAllowlistLaw extends Law {
  violations: string[] = [];

  given() {
    this.violations = [];
  }

  actions() {
    return [
      action("register", { withMemory: Gen.bool(), withReflect: Gen.bool(), withSources: Gen.bool() }, async ({ withMemory, withReflect, withSources }) => {
        const tools = new Map<string, { inputSchema?: { shape?: Record<string, unknown>; safeParse: (v: unknown) => { success: boolean } } }>();
        const noop = async () => ({ kind: "NotFound" as const });
        const deps = {
          search: { execute: noop },
          getRef: { execute: noop },
          getRelated: { execute: noop },
          identityResolver: { resolve: async () => ({ ok: false, reason: "unauthenticated" }) },
          compactFactContextEnabled: false,
          toonEncodingEnabled: true,
          toonEncoder,
          ...(withMemory && { memoryWrite: { remember: noop, share: noop, unshare: noop, forget: noop, forgetAll: noop, list: noop } }),
          ...(withReflect && { reflect: { execute: noop } }),
          ...(withSources && { sourceCatalog: { list: noop } }),
        };
        const server = { registerTool: (name: string, cfg: never) => void tools.set(name, cfg), registerResource: () => undefined };
        registerTools(server as never, deps as never, { tenantId: "t", accessLevel: "internal", memberId: "m", displayName: "k", memoryWrite: true });
        const names = [...tools.keys()].sort();
        const expected = [...READ, ...(withMemory ? WRITE : []), ...(withReflect ? REFLECT : []), ...(withSources ? SOURCES : [])].sort();
        if (JSON.stringify(names) !== JSON.stringify(expected)) this.violations.push(`tool list ${names.join(",")} != allow-list ${expected.join(",")}`);
        for (const n of names) if (/proxy|wildcard|any|all|bulk|exec|call/i.test(n.replace("knowhow_", ""))) this.violations.push(`proxy-like tool name ${n}`);
        for (const n of [...WRITE, ...REFLECT, ...SOURCES]) {
          const cfg = tools.get(n);
          if (!cfg) continue;
          const shape = cfg.inputSchema?.shape ?? {};
          for (const arg of Object.keys(shape)) if (FORBIDDEN_ARGS.test(arg) && !(n === "knowhow_reflect" && arg === "scope")) this.violations.push(`${n} exposes argument ${arg}`);
          if (n === "knowhow_reflect") for (const arg of Object.keys(shape)) if (REFLECT_FORBIDDEN_ARGS.test(arg)) this.violations.push(`${n} exposes argument ${arg}`);
          if (n === "knowhow_sources") for (const arg of Object.keys(shape)) if (arg !== "response_format") this.violations.push(`${n} exposes argument ${arg}`);
          // Behavioural strictness: valid arguments pass, the same plus an unknown key fail.
          if (cfg.inputSchema?.safeParse(VALID_ARGS[n]).success !== true) this.violations.push(`${n} rejects its own valid arguments`);
          if (cfg.inputSchema?.safeParse({ ...VALID_ARGS[n], owner: "x" }).success !== false) this.violations.push(`${n} schema is not strict`);
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new McpToolAllowlistLaw());
