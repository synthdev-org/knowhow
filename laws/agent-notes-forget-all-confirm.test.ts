// lexlegis law (plan-agent-memory.md Phase 3, HL3-3 confirm gate): on every transport a bulk forget queues nothing unless confirm
// is the literal boolean `true` (REST: the literal query value `true`). Missing, false, "true", 1, "yes" and friends change no
// state; per-note forget never widens to "all". Transports driven: the use case, the REAL notes listener (REST, which the TS and
// Python clients call), the MCP forget tool handler and the CLI argument parser. The two clients take no confirm argument and
// hardcode `confirm=true` in the request; a source scan pins that (they cannot be asked to forget-all by accident).
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { FailureLimiter } from "../packages/agent-notes/src/adapters/http/failure-limiter.ts";
import { createNotesServer } from "../packages/agent-notes/src/adapters/http/notes-server.ts";
import { TokenBucketRateLimiter } from "../packages/agent-notes/src/adapters/http/rate-limiter.ts";
import { ForgetAllNotes } from "../packages/agent-notes/src/app/forget-all-notes.ts";
import { ForgetNote } from "../packages/agent-notes/src/app/forget-note.ts";
import { noopNotesMetrics } from "../packages/agent-notes/src/domain/notes-metrics.ts";
import { parseNotesCommand } from "../packages/knowhow-axi/src/app/notes-args.ts";
import { handleForgetTool } from "../packages/mcp-server/src/app/memory-tools.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const ME = AUTHORS[0]!;
const NOT_TRUE: unknown[] = [false, "true", "TRUE", 1, "yes", "all", undefined, null, "", 0, {}, [true]];
const QUERY_NOT_TRUE = ["false", "1", "yes", "TRUE", "True", "", "all", "true ", " true", "truee"];
const live = { confirmed: 0, refused: 0 };

let world = new NotesWorld();
const proxy = {
  push: (t: string, e: never) => world.push(t, e),
  list: (...a: [string, never]) => world.list(...a),
  find: (...a: [string, string, string | null]) => world.find(...a),
  exists: (...a: [string, string, string | null]) => world.exists(...a),
  pendingCount: (...a: [string?, string?]) => world.pendingCount(...a),
  statusOf: (...a: [string, string]) => world.statusOf(...a),
  dropUpsertsForAuthor: (...a: [string, string]) => world.dropUpsertsForAuthor(...a),
};
const forgetAll = new ForgetAllNotes({ pusher: proxy as never, pending: proxy as never, catalog: proxy as never, inbox: proxy as never });
const listener = createNotesServer({
  authenticator: { authenticate: async () => ({ ok: true, tenantId: TENANT, authorUuid: ME, displayName: "Ada" }) },
  remember: {} as never, forget: new ForgetNote({ pusher: proxy as never, catalog: proxy as never }), forgetAll, getNote: {} as never, listNotes: {} as never,
  credentialLimiter: new TokenBucketRateLimiter({ capacity: 1e9, refillPerSecond: 1e9 }),
  tenantLimiter: new TokenBucketRateLimiter({ capacity: 1e9, refillPerSecond: 1e9 }),
  failureLimiter: new FailureLimiter({ capacity: 10, refillPerSecond: 1 }),
  metrics: noopNotesMetrics,
});
const ready = new Promise<string>((r) => listener.server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(listener.server.address() as AddressInfo).port}`)));
afterAll(async () => {
  await listener.close();
  if (live.confirmed + live.refused > 0) {
    expect(live.confirmed).toBeGreaterThan(0);
    expect(live.refused).toBeGreaterThan(0);
  }
});

const identity = { tenantId: TENANT, memberId: ME, displayName: "Ada", memoryWrite: true } as never;

class ForgetAllConfirmLaw extends Law {
  problems: string[] = [];

  given() {
    this.problems = [];
    world = new NotesWorld();
    for (let i = 0; i < 3; i++) world.docs.set(`${ME}/k${i}`, { title: "t", seq: ++world.seq, visibility: "private", content: "c" });
    world.pending.set(`${ME}/p`, { type: "upsert", sourceId: `${ME}/p` } as never);
  }

  private snapshot() {
    return JSON.stringify([[...world.docs.keys()], [...world.pending.keys()], world.pushedIds]);
  }

  actions() {
    return [
      action("use_case", { i: Gen.int(0, NOT_TRUE.length - 1) }, async ({ i }) => {
        const before = this.snapshot();
        const r = await forgetAll.execute({ tenantId: TENANT, authorUuid: ME, confirm: NOT_TRUE[i] });
        live.refused++;
        if (r.ok || this.snapshot() !== before) this.problems.push(`use case acted on confirm=${JSON.stringify(NOT_TRUE[i])}`);
      }),
      action("rest", { i: Gen.int(0, QUERY_NOT_TRUE.length), body: Gen.bool() }, async ({ i, body }) => {
        const base = await ready;
        const q = i === QUERY_NOT_TRUE.length ? "" : `?confirm=${encodeURIComponent(QUERY_NOT_TRUE[i]!)}`;
        const before = this.snapshot();
        // A body naming another tenant or member must change nothing: identity comes from the credential.
        const init = { method: "DELETE", headers: { authorization: "Bearer knk_x", "content-type": "application/json" }, ...(body && { body: JSON.stringify({ confirm: true, tenantId: "other", authorUuid: AUTHORS[1] }) }) };
        const res = await fetch(`${base}/v1/notes${q}`, init);
        live.refused++;
        if (res.status < 400 || this.snapshot() !== before) this.problems.push(`REST ${q || "(no confirm)"} answered ${res.status} / changed state`);
      }),
      action("rest_confirmed", {}, async () => {
        const base = await ready;
        const res = await fetch(`${base}/v1/notes?confirm=true`, { method: "DELETE", headers: { authorization: "Bearer knk_x" } });
        live.confirmed++;
        if (res.status !== 202) this.problems.push(`REST confirm=true answered ${res.status}`);
        if (world.pushedIds.some((id) => !id.startsWith(`${ME}/`))) this.problems.push("REST forget-all pushed an id outside the caller's namespace");
      }),
      action("mcp", { all: Gen.int(0, NOT_TRUE.length), confirm: Gen.int(0, NOT_TRUE.length), key: Gen.bool() }, async ({ all, confirm, key }) => {
        const calls: string[] = [];
        const memoryWrite = {
          forgetAll: async () => (calls.push("all"), { ok: true, value: { status: "accepted", requested: 0, pendingDropped: 0 } }),
          forget: async (_c: unknown, i: { key: string }) => (calls.push(`one:${i.key}`), { ok: true, value: { status: "accepted", key: i.key, visibility: "private" } }),
        };
        const input = { ...(key && { key: "k0" }), ...(all < NOT_TRUE.length ? { all: NOT_TRUE[all] } : { all: true }), ...(confirm < NOT_TRUE.length ? { confirm: NOT_TRUE[confirm] } : { confirm: true }) };
        const wideOk = input.all === true && input.confirm === true && !key;
        try { await handleForgetTool(input as never, identity, { memoryWrite } as never); } catch { /* typed tool error: expected for refused shapes */ }
        if (calls.includes("all") !== wideOk) this.problems.push(`MCP forget ${JSON.stringify(input)} -> calls ${calls}`);
        if (key && calls.includes("all")) this.problems.push("MCP per-note forget widened to all");
        if (!wideOk && calls.length > 1) this.problems.push(`MCP made ${calls.length} calls`);
      }),
      action("cli", { argv: Gen.int(0, 7) }, async ({ argv }) => {
        const cases: Array<[string[], "all" | "key" | "error"]> = [
          [["--all"], "error"], [["--all", "--confirm"], "all"], [["--confirm"], "error"], [["k"], "key"],
          [["k", "--all", "--confirm"], "error"], [["k", "--confirm"], "error"], [["--all", "--confirm=yes"], "error"], [[], "error"],
        ];
        const [args, want] = cases[argv]!;
        let got: string;
        try {
          const r = parseNotesCommand("forget", args);
          got = r.kind !== "command" ? "error" : (r.value.args as { all?: true }).all ? "all" : "key";
        } catch { got = "error"; }
        if (got !== want) this.problems.push(`CLI forget ${args.join(" ")} parsed as ${got}, want ${want}`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
    // Liveness: the surviving state is untouched unless the confirmed action ran in this history.
  }
}

lawTest(() => new ForgetAllConfirmLaw());

// The clients cannot send an unconfirmed forget-all: no confirm parameter, the literal is hardcoded.
const ROOT = join(import.meta.dirname, "..");
const tsClient = readFileSync(join(ROOT, "packages/client/src/client.ts"), "utf8");
const pyClient = readFileSync(join(ROOT, "packages/client-py/src/knowhow/client.py"), "utf8");
class ClientConfirmScanLaw extends Law {
  given() {}
  actions() { return [action("scan", {}, async () => {})]; }
  check(c: C) {
    c.verify(/forgetAll\(opts\)/.test(tsClient) && /query: \{ confirm: "true" \}/.test(tsClient), "TS client forgetAll must take no confirm argument and send confirm=true");
    c.verify(/def _f_forget_all\(self\)/.test(pyClient) && /query=\{"confirm": "true"\}/.test(pyClient), "Python client forget_all must take no confirm argument and send confirm=true");
  }
}
lawTest(() => new ClientConfirmScanLaw());
