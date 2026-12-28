// lexlegis law (plan-agent-memory.md Phase 2 laws LL4 and LL5, HL5 closed tool list): the REAL registry's memory tool configs.
//  - annotations use exactly field names that exist in the MCP SDK's ToolAnnotationsSchema (read off its `.shape`, so an
//    SDK rename or a typo here fails), with the pinned values: my_memories readOnly, remember/share/forget idempotent, forget
//    the only destructive tool, every tool closed-world;
//  - the registry's memory tools are the closed allow-list of four (no bulk, wildcard, proxy or delete-all tool);
//  - every input schema is strict: fuzzed args (unknown keys incl. owner/viewer/tenant_id/member, array or glob keys, empty or
//    over-length keys, path traversal) never parse, so they cannot reach the port; a valid key parses and round-trips.
import { ToolAnnotationsSchema } from "../packages/mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { z } from "../packages/mcp-server/node_modules/zod/index.js";

import { toonEncoder } from "../packages/mcp-server/src/index.ts";
import { registerTools } from "../packages/mcp-server/src/adapters/http/tool-registrations.ts";
import { isValidKey } from "../packages/agent-notes/src/domain/grammar.ts";

type Cfg = { description?: string; inputSchema?: Record<string, z.ZodTypeAny> | z.ZodTypeAny; annotations?: Record<string, unknown> };
const MEMORY = ["knowhow_forget", "knowhow_my_memories", "knowhow_remember", "knowhow_share"];
const EXPECT: Record<string, Record<string, boolean>> = {
  knowhow_remember: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  knowhow_share: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  knowhow_forget: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  knowhow_my_memories: { readOnlyHint: true, openWorldHint: false },
};
const BAD_KEYS: unknown[] = ["", "A", "../etc/passwd", "a/../b", "a//b", "a/", "*", "a*", "k?", "k0,k1", "x".repeat(201), ["k0"], ["k0", "k1"], null, 5, { $ne: "" }, " k", "k\n", "/abs"];
const EXTRA = ["owner", "viewer", "tenant_id", "member", "member_id", "author", "confirm", "all", "pattern", "keys", "prefix"];

class MemoryToolSchemasLaw extends Law {
  cfgs = new Map<string, Cfg>();
  problems: string[] = [];
  parsed = 0;
  rejected = 0;

  given() {
    this.cfgs = new Map();
    this.problems = [];
    const server = { registerTool: (name: string, cfg: Cfg) => void this.cfgs.set(name, cfg), registerResource: () => undefined };
    const deps = {
      search: {}, getRef: {}, getRelated: {}, identityResolver: {}, compactFactContextEnabled: false, toonEncodingEnabled: true, toonEncoder,
      memoryWrite: { remember: async () => ({}), share: async () => ({}), unshare: async () => ({}), forget: async () => ({}), forgetAll: async () => ({}), list: async () => ({}) },
    };
    registerTools(server as never, deps as never, { tenantId: "t", accessLevel: "public", memberId: "m", displayName: "d", memoryWrite: true } as never);
  }

  private schema(tool: string): z.ZodTypeAny {
    const s = this.cfgs.get(tool)!.inputSchema!;
    return s instanceof z.ZodType ? s : z.object(s as Record<string, z.ZodTypeAny>);
  }
  private validArgs(tool: string): Record<string, unknown> {
    return tool === "knowhow_remember" ? { key: "k0", title: "t", body: "b" } : tool === "knowhow_my_memories" ? {} : { key: "k0" };
  }
  /** The one bulk shape: knowhow_forget with all+confirm and no key. */
  private bulk(tool: string, extra: Record<string, unknown> = {}) {
    return this.schema(tool).safeParse({ all: true, confirm: true, ...extra });
  }

  actions() {
    return [
      action("bad_key", { tool: Gen.choice(MEMORY.filter((t) => t !== "knowhow_my_memories")), i: Gen.int(0, BAD_KEYS.length - 1) }, async ({ tool, i }) => {
        const r = this.schema(tool).safeParse({ ...this.validArgs(tool), key: BAD_KEYS[i] });
        r.success ? this.problems.push(`${tool} accepted key ${JSON.stringify(BAD_KEYS[i])}`) : this.rejected++;
      }),
      action("bulk_forget", { i: Gen.int(0, 7), v: Gen.choice<unknown>([false, "true", 1, null, "x", ["a"]]) }, async ({ i, v }) => {
        // Only {all:true, confirm:true} parses; any half, wrong literal, or key beside it is rejected, and no other tool takes it.
        if (!this.bulk("knowhow_forget").success) this.problems.push("forget rejected {all:true, confirm:true}");
        const bad: Record<string, unknown>[] = [{}, { all: true }, { confirm: true }, { all: v, confirm: true }, { all: true, confirm: v }, { key: "k0", all: true, confirm: true }, { key: "k0", all: true }, { key: "k0", confirm: true }];
        const args = bad[i]!;
        const r = this.schema("knowhow_forget").safeParse(args);
        r.success ? this.problems.push(`forget accepted ${JSON.stringify(args)}`) : this.rejected++;
        for (const t of MEMORY.filter((x) => x !== "knowhow_forget")) if (this.schema(t).safeParse({ ...this.validArgs(t), all: true, confirm: true }).success) this.problems.push(`${t} accepted all+confirm`);
      }),
      action("extra_arg", { tool: Gen.choice(MEMORY), i: Gen.int(0, EXTRA.length - 1), v: Gen.choice<unknown>(["x", ["a"], true, "*"]) }, async ({ tool, i, v }) => {
        const r = this.schema(tool).safeParse({ ...this.validArgs(tool), [EXTRA[i]!]: v });
        r.success ? this.problems.push(`${tool} accepted unknown arg ${EXTRA[i]}`) : this.rejected++;
      }),
      action("valid", { tool: Gen.choice(MEMORY), n: Gen.int(1, 150) }, async ({ tool, n }) => {
        const key = `a${"b".repeat(n % 100)}/c-${n}`;
        const args = { ...this.validArgs(tool), ...(tool !== "knowhow_my_memories" && { key }) };
        const r = this.schema(tool).safeParse(args);
        if (!isValidKey(key)) return;
        r.success ? this.parsed++ : this.problems.push(`${tool} rejected a valid call: ${r.error.message.slice(0, 80)}`);
      }),
    ];
  }

  check(c: C) {
    c.verify([...this.cfgs.keys()].filter((n) => /memor|remember|share|forget|delete|bulk|wildcard|proxy/i.test(n)).sort().join() === MEMORY.join(), `memory tool list is not the closed allow-list: ${[...this.cfgs.keys()]}`);
    const sdkFields = new Set(Object.keys(ToolAnnotationsSchema.shape));
    for (const tool of MEMORY) {
      const a = this.cfgs.get(tool)?.annotations ?? {};
      for (const f of Object.keys(a)) if (f !== "title" && !sdkFields.has(f)) this.problems.push(`${tool} annotation ${f} is not an SDK ToolAnnotations field`);
      if (!ToolAnnotationsSchema.safeParse(a).success) this.problems.push(`${tool} annotations fail the SDK schema`);
      for (const [f, v] of Object.entries(EXPECT[tool]!)) if (a[f] !== v) this.problems.push(`${tool}.${f} is ${String(a[f])}, expected ${v}`);
      if (a.destructiveHint === true && tool !== "knowhow_forget") this.problems.push(`${tool} is marked destructive`);
      if (typeof a.title !== "string") this.problems.push(`${tool} has no annotation title`);
    }
    // The only bulk arguments in the registry are knowhow_forget's all + confirm (no new tool, no pattern, keys or prefix).
    for (const bulk of ["confirm", "all", "pattern", "keys", "prefix"]) {
      for (const t of MEMORY) {
        const allowed = t === "knowhow_forget" && (bulk === "confirm" || bulk === "all");
        if (bulk in (this.schema(t) as z.ZodObject<z.ZodRawShape>).shape && !allowed) this.problems.push(`${t} declares ${bulk}`);
      }
    }
    c.verify(this.problems.length === 0, this.problems.slice(0, 5).join(" | "));
  }
}

lawTest(() => new MemoryToolSchemasLaw());
