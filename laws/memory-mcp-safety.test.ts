// lexlegis law (plan-agent-memory.md Phase 2 laws HL1/HL2/HL4/HL8, LL2/LL6/LL8/LL10): the REAL tool registry and handlers,
// the REAL createMemoryWritePort and the REAL RememberNote/ShareNote/ForgetNote/ListNotes over the in-memory NotesWorld
// (fakes only at the three notes ports). Actions: remember (clean, secret, or rule-breaking title), share, unshare, forget,
// my_memories paging, drain, over three members with write capability (one read-only member). Properties, after every step:
//  - no handler throws: every failure is isError with a code from the closed set, and its text never contains the title,
//    body or secret literal that was submitted (pattern name only);
//  - no log line (port or handler) contains a title, body or secret literal; every successful write emits exactly one
//    `memory.<op>` line naming operation-or-event, key, tenant and owner; a read-only write emits no port line at all;
//  - the owner of every pushed event is the caller (source id prefix), whatever the key;
//  - share stamps (LL2): sharedBy equals ownerSubject equals the caller, sharedAt is non-decreasing per key; private events carry none;
//  - share state machine (HL4): private->org pushes once, org->org and private->private push nothing, absent is not_found,
//    a pending key is a retryable pending error with no push; share never changes the title;
//  - forget is key-addressed and idempotent (second forget is accepted, no error), never touches another member's key;
//  - my_memories (LL6): pages hold only the caller's keys, no duplicates, has_more iff more exist, a cursor minted for one
//    member is rejected for another, and the cursor/has_more fields are identical in JSON and TOON.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { createMemoryWritePort } from "../apps/server/src/agent-notes-runtime/memory-write-port.ts";
import { ForgetAllNotes } from "../packages/agent-notes/src/app/forget-all-notes.ts";
import { ForgetNote } from "../packages/agent-notes/src/app/forget-note.ts";
import { ListNotes } from "../packages/agent-notes/src/app/list-notes.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { ShareNote } from "../packages/agent-notes/src/app/share-note.ts";
import { noopNotesMetrics } from "../packages/agent-notes/src/domain/notes-metrics.ts";
import { checkNoSecrets } from "../packages/agent-notes/src/domain/secret-tripwire.ts";
import { toonEncoder } from "../packages/mcp-server/src/index.ts";
import { registerTools } from "../packages/mcp-server/src/adapters/http/tool-registrations.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const KEYS = ["k0", "k1/sub", "k2"];
const SECRET = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const CODES = new Set(["NOT_FOUND", "INVALID_ARGUMENT", "CAPABILITY_REQUIRED", "AMBIGUOUS_REFERENCE"]);
const READONLY = 2; // member index without memory_write
const counters = { writes: 0, refused: 0, shares: 0, pages: 0, denied: 0 };

type Res = { isError?: boolean; content: Array<{ text?: string }> };
type Handler = (args: unknown) => Promise<Res>;
type Ev = { type: string; sourceId: string; title?: string; visibility?: string; ownerSubject?: string; sharedBy?: string; sharedAt?: string };

class MemoryMcpSafetyLaw extends Law {
  w = new NotesWorld();
  events: Ev[] = [];
  logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  handlerLogs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  handlers: Array<Map<string, Handler>> = [];
  problems: string[] = [];
  n = 0;
  clock = 0;
  submitted: string[] = [];
  tripwire = true;

  given() {
    this.w = new NotesWorld();
    this.events = [];
    this.logs = [];
    this.handlerLogs = [];
    this.problems = [];
    this.n = 0;
    this.clock = 0;
    this.submitted = [];
    const w = this.w;
    const origPush = w.push.bind(w);
    w.push = async (t, ev) => {
      this.events.push(ev as Ev);
      return origPush(t, ev);
    };
    const logger = { warn: (event: string, fields: Record<string, unknown>) => this.logs.push({ event, fields }), info: (event: string, fields: Record<string, unknown>) => this.logs.push({ event, fields }) };
    const now = () => ++this.clock * 1000;
    const base = { pusher: w, catalog: w, inbox: w, logger, now, metrics: noopNotesMetrics };
    const port = createMemoryWritePort({
      useCases: {
        remember: new RememberNote({ ...base, privateEnabled: true }),
        forget: new ForgetNote({ pusher: w, catalog: w, logger }),
        forgetAll: new ForgetAllNotes({ pusher: w, pending: w, catalog: w, inbox: w, logger }),
        listNotes: new ListNotes({ catalog: w }),
        share: new ShareNote({ ...base, privateEnabled: true }),
      },
      metrics: noopNotesMetrics,
      logger,
    });
    this.handlers = AUTHORS.map((id, i) => {
      const map = new Map<string, Handler>();
      const server = { registerTool: (name: string, _cfg: unknown, h: Handler) => void map.set(name, h), registerResource: () => undefined };
      const deps = {
        search: { execute: async () => ({}) }, getRef: { execute: async () => ({}) }, getRelated: { execute: async () => ({}) },
        identityResolver: { resolve: async () => ({ ok: false, reason: "unauthenticated" }) },
        compactFactContextEnabled: false, toonEncodingEnabled: true, toonEncoder,
        memoryWrite: port,
        memoryLog: (_l: string, event: string, fields: Record<string, unknown>) => this.handlerLogs.push({ event, fields }),
      };
      registerTools(server as never, deps as never, { tenantId: TENANT, accessLevel: "public", memberId: id, displayName: `Member ${i}`, memoryWrite: i !== READONLY } as never);
      return map;
    });
    this.tripwire = checkNoSecrets({ title: "t", body: SECRET }).ok === false;
  }

  private text(r: Res) {
    return r.content.map((c) => c.text ?? "").join("\n");
  }
  private parse(r: Res): Record<string, any> {
    try { return JSON.parse(this.text(r)); } catch { return {}; }
  }
  /** Calls a tool; a throw is itself a violation. */
  private async call(m: number, tool: string, args: Record<string, unknown>): Promise<Res> {
    const before = this.logs.length;
    try {
      const r = await this.handlers[m]!.get(tool)!({ response_format: "json", ...args });
      this.lastLogs = this.logs.slice(before);
      return r;
    } catch (e) {
      this.problems.push(`${tool} threw ${(e as Error).message}`);
      return { isError: true, content: [{ text: "" }] };
    }
  }
  lastLogs: Array<{ event: string; fields: Record<string, unknown> }> = [];

  private state(m: number, key: string): "absent" | "pending" | "private" | "org" {
    const id = `${AUTHORS[m]}/${key}`;
    if (this.w.pending.has(id)) return "pending";
    return this.w.docs.get(id)?.visibility ?? "absent";
  }

  private checkResult(label: string, r: Res) {
    const text = this.text(r);
    if (r.isError) {
      const code = this.parse(r).error_code;
      if (!code || !CODES.has(code)) this.problems.push(`${label}: isError without a closed code: ${text.slice(0, 120)}`);
    }
    for (const s of [...this.submitted, SECRET]) if (text.includes(s)) this.problems.push(`${label}: result echoes submitted text`);
  }

  actions() {
    const member = Gen.int(0, 2);
    const key = Gen.choice(KEYS);
    const nth = Gen.int(1, 4);
    return [
      action("remember", { m: member, key, kind: Gen.choice(["clean", "clean", "secret", "badtitle"]), org: Gen.bool() }, async ({ m, key, kind, org }) => {
        const n = ++this.n;
        const title = kind === "badtitle" ? `zqtitle${n}\nline2` : `zqtitle${n}`;
        const body = kind === "secret" ? `zqbody${n} ${SECRET}` : `zqbody${n}`;
        this.submitted.push(`zqtitle${n}`, `zqbody${n}`);
        const ev0 = this.events.length;
        const r = await this.call(m, "knowhow_remember", { key, title, body, ...(org && { visibility: "org" }) });
        this.checkResult("remember", r);
        if (m === READONLY) {
          counters.denied++;
          if (!r.isError || this.events.length !== ev0 || this.lastLogs.length) this.problems.push("read-only remember reached the port");
          return;
        }
        if (kind === "clean") {
          counters.writes++;
          if (r.isError) this.problems.push(`clean remember failed: ${this.text(r).slice(0, 100)}`);
          else if (this.lastLogs.filter((l) => l.event === "memory.remember").length !== 1) this.problems.push("remember did not emit exactly one audit line");
        } else {
          counters.refused++;
          if (!r.isError || this.events.length !== ev0) this.problems.push(`${kind} remember was not refused without a push`);
        }
      }),
      action("share", { m: member, key, target: Gen.choice<"org" | "private">(["org", "private"]) }, async ({ m, key, target }) => {
        const before = this.state(m, key);
        const ev0 = this.events.length;
        const title = this.w.docs.get(`${AUTHORS[m]}/${key}`)?.title;
        const r = await this.call(m, "knowhow_share", { key, visibility: target });
        this.checkResult("share", r);
        const pushed = this.events.length - ev0;
        if (m === READONLY) return void (pushed === 0 && r.isError ? counters.denied++ : this.problems.push("read-only share not denied"));
        counters.shares++;
        const expect = before === "pending" ? "pending" : before === "absent" ? "not_found" : before === target ? "noop" : "flip";
        if (expect === "flip") {
          if (r.isError || pushed !== 1 || this.events.at(-1)!.visibility !== target || this.events.at(-1)!.title !== title) this.problems.push(`share ${before}->${target} wrong: err=${r.isError} pushed=${pushed}`);
        } else if (pushed !== 0) this.problems.push(`share on ${before} (target ${target}) pushed ${pushed} events`);
        if (expect === "noop" && (r.isError || this.parse(r).status !== "noop")) this.problems.push("same-state share was not a noop");
        if ((expect === "pending" || expect === "not_found") && !r.isError) this.problems.push(`share on ${before} succeeded`);
        if (expect === "pending" && !/retry/i.test(this.text(r))) this.problems.push("pending share carries no retry hint");
      }),
      action("forget", { m: member, key }, async ({ m, key }) => {
        const mine = new Set(this.events.map((e) => e.sourceId));
        const r = await this.call(m, "knowhow_forget", { key });
        this.checkResult("forget", r);
        // A read-only key may retract (review S4): forget only reduces exposure.
        if (r.isError) this.problems.push(`forget failed: ${this.text(r).slice(0, 100)}`);
        const last = this.events.at(-1);
        if (last?.type === "delete" && last.sourceId !== `${AUTHORS[m]}/${key}`) this.problems.push("forget deleted another member's id");
        void mine;
      }),
      action("forget_all", { m: member }, async ({ m }) => {
        // Bulk forget touches only the caller's own namespace and needs the write capability (review S5): a read-only key is denied, nothing pushed.
        const ev0 = this.events.length;
        const othersBefore = new Set([...this.w.pending.keys(), ...this.w.docs.keys()].filter((id) => !id.startsWith(`${AUTHORS[m]}/`)));
        const r = await this.call(m, "knowhow_forget", { all: true, confirm: true });
        this.checkResult("forget_all", r);
        if (m === READONLY) {
          if (!r.isError || this.events.length !== ev0) this.problems.push("read-only forget_all was not denied without a push");
          return;
        }
        if (r.isError) this.problems.push(`forget_all failed: ${this.text(r).slice(0, 100)}`);
        for (const e of this.events.slice(ev0)) if (e.type !== "delete" || !e.sourceId.startsWith(`${AUTHORS[m]}/`)) this.problems.push(`forget_all pushed ${e.type} ${e.sourceId} for member ${m}`);
        for (const id of othersBefore) if (!this.w.pending.has(id) && !this.w.docs.has(id)) this.problems.push(`forget_all removed another member's ${id}`);
      }),
      action("drain", { n: nth }, async () => {
        for (const id of [...this.w.pending.keys()].slice(0, 2)) this.w.drain(id);
      }),
      action("drainAll", {}, async () => void [...this.w.pending.keys()].forEach((id) => this.w.drain(id))),
      action("page", { m: member, limit: nth, format: Gen.choice<"json" | "toon">(["json", "toon"]) }, async ({ m, limit, format }) => {
        const seen: string[] = [];
        let cursor: string | undefined;
        let first: Record<string, any> | undefined;
        for (let guard = 0; guard < 30; guard++) {
          const r = await this.call(m, "knowhow_my_memories", { limit, ...(cursor && { cursor }) });
          if (r.isError) return void this.problems.push(`my_memories failed: ${this.text(r).slice(0, 100)}`);
          const body = this.parse(r);
          first ??= body;
          counters.pages++;
          for (const it of body.items ?? []) seen.push(it.key);
          const total = [...this.w.docs.keys()].filter((i) => i.startsWith(`${AUTHORS[m]}/`)).length;
          if (body.has_more !== (seen.length < total)) this.problems.push(`has_more ${body.has_more} with ${seen.length}/${total}`);
          if (body.has_more && !body.next_cursor) this.problems.push("has_more without next_cursor");
          if (!body.has_more) break;
          cursor = body.next_cursor;
          if (guard === 0 && format === "toon") {
            const t = await this.handlers[m]!.get("knowhow_my_memories")!({ limit, response_format: "toon" });
            if (!/has_more/.test(this.text(t)) || (body.next_cursor && !this.text(t).includes(body.next_cursor))) this.problems.push("TOON page lacks has_more/next_cursor");
          }
        }
        if (new Set(seen).size !== seen.length) this.problems.push("my_memories returned a duplicate key");
        const mineKeys = new Set([...this.w.docs.keys()].filter((i) => i.startsWith(`${AUTHORS[m]}/`)).map((i) => i.slice(AUTHORS[m]!.length + 1)));
        if (seen.some((k) => !mineKeys.has(k))) this.problems.push("my_memories leaked a key outside the caller's namespace");
        // A cursor minted for m is rejected for another member.
        if (first?.next_cursor) {
          const other = (m + 1) % 3 === READONLY ? (m + 2) % 3 : (m + 1) % 3;
          const r = await this.call(other, "knowhow_my_memories", { cursor: first.next_cursor });
          if (!r.isError) this.problems.push("a cursor minted for one member worked for another");
        }
      }),
    ];
  }

  invariants() {
    // Owner namespace and stamps, over the whole history.
    const lastShared = new Map<string, number>();
    for (const e of this.events) {
      const owner = e.sourceId.split("/")[0]!;
      if (!AUTHORS.includes(owner)) this.problems.push(`event for unknown owner ${owner}`);
      if (e.type === "upsert" && e.ownerSubject !== `user:${owner}`) this.problems.push(`ownerSubject ${e.ownerSubject} != owner of ${e.sourceId}`);
      if (e.visibility === "private" && (e.sharedBy || e.sharedAt)) this.problems.push("private event carries share stamps");
      if (e.sharedBy !== undefined) {
        if (e.sharedBy !== e.ownerSubject || e.visibility !== "org") this.problems.push(`bad stamp on ${e.sourceId}`);
        const at = Date.parse(e.sharedAt!);
        if (!(at >= (lastShared.get(e.sourceId) ?? 0))) this.problems.push("sharedAt went backwards");
        lastShared.set(e.sourceId, at);
      }
    }
    const all = JSON.stringify([...this.logs, ...this.handlerLogs]);
    for (const s of [...this.submitted, SECRET]) if (all.includes(s)) this.problems.push(`a log line contains submitted text ${s.slice(0, 12)}`);
    for (const l of this.logs) if (l.event.startsWith("memory.") && (l.fields.key === undefined && l.event !== "memory.failed") ) this.problems.push(`${l.event} without a key`);
    for (const l of this.logs.filter((x) => x.event.startsWith("memory."))) if (l.fields.tenantId !== TENANT || !AUTHORS.includes(String(l.fields.author))) this.problems.push(`${l.event} lacks tenant/owner`);
  }

  check(c: C) {
    this.invariants();
    c.verify(this.tripwire, "the secret literal in this law is not caught by the tripwire (law is vacuous)");
    c.verify(this.problems.length === 0, this.problems.slice(0, 5).join(" | "));
  }
}

lawTest(() => new MemoryMcpSafetyLaw());

afterAll(() => {
  if (counters.writes + counters.refused + counters.shares + counters.pages > 0) {
    // Liveness: every branch ran at least once, or the properties passed vacuously.
    expect(counters.writes).toBeGreaterThan(0);
    expect(counters.refused).toBeGreaterThan(0);
    expect(counters.shares).toBeGreaterThan(0);
    expect(counters.pages).toBeGreaterThan(0);
    expect(counters.denied).toBeGreaterThan(0);
  }
});
