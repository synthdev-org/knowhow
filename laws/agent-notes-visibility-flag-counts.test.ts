// lexlegis law (stateful property test) (spec-shared-memory.md R5, count_total, flag; HL6, HL9, LL15, LL16): the REAL
// RememberNote over the in-memory NotesWorld, once with AGENT_NOTES_PRIVATE_ENABLED off and once on, under random
// remember / drain actions by three authors.
//  - Flag off (LL16/HL6): every pushed note is `org`; therefore every viewer (each author and `null`) sees the same notes
//    and the same count, i.e. the observable reads equal an all-org world.
//  - Flag on: every pushed note is `private`, never `org`, with the pushing author as owner.
//  - Counts (LL15/HL9): the writer-side count equals the rows indexed; the viewer-scoped count equals the rows that viewer
//    can read (org rows plus their own), and `list` returns exactly that many in total; a null viewer sees org rows only.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { DEFAULT_NOTES_LIMITS } from "../packages/agent-notes/src/app/config.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const KEYS = ["k0", "k1", "k2", "k3"];

abstract class VisibilityFlagCountsLaw extends Law {
  w = new NotesWorld();
  remember!: RememberNote;
  problems: string[] = [];
  n = 0;

  constructor(private readonly privateEnabled: boolean) {
    super();
  }

  given() {
    this.w = new NotesWorld();
    this.problems = [];
    this.n = 0;
    this.remember = new RememberNote({ pusher: this.w, catalog: this.w, inbox: this.w, limits: { ...DEFAULT_NOTES_LIMITS, tenantCap: 1000, authorCap: 1000, inboxMax: 1000 }, privateEnabled: this.privateEnabled });
  }

  actions() {
    return [
      action("remember", { a: Gen.int(0, 2), k: Gen.int(0, 3) }, async ({ a, k }) => {
        const r = await this.remember.execute({ tenantId: TENANT, authorUuid: AUTHORS[a]!, authorDisplayName: "A", key: KEYS[k]!, payload: { title: `t${this.n++}`, body: "b" } });
        if (!r.ok) this.problems.push(`remember rejected: ${r.error.kind}`);
        const ev = this.w.pending.get(`${AUTHORS[a]}/${KEYS[k]}`);
        if (ev?.type === "upsert") {
          const want = this.privateEnabled ? "private" : "org";
          if (ev.visibility !== want) this.problems.push(`flag ${this.privateEnabled ? "on" : "off"} pushed ${ev.visibility}, expected ${want}`);
          if (!ev.ownerSubject?.includes(AUTHORS[a]!)) this.problems.push(`owner ${String(ev.ownerSubject)} is not the pushing author`);
        }
      }),
      action("drain", { a: Gen.int(0, 2), k: Gen.int(0, 3) }, async ({ a, k }) => {
        this.w.drain(`${AUTHORS[a]}/${KEYS[k]}`);
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
    const total = this.w.docs.size;
    c.verify((await this.w.count(TENANT)) === total, "writer count differs from indexed rows");
    for (const viewer of [...AUTHORS, null]) {
      const expected = [...this.w.docs].filter(([id, d]) => d.visibility === "org" || (viewer !== null && id.startsWith(`${viewer}/`))).length;
      const got = await this.w.countVisible(TENANT, viewer);
      c.verify(got === expected, `count_total for ${String(viewer)} is ${got}, expected ${expected}`);
      const listed = await this.w.list(TENANT, { viewer, order: "newest", limit: 1000 });
      c.verify(listed.items.length === expected, `list for ${String(viewer)} returned ${listed.items.length}, expected ${expected}`);
      if (!this.privateEnabled) c.verify(got === total, `flag off: viewer ${String(viewer)} sees ${got} of ${total}`);
      else if (viewer === null) c.verify(got === 0, `flag on: a null viewer sees ${got} private notes`);
    }
  }
}

class VisibilityFlagOffLaw extends VisibilityFlagCountsLaw {
  constructor() {
    super(false);
  }
}
class VisibilityFlagOnLaw extends VisibilityFlagCountsLaw {
  constructor() {
    super(true);
  }
}

lawTest(() => new VisibilityFlagOffLaw());
lawTest(() => new VisibilityFlagOnLaw());
