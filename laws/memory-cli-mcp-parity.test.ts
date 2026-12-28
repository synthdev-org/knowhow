// lexlegis law (plan-agent-memory.md Phase 2 law HL6, spec R19): the notes listener (CLI path, a REAL node:http server) and
// MemoryWritePort.remember (MCP path) write the SAME runtime event for the same note. Two NotesWorlds, one per path, each with
// its own real RememberNote/ShareNote; for a generated note (title, body incl. backtick fences, repo, tags, paths) and a generated
// history (write, optional share + drain, rewrite, repeat), the pushed events are deep-equal (title, content, scopes, visibility,
// ownerSubject, stamps modulo the clock), the repeat is the same event, and a rewrite keeps the stored visibility.
import type { AddressInfo } from "node:net";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { createMemoryWritePort } from "../apps/server/src/agent-notes-runtime/memory-write-port.ts";
import { ForgetAllNotes } from "../packages/agent-notes/src/app/forget-all-notes.ts";
import { ForgetNote } from "../packages/agent-notes/src/app/forget-note.ts";
import { GetNote } from "../packages/agent-notes/src/app/get-note.ts";
import { ListNotes } from "../packages/agent-notes/src/app/list-notes.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { ShareNote } from "../packages/agent-notes/src/app/share-note.ts";
import { FailureLimiter } from "../packages/agent-notes/src/adapters/http/failure-limiter.ts";
import { noopNotesMetrics } from "../packages/agent-notes/src/domain/notes-metrics.ts";
import { createNotesServer } from "../packages/agent-notes/src/adapters/http/notes-server.ts";
import { TokenBucketRateLimiter } from "../packages/agent-notes/src/adapters/http/rate-limiter.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const ME = AUTHORS[0]!;
const BODIES = ["plain", "uses ```ts\ncode()\n``` fences", "multi\nline\n\nbody with `ticks` and ---\nrule", "unicode caf\u00e9 \u2603"];
const REPOS = [undefined, "acme/pay", "acme"];
const stats = { compared: 0, rewrites: 0, shared: 0 };

let world = new NotesWorld();
// One listener for the whole file; its use cases push into whichever world is current.
const proxy = {
  push: (t: string, e: never) => world.push(t, e),
  count: (...a: [string, string?]) => world.count(...a),
  countVisible: (...a: [string, string | null, string?]) => world.countVisible(...a),
  exists: (...a: [string, string, string | null]) => world.exists(...a),
  find: (...a: [string, string, string | null]) => world.find(...a),
  readBody: (...a: [string, string, string | null]) => world.readBody(...a),
  list: (...a: [string, never]) => world.list(...a),
  pendingCount: (...a: [string?, string?]) => world.pendingCount(...a),
  statusOf: (...a: [string, string]) => world.statusOf(...a),
  dropUpsertsForAuthor: (...a: [string, string]) => world.dropUpsertsForAuthor(...a),
};
const mk = (clock: () => number) => {
  const base = { pusher: proxy as never, catalog: proxy as never, inbox: proxy as never, now: clock, metrics: noopNotesMetrics };
  return { remember: new RememberNote({ ...base, privateEnabled: true }), share: new ShareNote(base), forget: new ForgetNote({ pusher: proxy as never, catalog: proxy as never }), forgetAll: new ForgetAllNotes({ pusher: proxy as never, pending: proxy as never, catalog: proxy as never, inbox: proxy as never }), getNote: new GetNote({ catalog: proxy as never, inbox: proxy as never }), listNotes: new ListNotes({ catalog: proxy as never }) };
};
let tick = 0;
const useCases = mk(() => 1_000 * ++tick);
const listener = createNotesServer({
  authenticator: { authenticate: async () => ({ ok: true, tenantId: TENANT, authorUuid: ME, displayName: "Ada" }) },
  remember: useCases.remember, forget: useCases.forget, forgetAll: useCases.forgetAll, getNote: useCases.getNote, listNotes: useCases.listNotes,
  credentialLimiter: new TokenBucketRateLimiter({ capacity: 1e9, refillPerSecond: 1e9 }),
  tenantLimiter: new TokenBucketRateLimiter({ capacity: 1e9, refillPerSecond: 1e9 }),
  failureLimiter: new FailureLimiter({ capacity: 10, refillPerSecond: 1 }),
  metrics: noopNotesMetrics,
});
const ready = new Promise<string>((r) => listener.server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(listener.server.address() as AddressInfo).port}`)));
afterAll(async () => {
  await listener.close();
  if (stats.compared > 0) {
    expect(stats.compared).toBeGreaterThan(0);
    expect(stats.rewrites).toBeGreaterThan(0);
    expect(stats.shared).toBeGreaterThan(0);
  }
});

const port = createMemoryWritePort({ useCases: { remember: useCases.remember, forget: useCases.forget, forgetAll: useCases.forgetAll, listNotes: useCases.listNotes, share: useCases.share }, metrics: noopNotesMetrics, logger: { warn: () => undefined, info: () => undefined } });
const caller = { tenantId: TENANT, memberId: ME, displayName: "Ada" };

class MemoryCliMcpParityLaw extends Law {
  problems: string[] = [];

  given() {
    this.problems = [];
  }

  private async put(base: string, key: string, fields: Record<string, unknown>) {
    const res = await fetch(`${base}/v1/notes/${key}`, { method: "PUT", headers: { authorization: "Bearer knk_x", "content-type": "application/json" }, body: JSON.stringify(fields) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }
  /** Runs one history on a world through the CLI path or the MCP path; returns every event pushed. */
  private async run(path: "cli" | "mcp", fields: Record<string, unknown>, key: string, shareBetween: boolean, base: string): Promise<{ events: any[]; kinds: string[] }> {
    world = new NotesWorld();
    tick = 0;
    const events: any[] = [];
    const orig = world.push.bind(world);
    world.push = async (t, e) => (events.push(e), orig(t, e));
    const kinds: string[] = [];
    const write = async () => {
      if (path === "cli") {
        const r = await this.put(base, key, fields);
        kinds.push(`${r.status}:${String(r.json.status)}:${String(r.json.visibility)}`);
      } else {
        const r = await port.remember(caller, { key, fields: fields as never });
        kinds.push(r.ok ? `202:${r.value.status}:${r.value.visibility}` : `err:${r.error.kind}`);
      }
    };
    await write();
    await write(); // repeat: same event, no duplicate row
    world.pending.forEach((_e, id) => world.drain(id));
    if (shareBetween) {
      const r = await useCases.share.execute({ tenantId: TENANT, authorUuid: ME, key, target: "org" });
      kinds.push(r.ok ? r.value.status : r.error.kind);
      world.pending.forEach((_e, id) => world.drain(id));
    }
    await write(); // rewrite keeps stored visibility
    kinds.push(`docs:${world.docs.size}:pending:${world.pending.size}`);
    return { events, kinds };
  }

  /** Bulk forget through the CLI path (DELETE ?confirm=true) or the MCP path: the same deletes, for the caller's own ids only. */
  private async forgetAllVia(path: "cli" | "mcp", own: number, others: number, pendingOwn: number, base: string): Promise<string[]> {
    world = new NotesWorld();
    for (let i = 0; i < own; i++) world.docs.set(`${ME}/k${i}`, { title: `t${i}`, seq: ++world.seq, visibility: "org", content: "c" });
    for (let i = 0; i < others; i++) world.docs.set(`${AUTHORS[1]}/k${i}`, { title: `o${i}`, seq: ++world.seq, visibility: "org", content: "c" });
    for (let i = 0; i < pendingOwn; i++) world.pending.set(`${ME}/p${i}`, { type: "upsert", sourceId: `${ME}/p${i}` } as never);
    const events: string[] = [];
    const orig = world.push.bind(world);
    world.push = async (t, e) => (events.push(`${e.type}:${e.sourceId}`), orig(t, e));
    if (path === "cli") {
      const res = await fetch(`${base}/v1/notes?confirm=true`, { method: "DELETE", headers: { authorization: "Bearer knk_x" } });
      if (res.status !== 202) this.problems.push(`cli forget-all answered ${res.status}`);
    } else {
      const r = await port.forgetAll(caller, { confirm: true });
      if (!r.ok) this.problems.push(`mcp forget-all failed: ${r.error.kind}`);
    }
    if (events.some((e) => !e.startsWith(`delete:${ME}/`))) this.problems.push(`forget-all touched an id outside the caller's namespace: ${events}`);
    if ([...world.pending.keys()].some((id) => id.startsWith(`${ME}/p`))) this.problems.push("forget-all left a pending upsert of the caller");
    return events.sort();
  }

  actions() {
    return [
      action("forget_all", { own: Gen.int(0, 6), others: Gen.int(0, 3), pending: Gen.int(0, 2) }, async ({ own, others, pending }) => {
        const base = await ready;
        const cli = await this.forgetAllVia("cli", own, others, pending, base);
        const mcp = await this.forgetAllVia("mcp", own, others, pending, base);
        if (JSON.stringify(cli) !== JSON.stringify(mcp)) this.problems.push(`forget-all deletes differ: cli=${cli} mcp=${mcp}`);
        if (cli.length !== own) this.problems.push(`forget-all queued ${cli.length} deletes for ${own} own notes`);
      }),
      action("history", { b: Gen.int(0, BODIES.length - 1), r: Gen.int(0, REPOS.length - 1), tags: Gen.int(0, 2), paths: Gen.bool(), share: Gen.bool(), k: Gen.int(0, 2) }, async ({ b, r, tags, paths, share, k }) => {
        const fields: Record<string, unknown> = { title: `Title ${b}${r}`, body: BODIES[b]!, ...(REPOS[r] && { repo: REPOS[r] }), ...(tags && { tags: ["alpha", "beta"].slice(0, tags) }), ...(paths && REPOS[r] && { paths: ["src/a.ts"] }) };
        const key = ["k0", "dir/k1", "k2"][k]!;
        const base = await ready;
        const cli = await this.run("cli", fields, key, share, base);
        const mcp = await this.run("mcp", fields, key, share, base);
        stats.compared++;
        stats.shared += share ? 1 : 0;
        stats.rewrites++;
        const strip = (e: any) => ({ ...e, sharedAt: e.sharedAt === undefined ? undefined : "t" });
        if (JSON.stringify(cli.events.map(strip)) !== JSON.stringify(mcp.events.map(strip))) this.problems.push(`events differ for ${JSON.stringify(fields).slice(0, 80)}: cli=${JSON.stringify(cli.events.map(strip)).slice(0, 200)} mcp=${JSON.stringify(mcp.events.map(strip)).slice(0, 200)}`);
        if (JSON.stringify(cli.kinds) !== JSON.stringify(mcp.kinds)) this.problems.push(`result kinds differ: ${cli.kinds} vs ${mcp.kinds}`);
        // Idempotent by key: the repeat is the identical event, and the first write is accepted as new, the repeat as replaced.
        if (JSON.stringify(cli.events[0]) !== JSON.stringify(cli.events[1])) this.problems.push("repeat remember pushed a different event");
        // A rewrite keeps stored visibility: after share, the last event is org; otherwise private.
        const last = mcp.events.at(-1);
        if (last?.visibility !== (share ? "org" : "private")) this.problems.push(`rewrite changed visibility to ${last?.visibility}`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new MemoryCliMcpParityLaw());
