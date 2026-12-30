// lexlegis law: share / unshare / forget / remember ordering through the REAL connectors/runtime use cases
// (spec-shared-memory.md Phase 2 decisions 6-8; ShareNote re-pushes the stored body with a new visibility). Same harness as
// agent-notes-delivery-and-forget (laws/support/agent-notes-inbox-harness.ts, visibility validator registered).
// Random remember / share / unshare / forget / replay / tick steps. Properties, once the inbox is drained:
//   1. last write wins by sequence per key: the indexed (tag, visibility) is the last pushed one; a forget leaves no document;
//   2. a share or unshare of a key with a write still in the inbox is refused by the use case (pending), so the model skips it;
//   3. replaying the last event of a key is a no-op (same document, same visibility, no resurrection after forget is NOT
//      asserted: a replay of an upsert after a forget is a new write and wins by sequence, which the model tracks);
//   4. LIFECYCLE (Phase 3, plan LL3/HL3): expiry sweep, forget-all and the member-removal purge (privateOnly) run the REAL
//      ExpireStaleNotes / ForgetAllNotes + RuntimeNotePusher over the same inbox. Forget-all drops the author's pending upserts and
//      forgets every key (last write wins afterwards); the purge drops pending PRIVATE upserts and forgets indexed PRIVATE keys with no other row waiting; the sweep
//      forgets only marked-expired indexed keys with nothing waiting; another author's note is never touched by any of them;
//   5. liveness: every key whose last op was a write is indexed after the drain, and across the run some shares were delivered.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { pushRowSourceId } from "../packages/connectors/runtime/src/domain/push-inbox-store.ts";
import { ExpireStaleNotes } from "../packages/agent-notes/src/app/expire-stale-notes.ts";
import { ForgetAllNotes } from "../packages/agent-notes/src/app/forget-all-notes.ts";
import {
  AGENT_NOTES_CONTAINER_REF as REF,
  AGENT_NOTES_SOURCE as SRC,
  AgentNotesHarness,
  KEYS,
  TENANT,
  deleteEvent,
  upsertEvent,
} from "./support/agent-notes-inbox-harness.ts";

const AUTHOR = "11111111-1111-4111-8111-111111111111";
const OWNER = `user:${AUTHOR}`;
const OTHER = "22222222-2222-4222-8222-222222222222";
const BYSTANDER = `${OTHER}/k9`;
/** Note ids are `<authorUuid>/<key>`, as the real catalog and the forget-all prefix drop assume. */
const sid = (key: string): string => `${AUTHOR}/${key}`;
const HOUR = 3_600_000;
type Vis = "private" | "org" | "group";
const GROUP = "aaaaaaaa-0000-4000-8000-000000000001"; // every owner is a member (the harness registers the real group-aware source)
type State = { tag: string; visibility: Vis } | null;

let sharesDelivered = 0;
let groupDelivered = 0;
let runsChecked = 0;
const lifecycle = { expire: 0, forgetAll: 0, removal: 0, pendingDropped: 0, bystanderChecked: 0 };

class AgentNotesShareForgetOrderingLaw extends Law {
  h!: AgentNotesHarness;
  n = 0;
  model = new Map<string, State>();
  last = new Map<string, { tag: string; visibility: Vis } | "forget">();
  bystander: string | undefined;

  given() {
    this.bystander = undefined;
    this.h = new AgentNotesHarness(true, true);
    this.n = 0;
    this.model = new Map();
    this.last = new Map();
  }
  override runs() {
    return 150;
  }
  override maxActions() {
    return 40;
  }

  private push = async (key: string, tag: string, visibility: Vis) => {
    await this.h.ingestSourced.execute(TENANT, SRC, REF, upsertEvent(sid(key), tag), { scopes: ["note:_"], visibility, ownerSubject: OWNER, ...(visibility === "group" && { groupId: GROUP }) });
    this.last.set(key, { tag, visibility });
  };
  private hasRow = (key: string) => this.h.rowsFor(REF, sid(key)).length > 0;

  actions() {
    const key = Gen.choice([...KEYS]);
    const vis = Gen.choice<Vis>(["private", "org", "group"]);
    return [
      action("remember", { key, vis }, ({ key, vis }) => this.push(key, `t${this.n++}`, vis)),
      // ShareNote/unshare: refused (pending) while a row waits, not_found when absent, noop when already there, else re-push the same tag.
      action("flip", { key, to: vis }, async ({ key, to }) => {
        if (this.hasRow(key)) return;
        const cur = this.h.docs.get(this.h.qualified(REF, sid(key)));
        const state = this.visibilityOf(key);
        if (cur === undefined || state === null || state === to) return;
        await this.push(key, cur, to);
      }),
      action("forget", { key }, async ({ key }) => {
        await this.h.ingestSourced.execute(TENANT, SRC, REF, deleteEvent(sid(key)));
        this.last.set(key, "forget");
      }),
      // Replaying the last upsert or delete of a key leaves the converged state unchanged.
      action("replay", { key }, async ({ key }) => {
        const op = this.last.get(key);
        if (op === undefined) return;
        if (op === "forget") await this.h.ingestSourced.execute(TENANT, SRC, REF, deleteEvent(sid(key)));
        else await this.push(key, op.tag, op.visibility);
      }),
      action("bystander", {}, async () => {
        const tag = `by${this.n++}`;
        await this.h.ingestSourced.execute(TENANT, SRC, REF, upsertEvent(BYSTANDER, tag), { scopes: ["note:_"], visibility: "private", ownerSubject: `user:${OTHER}` });
        this.bystander = tag;
      }),
      // forget-all: pending upserts of the caller are dropped and every indexed note is queued for delete; last write wins afterwards.
      // `race`: a write is still waiting in the inbox when the lifecycle call starts (check() drains between steps, so it is made here).
      action("forgetAll", { race: Gen.bool(), key: Gen.choice([...KEYS]), vis }, async ({ race, key, vis }) => {
        if (race) await this.push(key, `t${this.n++}`, vis);
        const r = await new ForgetAllNotes(this.h.lifecyclePorts()).execute({ tenantId: TENANT, authorUuid: AUTHOR, confirm: true });
        if (!r.ok || r.value.remaining) throw new Error("forget-all did not complete");
        lifecycle.forgetAll++;
        lifecycle.pendingDropped += r.value.pendingDropped;
        for (const key of KEYS) if (this.last.has(key)) this.last.set(key, "forget");
        // Immediately: no upsert of the caller waits any more (the drop is one call, not a later race).
        if (this.h.rowsFor(REF).some((x) => x.event.type === "upsert" && pushRowSourceId(x).startsWith(`${AUTHOR}/`))) throw new Error("forget-all left a pending upsert of the caller");
      }),
      // Member removal (review S1/F1): pending PRIVATE upserts are dropped, then every indexed private key with nothing else waiting is
      // forgotten. A pending ORG upsert stays and wins. A dropped private upsert reverts the key to its indexed document (if any).
      action("removal", { race: Gen.bool(), key: Gen.choice([...KEYS]), vis }, async ({ race, key, vis }) => {
        if (race) await this.push(key, `t${this.n++}`, vis);
        const plan = KEYS.map((k) => {
          const l = this.last.get(k);
          const pendingPrivate = l !== undefined && l !== "forget" && l.visibility === "private" && this.h.rowsFor(REF, sid(k)).some((x) => x.event.type === "upsert");
          return { k, pendingPrivate, tag: this.h.docs.get(this.h.qualified(REF, sid(k))), vis: this.visibilityOf(k), purge: !pendingPrivate && this.indexedPrivate(k, true) };
        });
        const r = await new ForgetAllNotes(this.h.lifecyclePorts()).execute({ tenantId: TENANT, authorUuid: AUTHOR, confirm: true, privateOnly: true });
        if (!r.ok || r.value.remaining) throw new Error("removal purge did not complete");
        lifecycle.removal++;
        for (const p of plan) {
          if (p.purge) this.last.set(p.k, "forget");
          else if (p.pendingPrivate) this.last.set(p.k, p.tag === undefined || p.vis === "private" ? "forget" : { tag: p.tag, visibility: p.vis ?? "org" });
        }
      }),
      // Expiry sweep over a random subset marked expired; the bystander is never marked.
      action("expire", { marked: Gen.choice([...KEYS]), race: Gen.bool(), vis }, async ({ marked, race, vis }) => {
        if (race) await this.push(marked, `t${this.n++}`, vis);
        this.h.expired.add(this.h.qualified(REF, sid(marked)));
        const mustForget = this.indexedPrivate(marked, false);
        const r = await new ExpireStaleNotes(this.h.lifecyclePorts()).execute({ tenantId: TENANT, now: "2100-01-01T00:00:00Z", batch: 100 });
        this.h.expired.clear();
        if (r.outcome !== "ok") throw new Error(`expiry outcome ${r.outcome}`);
        lifecycle.expire++;
        if (mustForget) this.last.set(marked, "forget");
      }),
      action("tick", {}, async () => {
        await this.h.tick();
      }),
      action("advance", {}, async () => this.h.advance(HOUR)),
    ];
  }

  /** Visibility of the last delivered document for a key, from the harness's applied log. */
  /** Indexed with nothing waiting (the use cases skip a key that has a row in the inbox); `privateOnly` also requires private. */
  private indexedPrivate(key: string, privateOnly: boolean): boolean {
    return this.h.docs.has(this.h.qualified(REF, sid(key))) && !this.hasRow(key) && (!privateOnly || this.visibilityOf(key) === "private");
  }

  private visibilityOf(key: string): Vis | null {
    const a = [...this.h.applied].reverse().find((x) => x.containerRef === REF && x.sourceId === sid(key));
    return (a?.visibility as Vis | undefined) ?? null;
  }

  async check(c: C) {
    const h = this.h;
    for (let i = 0; i < 80 && h.rowsFor(REF).some((r) => !h.isParked(r)); i++) {
      h.advance(HOUR);
      await h.tick();
    }
    for (const key of KEYS) {
      const op = this.last.get(key);
      const q = h.qualified(REF, sid(key));
      if (op === undefined) continue;
      if (op === "forget") {
        c.verify(!h.docs.has(q), `forgotten ${key} still has a document`);
        c.verify(!h.rowsFor(REF, sid(key)).some((r) => r.event.type === "upsert"), `forgotten ${key} left an upsert row`);
        continue;
      }
      c.verify(h.docs.get(q) === op.tag, `last write wins: ${key} holds ${h.docs.get(q)}, expected ${op.tag}`);
      c.verify(this.visibilityOf(key) === op.visibility, `${key} indexed as ${this.visibilityOf(key)}, expected ${op.visibility}`);
    }
    if (this.bystander !== undefined) {
      lifecycle.bystanderChecked++;
      c.verify(h.docs.get(h.qualified(REF, BYSTANDER)) === this.bystander, `another author's note was touched by a lifecycle path: holds ${h.docs.get(h.qualified(REF, BYSTANDER))}, expected ${this.bystander}`);
    }
    runsChecked++;
    sharesDelivered += h.applied.filter((a) => a.visibility === "org").length;
    groupDelivered += h.applied.filter((a) => a.visibility === "group" && a.groupId === GROUP).length;
    // A group document is never delivered without its group id, and a non-group one never carries one.
    c.verify(h.applied.every((a) => (a.visibility === "group") === (a.groupId !== undefined)), "a delivered document's group id does not match its visibility");
  }
}

lawTest(() => new AgentNotesShareForgetOrderingLaw());

afterAll(() => {
  // Liveness guard: a harness that never delivers an org document would let every property above pass vacuously.
  // Skipped when a --law filter kept this law from running at all.
  if (runsChecked > 0) {
    expect(sharesDelivered).toBeGreaterThan(0);
    expect(groupDelivered).toBeGreaterThan(0);
    // Each lifecycle path ran, a pending upsert was dropped by forget-all, and the bystander assertion was exercised.
    expect(lifecycle.expire).toBeGreaterThan(0);
    expect(lifecycle.forgetAll).toBeGreaterThan(0);
    expect(lifecycle.removal).toBeGreaterThan(0);
    expect(lifecycle.pendingDropped).toBeGreaterThan(0);
    expect(lifecycle.bystanderChecked).toBeGreaterThan(0);
  }
});
