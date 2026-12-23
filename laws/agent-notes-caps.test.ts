// lexlegis law: agent-notes volume caps (spec-agent-notes.md R19, R19a, R19b). The REAL RememberNote and ForgetNote
// run over the in-memory NotesWorld (indexed catalog + pending inbox + drain) with an injected manual clock and small
// limits (tenant 5, author 3, inbox 4, count-cache TTL 5000 ms).
// Model: 3 authors x 5 keys; actions remember, forget, drain (pending -> indexed), advance the clock 0-7000 ms.
// Properties, checked on every remember against the world state read just BEFORE the call:
//  - R19: a write to a key the caller already has (indexed or pending) is never rejected by a cap (limit_reached);
//  - R19: a write to a NEW key is accepted only if the true effective tenant count (indexed + pending) was below the
//    tenant cap, plus the bounded overshoot from the 5 s count cache (number of count-raising events -- accepted
//    writes and drains -- inside the last TTL window); the author cap likewise, where the author's effective count is
//    their indexed notes plus their pending new-key upserts [R19a-author];
//  - R19b: pending >= AGENT_NOTES_INBOX_MAX rejects every write with inbox_backlog; an accepted write only happens
//    with pending below it, so pending never exceeds the max through accepted writes;
//  - R19: every limit_reached lists forget_candidates: at most 5, all the caller's own, the caller's oldest indexed
//    keys in oldest-first order.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { DEFAULT_NOTES_LIMITS, type NotesLimits } from "../packages/agent-notes/src/app/config.ts";
import { ForgetNote } from "../packages/agent-notes/src/app/forget-note.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const LIMITS: NotesLimits = { ...DEFAULT_NOTES_LIMITS, tenantCap: 5, authorCap: 3, inboxMax: 4, countCacheTtlMs: 5000 };
const KEYS = ["k0", "k1", "k2", "k3", "k4"];
const id = (a: number, k: number) => `${AUTHORS[a]}/${KEYS[k]}`;

class AgentNotesCapsLaw extends Law {
  w = new NotesWorld();
  now = 0;
  /** times at which a count-raising event happened (accepted write, or a drain that indexed a note) */
  raises: number[] = [];
  problems: string[] = [];
  n = 0;
  remember!: RememberNote;
  forget!: ForgetNote;

  given() {
    this.w = new NotesWorld(); this.now = 0; this.raises = []; this.problems = []; this.n = 0;
    this.remember = new RememberNote({ pusher: this.w, catalog: this.w, inbox: this.w, limits: LIMITS, now: () => this.now });
    this.forget = new ForgetNote({ pusher: this.w, limits: LIMITS });
  }

  async write(a: number, k: number) {
    const sid = id(a, k);
    const label = `remember ${sid}@${this.now}`;
    const w = this.w;
    const pendingBefore = w.pending.size;
    const existing = w.docs.has(sid) || w.pending.has(sid);
    const tenantEff = w.docs.size + pendingBefore;
    const authorEff = [...w.docs.keys()].filter((i) => i.startsWith(`${AUTHORS[a]}/`)).length
      + [...w.pending].filter(([i, e]) => e.type === "upsert" && i.startsWith(`${AUTHORS[a]}/`) && !w.docs.has(i)).length;
    const oldest = [...w.docs].filter(([i]) => i.startsWith(`${AUTHORS[a]}/`)).sort((x, y) => x[1].seq - y[1].seq).slice(0, 5).map(([i]) => i.slice(AUTHORS[a].length + 1));
    const slack = this.raises.filter((t) => t > this.now - LIMITS.countCacheTtlMs).length;

    const r = await this.remember.execute({ tenantId: TENANT, authorUuid: AUTHORS[a], authorDisplayName: "A", key: KEYS[k], payload: { title: `t${this.n++}`, body: "b" } });

    if (!r.ok) {
      if (r.error.kind === "limit_reached") {
        if (existing) this.problems.push(`${label}: existing key rejected by cap ${r.error.code}`);
        if (pendingBefore >= LIMITS.inboxMax) this.problems.push(`${label}: limit_reached while backlogged`);
        if (JSON.stringify(r.error.forgetCandidates) !== JSON.stringify(oldest)) this.problems.push(`${label}: forget_candidates ${JSON.stringify(r.error.forgetCandidates)} != caller's oldest ${JSON.stringify(oldest)}`);
        if (r.error.forgetCandidates.length > 5) this.problems.push(`${label}: more than 5 forget_candidates`);
        for (const c of r.error.forgetCandidates) if (!w.docs.has(`${AUTHORS[a]}/${c}`)) this.problems.push(`${label}: candidate ${c} is not the caller's note`);
      } else if (r.error.kind === "inbox_backlog") {
        if (pendingBefore < LIMITS.inboxMax) this.problems.push(`${label}: inbox_backlog with pending ${pendingBefore} < max`);
      } else this.problems.push(`${label}: unexpected ${r.error.kind}`);
      return;
    }
    if (pendingBefore >= LIMITS.inboxMax) this.problems.push(`${label}: accepted with pending ${pendingBefore} >= inboxMax`);
    if (w.pending.size > LIMITS.inboxMax) this.problems.push(`${label}: pending ${w.pending.size} > inboxMax after accepted write`);
    if (!existing) {
      if (tenantEff >= LIMITS.tenantCap + slack) this.problems.push(`${label}: new key accepted at tenant effective ${tenantEff} (cap ${LIMITS.tenantCap}, overshoot allowance ${slack})`);
      if (authorEff >= LIMITS.authorCap + slack) this.problems.push(`${label}: [R19a-author] new key accepted at author effective ${authorEff} (cap ${LIMITS.authorCap}, overshoot allowance ${slack})`);
    }
    this.raises.push(this.now);
  }

  actions() {
    const who = { a: Gen.int(0, 2), k: Gen.int(0, 4) };
    return [
      action("remember", who, async ({ a, k }) => { await this.write(a, k); }),
      action("forget", who, async ({ a, k }) => {
        const r = await this.forget.execute({ tenantId: TENANT, authorUuid: AUTHORS[a], key: KEYS[k] });
        if (!r.ok) this.problems.push(`forget ${id(a, k)}: ${r.error.kind}`);
      }),
      action("drain", { i: Gen.int(0, 14) }, ({ i }) => {
        const sid = id(Math.floor(i / 5), i % 5);
        const fresh = !this.w.docs.has(sid);
        if (this.w.drain(sid)?.type === "upsert" && fresh) this.raises.push(this.now);
      }),
      action("advance", { ms: Gen.choice([0, 1, 4999, 5000, 7000]) }, ({ ms }) => { this.now += ms; }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}

lawTest(() => new AgentNotesCapsLaw());
