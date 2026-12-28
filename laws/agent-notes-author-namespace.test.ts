// lexlegis law: agent-notes author namespacing (spec-agent-notes.md R5, R8, R16, D12). The REAL RememberNote,
// ForgetNote, GetNote and ListNotes run over the in-memory NotesWorld (pusher + pending inbox + indexed catalog),
// with a drain action that applies pending rows. A reference model {author/key -> latest title} is updated only by
// the acting author's own (author, key).
// Model: 3 authors x 3 keys; actions remember (optionally disputing another author's indexed note, or a missing one),
// forget, drain, and re-driving the previous call.
// Properties, after every step:
//  - the world's effective state (indexed overlaid with pending) equals the model: a forget removes only the
//    caller's own note, a write (dispute writes included) changes only the caller's own (author, key);
//  - every runtime event emitted by an action targets `<caller>/<key>` -- never another author's id;
//  - repeating the same call yields the same result kind and the same state (idempotent);
//  - two authors on one key never collide: both notes coexist with their own titles;
//  - ShareNote (share / unshare, key-addressed) touches only the caller's own (author, key): pending refuses, an absent note is
//    not_found, the current visibility is a noop, a flip emits exactly one upsert for `<caller>/<key>` with the target
//    visibility and the same title, and re-running after the inbox drains is a noop (idempotent);
//  - GetNote(author, key) never reports another author's note; ListNotes `mine` holds only the caller's ids and
//    `team` equals the indexed set.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { ForgetNote } from "../packages/agent-notes/src/app/forget-note.ts";
import { GetNote } from "../packages/agent-notes/src/app/get-note.ts";
import { ListNotes } from "../packages/agent-notes/src/app/list-notes.ts";
import { ShareNote } from "../packages/agent-notes/src/app/share-note.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const KEYS = ["k0", "k1/sub", "k2"];
let sharesFlipped = 0;
let runsSeen = 0;
const id = (a: number, k: number) => `${AUTHORS[a]}/${KEYS[k]}`;

class AgentNotesAuthorNamespaceLaw extends Law {
  w = new NotesWorld();
  model = new Map<string, string>();
  problems: string[] = [];
  n = 0;
  remember = new RememberNote({ pusher: this.w, catalog: this.w, inbox: this.w });
  forget = new ForgetNote({ pusher: this.w });
  get = new GetNote({ catalog: this.w, inbox: this.w });
  list = new ListNotes({ catalog: this.w });
  share = new ShareNote({ pusher: this.w, catalog: this.w, inbox: this.w, privateEnabled: true });

  given() {
    this.w = new NotesWorld(); this.model = new Map(); this.problems = []; this.n = 0;
    this.remember = new RememberNote({ pusher: this.w, catalog: this.w, inbox: this.w });
    this.forget = new ForgetNote({ pusher: this.w });
    this.get = new GetNote({ catalog: this.w, inbox: this.w });
    this.list = new ListNotes({ catalog: this.w });
    this.share = new ShareNote({ pusher: this.w, catalog: this.w, inbox: this.w, privateEnabled: true });
  }

  snapshot() { return JSON.stringify([...this.w.effective()].sort()); }

  /** Runs `call` twice; checks events + idempotence. `mine` = the only id allowed to change. */
  async twice(label: string, mine: string, call: () => Promise<string>) {
    const ev0 = this.w.pushedIds.length;
    const before = this.w.effective();
    const r1 = await call();
    const after1 = this.snapshot();
    const r2 = await call();
    if (this.snapshot() !== after1) this.problems.push(`${label}: repeat changed state`);
    if (r1 !== r2) this.problems.push(`${label}: repeat result ${r1} then ${r2}`);
    for (const pid of this.w.pushedIds.slice(ev0)) if (pid !== mine) this.problems.push(`${label}: event for ${pid}, expected only ${mine}`);
    for (const [other, title] of before) if (other !== mine && this.w.effective().get(other) !== title) this.problems.push(`${label}: touched ${other}`);
    return r1;
  }

  actions() {
    const who = { a: Gen.int(0, 2), k: Gen.int(0, 2) };
    return [
      action("remember", { ...who, dispute: Gen.int(0, 2) }, async ({ a, k, dispute }) => {
        const title = `t${this.n++}`;
        const indexedOthers = [...this.w.docs].filter(([i, d]) => !i.startsWith(`${AUTHORS[a]}/`) && d.visibility === "org").map(([i]) => i); // a private note of another author is not disputable (invisible)
        // 0 none, 1 an existing indexed note of someone else (if any), 2 a ref that does not exist
        const ref = dispute === 1 && indexedOthers.length ? indexedOthers[0] : dispute === 2 ? `${AUTHORS[(a + 1) % 3]}/missing` : undefined;
        const payload = { title, body: "body", ...(ref && { disputes: [ref] }) };
        const res = await this.twice(`remember ${id(a, k)}`, id(a, k), async () => {
          const r = await this.remember.execute({ tenantId: TENANT, authorUuid: AUTHORS[a], authorDisplayName: `Author ${a}`, key: KEYS[k], payload });
          return r.ok ? "ok" : r.error.kind;
        });
        const expectOk = dispute !== 2;
        if ((res === "ok") !== expectOk) this.problems.push(`remember ${id(a, k)}: ${res}`);
        if (res === "ok") this.model.set(id(a, k), title);
      }),
      action("forget", who, async ({ a, k }) => {
        const res = await this.twice(`forget ${id(a, k)}`, id(a, k), async () => {
          const r = await this.forget.execute({ tenantId: TENANT, authorUuid: AUTHORS[a], key: KEYS[k] });
          return r.ok ? "ok" : r.error.kind;
        });
        if (res !== "ok") this.problems.push(`forget ${id(a, k)}: ${res}`);
        this.model.delete(id(a, k));
      }),
      action("share", { ...who, to: Gen.choice(["org", "private"] as const) }, async ({ a, k, to }) => {
        const mine = id(a, k);
        const run = async () => {
          const r = await this.share.execute({ tenantId: TENANT, authorUuid: AUTHORS[a], key: KEYS[k], target: to });
          return r.ok ? r.value.status : r.error.kind;
        };
        const ev0 = this.w.pushedIds.length;
        const before = this.w.effective();
        const doc = this.w.docs.get(mine);
        const want = this.w.pending.has(mine) ? "pending" : !doc ? "not_found" : doc.visibility === to ? "noop" : "accepted";
        const got = await run();
        if (got !== want) this.problems.push(`share ${mine}: ${got}, expected ${want}`);
        const evs = this.w.pushedIds.slice(ev0);
        if (evs.length !== (want === "accepted" ? 1 : 0) || evs.some((p) => p !== mine)) this.problems.push(`share ${mine}: events ${evs.join(",")}`);
        const ev = this.w.pending.get(mine);
        if (want === "accepted" && (ev?.type !== "upsert" || ev.visibility !== to || ev.title !== doc!.title)) this.problems.push(`share ${mine}: wrong re-push`);
        for (const [other, title] of before) if (this.w.effective().get(other) !== title) this.problems.push(`share ${mine}: changed ${other}`);
        if (want === "accepted") {
          sharesFlipped++;
          this.w.drain(mine);
          const again = await run();
          if (again !== "noop" || this.w.pushedIds.length !== ev0 + 1) this.problems.push(`share ${mine}: repeat ${again}`);
        }
      }),
      action("drain", { i: Gen.int(0, 8) }, ({ i }) => { this.w.drain(id(Math.floor(i / 3), i % 3)); }),
    ];
  }

  async check(c: C) {
    const eff = this.w.effective();
    if (JSON.stringify([...eff].sort()) !== JSON.stringify([...this.model].sort())) {
      this.problems.push(`state ${JSON.stringify([...eff])} != model ${JSON.stringify([...this.model])}`);
    }
    for (let a = 0; a < 3; a++) {
      for (let k = 0; k < 3; k++) {
        const r = await this.get.execute({ tenantId: TENANT, authorUuid: AUTHORS[a], key: KEYS[k] });
        const state = r.ok ? r.value.state : r.error.kind;
        const want = this.w.pending.has(id(a, k)) ? "pending" : this.w.docs.has(id(a, k)) ? "indexed" : "absent";
        if (state !== want) this.problems.push(`get ${id(a, k)}: ${state}, expected ${want}`);
        if (r.ok && r.value.state === "indexed" && r.value.title !== this.w.docs.get(id(a, k))!.title) this.problems.push(`get ${id(a, k)}: another note's title`);
      }
      const mine = await this.list.execute({ tenantId: TENANT, authorUuid: AUTHORS[a], scope: "mine", limit: 100 });
      if (!mine.ok || mine.value.items.some((i) => !i.id.startsWith(`${AUTHORS[a]}/`))) this.problems.push(`list mine ${a}: foreign item`);
    }
    // Team list = what the viewer may read: org notes plus its own private ones (visibility is the share state machine's output).
    const team = await this.list.execute({ tenantId: TENANT, authorUuid: AUTHORS[0], scope: "team", limit: 100 });
    const readable = [...this.w.docs].filter(([i, d]) => d.visibility === "org" || i.startsWith(`${AUTHORS[0]}/`)).map(([i]) => i).sort();
    if (!team.ok || JSON.stringify(team.value.items.map((i) => i.id).sort()) !== JSON.stringify(readable)) this.problems.push("list team != readable indexed set");
    runsSeen++;
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}

lawTest(() => new AgentNotesAuthorNamespaceLaw());

afterAll(() => {
  // Liveness guard: some run must have flipped a visibility, or the share properties passed vacuously. Skipped under a --law filter.
  if (runsSeen > 0) expect(sharesFlipped).toBeGreaterThan(0);
});
