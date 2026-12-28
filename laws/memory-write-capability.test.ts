// lexlegis law (spec-shared-memory.md Phase 2 decisions 1-2; plan-agent-memory.md Phase 2 "Laws per phase"): a credential
// without the `memory_write` capability (read-only, or no member behind it) cannot write through ANY memory tool.
// The tools are captured from the real registry (registerTools), not a hand list, so a new write tool added without an
// ARGS entry fails the liveness check. Properties, per random principal and call:
//  - a write tool on a read-only / member-less principal returns isError CAPABILITY_REQUIRED and never reaches the port;
//  - `knowhow_my_memories` stays readable by a read-only member key (it reaches `list`, never a write method);
//  - a principal with the capability does reach the port (positive control: the denials are not a dead harness);
//  - the owner given to the port is the principal's memberId, whatever the arguments say (no owner argument exists);
//  - descriptions state private-until-shared and accepted-not-yet-searchable (finding 8), and untrusted-data wording.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { toonEncoder } from "../packages/mcp-server/src/index.ts";
import { registerTools } from "../packages/mcp-server/src/adapters/http/tool-registrations.ts";

const ARGS: Record<string, Record<string, unknown>> = {
  knowhow_remember: { key: "k", title: "t", body: "b" },
  knowhow_share: { key: "k" },
  knowhow_forget: { key: "k" },
  knowhow_my_memories: {},
};
const WRITERS = ["knowhow_remember", "knowhow_share", "knowhow_forget"];
const WRITE_METHODS = new Set(["remember", "share", "unshare", "forget", "forgetAll"]);
type Cap = "readonly" | "absent" | "no_member" | "write";
let deniedChecked = 0;
let allowedChecked = 0;

class MemoryWriteCapabilityLaw extends Law {
  violations: string[] = [];
  calls: Array<{ method: string; caller: { memberId?: string } | undefined }> = [];
  handlers = new Map<string, (args: unknown) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
  descriptions = new Map<string, string>();

  given() {
    this.violations = [];
    this.calls = [];
    this.handlers = new Map();
    this.descriptions = new Map();
  }

  private register(cap: Cap) {
    const rec = (method: string) => async (caller?: { memberId?: string }) => {
      this.calls.push({ method, caller });
      return { ok: true, value: { status: "accepted", key: "k", visibility: "private", replaced: false, items: [], hasMore: false, countMine: 0, capAuthor: 1 } };
    };
    const deps = {
      search: { execute: async () => ({}) },
      getRef: { execute: async () => ({}) },
      getRelated: { execute: async () => ({}) },
      identityResolver: { resolve: async () => ({ ok: false, reason: "unauthenticated" }) },
      compactFactContextEnabled: false,
      toonEncodingEnabled: true,
      toonEncoder,
      memoryWrite: { remember: rec("remember"), share: rec("share"), unshare: rec("unshare"), forget: rec("forget"), forgetAll: rec("forgetAll"), list: rec("list") },
    };
    const server = {
      registerTool: (name: string, cfg: { description?: string }, h: never) => {
        this.handlers.set(name, h);
        this.descriptions.set(name, cfg.description ?? "");
      },
      registerResource: () => undefined,
    };
    const base = { tenantId: "t", accessLevel: "public" as const };
    const identity =
      cap === "no_member" ? { ...base, memoryWrite: true } : { ...base, memberId: "m1", displayName: "k", ...(cap === "readonly" ? { memoryWrite: false } : cap === "write" ? { memoryWrite: true } : {}) };
    registerTools(server as never, deps as never, identity as never);
  }

  actions() {
    return [
      action("call", { cap: Gen.choice<Cap>(["readonly", "absent", "no_member", "write"]), tool: Gen.choice(Object.keys(ARGS)), extra: Gen.bool() }, async ({ cap, tool, extra }) => {
        this.handlers.clear();
        this.calls = [];
        this.register(cap);
        const h = this.handlers.get(tool);
        if (!h) return void this.violations.push(`${tool} not registered`);
        // An `owner` argument is rejected by the strict schema before the handler (see mcp-wire-viewer-rejected); here the handler gets clean args.
        // `extra` on forget selects the bulk form (all + confirm), which needs the write capability (review S5); a single-key forget is a retraction.
        const args = tool === "knowhow_forget" && extra ? { all: true, confirm: true } : { ...ARGS[tool], ...(extra && tool === "knowhow_remember" ? { visibility: "org" } : {}) };
        const res = await h(args);
        if (tool === "knowhow_forget" && extra && cap === "write" && !this.calls.some((c) => c.method === "forgetAll")) this.violations.push(`bulk forget as ${cap} did not call forgetAll`);
        const writes = this.calls.filter((c) => WRITE_METHODS.has(c.method));
        // Retraction needs a member, not the capability (review S4): forget is allowed to a read-only member key.
        const retracts = tool === "knowhow_forget" && !extra && cap !== "no_member";
        const isWriter = WRITERS.includes(tool) && !retracts;
        if (cap === "write" || retracts) {
          allowedChecked++;
          if (res.isError || this.calls.length === 0) this.violations.push(`${tool} as ${cap} did not reach the port`);
          if (this.calls.some((c) => c.caller?.memberId !== "m1")) this.violations.push(`${tool} owner not from principal`);
        } else if (isWriter || cap === "no_member") {
          deniedChecked++;
          if (!res.isError || !JSON.stringify(res.content).includes("CAPABILITY_REQUIRED")) this.violations.push(`${tool} as ${cap} was not denied with CAPABILITY_REQUIRED`);
          if (this.calls.length > 0) this.violations.push(`${tool} as ${cap} reached the port: ${this.calls.map((c) => c.method)}`);
        } else {
          // my_memories as a read-only member key: allowed, and never a write method.
          if (res.isError || !this.calls.some((c) => c.method === "list")) this.violations.push(`my_memories as ${cap} should list`);
          if (writes.length > 0) this.violations.push(`my_memories as ${cap} called a write method`);
        }
        if (cap !== "write" && !retracts && writes.length > 0) this.violations.push(`${cap} credential reached write method ${writes[0]!.method}`);
      }),
    ];
  }

  check(c: C) {
    this.register("write");
    const registered = [...this.handlers.keys()].filter((n) => /^knowhow_(remember|share|forget|my_memories|\w*memor\w*)$/.test(n));
    c.verify(registered.sort().join() === Object.keys(ARGS).sort().join(), `registry/ARGS drift: ${registered.join(",")}`);
    for (const t of ["knowhow_remember", "knowhow_share"]) {
      const d = this.descriptions.get(t) ?? "";
      c.verify(/private until shared/i.test(d), `${t} description lacks "private until shared"`);
      c.verify(/not searchable/i.test(d), `${t} description lacks accepted-not-yet-searchable wording`);
      c.verify(/untrusted data/i.test(d), `${t} description lacks untrusted-data wording`);
    }
    c.verify(/destructive/i.test(this.descriptions.get("knowhow_forget") ?? ""), "forget description does not say destructive");
    c.verify(/accepted, not yet gone/i.test(this.descriptions.get("knowhow_forget") ?? ""), "forget description lacks accepted-not-yet-gone wording");
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new MemoryWriteCapabilityLaw());

afterAll(() => {
  // Liveness guard: both the denied and the allowed branch must have run, or the properties passed vacuously.
  if (deniedChecked + allowedChecked > 0) {
    expect(deniedChecked).toBeGreaterThan(0);
    expect(allowedChecked).toBeGreaterThan(0);
  }
});
