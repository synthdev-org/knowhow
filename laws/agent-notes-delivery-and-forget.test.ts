// lexlegis law: agent-notes delivery, forget and retention through the REAL connectors/runtime use cases
// (spec-agent-notes.md R10-R12, R20c, R22, D3; plan-agent-notes.md). IngestSourcedPushEvent + IngestPushEvent + DeliverPushEvents
// (+ withAgentNotesContextDefaults) + PurgeParkedPushEvents over a Map-backed inbox (laws/support/agent-notes-inbox-harness.ts).
// Random remember / forget / corrupt-row / burst / fail / tick / clock steps. Properties:
//   1. a row whose scopes are bad at DELIVERY (null or off-allow-list, written behind the ingest guard) is never indexed and
//      never falls back to the container defaults: it stays parked with last_error scopes_rejected, or is superseded/forgotten;
//   2. a delivered note leaves no inbox row; a forgotten note leaves no upsert row (parked ones included) at forget time and
//      no document once drained;
//   3. parked agent-notes rows older than 7 days are gone after a tick, younger ones are only ever removed by supersede,
//      and other sources' parked rows are never purged;
//   4. a drain tick claims min(20, due) rows of the agent-notes container (webhook containers stay uncapped);
//   5. last write wins per key once the inbox is drained (failures cleared);
//   6. ingest accepts only exactly one note:<slug>/note:_ scope on the registered source+container and a delete needs none;
//      any other source/container/scopes is rejected with no row; the frozen IngestPushEvent can only write source "webhook"
//      with no scopes, delivered with the webhook defaults, while the agent-notes container always gets note scopes.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { SourcedPushRejectedError } from "../packages/connectors/runtime/src/app/ingest-sourced-push-event.ts";
import { agentNotesScopesAllowed } from "../packages/agent-notes/src/index.ts";
import {
  AGENT_NOTES_CONTAINER_REF as REF,
  AGENT_NOTES_SOURCE as SRC,
  AgentNotesHarness,
  DRAIN_CAP,
  KEYS,
  PARKED_PUSH_RETENTION_MS,
  TENANT,
  WEBHOOK_REF,
  deleteEvent,
  upsertEvent,
} from "./support/agent-notes-inbox-harness.ts";

const GOOD_SCOPES: string[][] = [["note:_"], ["note:repo-a"], ["note:org/repo.x_y"]];
const BAD_SCOPES: (string[] | null)[] = [null, [], ["global"], ["project:x"], ["note:a", "note:b"], ["note:A"], ["note:"], ["note:a\n"], ["note:a/b/c"]];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Op = { kind: "remember"; tag: string } | { kind: "forget" };

class AgentNotesDeliveryAndForgetLaw extends Law {
  h!: AgentNotesHarness;
  n = 0;
  last = new Map<string, Op>();
  scopesByTag = new Map<string, string[]>();
  badTags = new Set<string>();
  decoys: string[] = [];
  violations: string[] = [];
  forgotten = new Set<string>();

  given() {
    this.h = new AgentNotesHarness();
    this.n = 0;
    this.last = new Map();
    this.scopesByTag = new Map();
    this.badTags = new Set();
    this.decoys = [];
    this.violations = [];
    this.forgotten = new Set();
  }
  override runs() {
    return 150;
  }
  override maxActions() {
    return 50;
  }

  private tag = () => `t${this.n++}`;

  private async remember(key: string, scopes: string[]) {
    const tag = this.tag();
    this.scopesByTag.set(tag, scopes);
    await this.h.ingestSourced.execute(TENANT, SRC, REF, upsertEvent(key, tag), { scopes });
    this.last.set(key, { kind: "remember", tag });
  }

  private async tickChecked() {
    const h = this.h;
    const cutoff = h.nowMs - PARKED_PUSH_RETENTION_MS;
    const dueBefore = h.rowsFor(REF).filter((r) => Date.parse(r.nextAttemptAt) <= h.nowMs).length;
    const parkedBefore = h.rowsFor(REF).filter((r) => h.isParked(r) && r.source === SRC);
    await h.tick();
    const claimed = h.claimedThisTick.filter((c) => c.containerRef === REF).length;
    if (claimed !== Math.min(DRAIN_CAP, dueBefore)) this.violations.push(`tick claimed ${claimed} of ${dueBefore} due agent-notes rows, cap ${DRAIN_CAP}`);
    if ((claimed >= DRAIN_CAP) !== (h.cappedFires > 0)) this.violations.push("onTickCapped fired inconsistently with the cap being hit");
    h.cappedFires = 0;
    for (const r of h.rowsFor(REF)) {
      if (r.source === SRC && h.isParked(r) && Date.parse(r.receivedAt) < cutoff) this.violations.push(`parked row ${r.id} older than 7 days survived a tick`);
    }
    for (const p of parkedBefore) {
      if (Date.parse(p.receivedAt) >= cutoff && !h.rows.has(p.id) && !h.superseded.has(p.id) && !this.forgotten.has(p.id)) this.violations.push(`young parked row ${p.id} vanished (purged early)`);
    }
    for (const p of h.purgedIds) if (Date.parse(p.receivedAt) >= cutoff || p.source !== SRC) this.violations.push(`purged row ${p.id} was younger than 7 days or of another source`);
    for (const id of this.decoys) if (!h.rows.has(id)) this.violations.push(`other-source parked row ${id} was purged`);
  }
  actions() {
    const key = Gen.choice([...KEYS]);
    return [
      action("remember", { key, scopes: Gen.choice(GOOD_SCOPES) }, ({ key, scopes }) => this.remember(key, scopes)),
      action("forget", { key }, async ({ key }) => {
        const before = this.h.rowsFor(REF, key).filter((r) => r.source === SRC && r.event.type === "upsert").map((r) => r.id);
        await this.h.ingestSourced.execute(TENANT, SRC, REF, deleteEvent(key));
        for (const id of before) this.forgotten.add(id);
        this.last.set(key, { kind: "forget" });
        if (this.h.rowsFor(REF, key).some((r) => r.event.type === "upsert")) this.violations.push(`forget of ${key} left an upsert payload in the inbox`);
      }),
      action("corruptRow", { key, scopes: Gen.choice(BAD_SCOPES) }, async ({ key, scopes }) => {
        const tag = this.tag();
        this.badTags.add(tag);
        // written behind the ingest guard (e.g. a row from an older build or hand-edited): delivery must still refuse it
        await this.h.store.enqueue({ tenantId: TENANT, source: SRC, containerRef: REF, event: upsertEvent(key, tag), scopes });
      }),
      action("burst", { n: Gen.int(DRAIN_CAP + 1, DRAIN_CAP * 2), scopes: Gen.choice(GOOD_SCOPES) }, async ({ n, scopes }) => {
        for (let i = 0; i < n; i++) await this.remember(KEYS[i % KEYS.length], scopes);
      }),
      action("decoyParked", {}, async () => {
        await this.h.ingestWebhook.execute(TENANT, WEBHOOK_REF, upsertEvent(`decoy${this.n}`, this.tag()));
        const row = [...this.h.rows.values()].at(-1)!;
        await this.h.store.reschedule({ tenantId: TENANT, id: row.id, attempts: 10, nextAttemptAt: "9999-12-31T00:00:00.000Z", lastError: "decoy" });
        this.decoys.push(row.id);
      }),
      action("webhookPush", { key }, async ({ key }) => {
        const tag = this.tag();
        await this.h.ingestWebhook.execute(TENANT, WEBHOOK_REF, upsertEvent(key, tag));
        const row = [...this.h.rows.values()].at(-1)!;
        if (row.source !== "webhook" || (row.scopes ?? null) !== null) this.violations.push(`frozen IngestPushEvent wrote source=${row.source} scopes=${JSON.stringify(row.scopes)}`);
      }),
      action("rejected", { key, why: Gen.choice(["source", "container", "scopes", "noscopes", "webhook-ref"] as const), scopes: Gen.choice(BAD_SCOPES) }, async ({ key, why, scopes }) => {
        const before = this.h.rows.size;
        const run = () => {
          const ev = upsertEvent(key, "rejected");
          switch (why) {
            case "source": return this.h.ingestSourced.execute(TENANT, "webhook", REF, ev, { scopes: ["note:_"] });
            case "container": return this.h.ingestSourced.execute(TENANT, SRC, WEBHOOK_REF, ev, { scopes: ["note:_"] });
            case "webhook-ref": return this.h.ingestSourced.execute(TENANT, "agent-notes2", REF, ev, { scopes: ["note:_"] });
            case "noscopes": return this.h.ingestSourced.execute(TENANT, SRC, REF, ev);
            default: return this.h.ingestSourced.execute(TENANT, SRC, REF, ev, scopes === null ? undefined : { scopes });
          }
        };
        try {
          await run();
          this.violations.push(`ingest accepted a ${why} push (scopes ${JSON.stringify(scopes)})`);
        } catch (e) {
          if (!(e instanceof SourcedPushRejectedError)) this.violations.push(`ingest rejected ${why} with a non-typed error: ${String(e)}`);
        }
        if (this.h.rows.size !== before) this.violations.push(`a rejected ${why} push still enqueued a row`);
      }),
      action("tick", {}, () => this.tickChecked()),
      action("advance", { ms: Gen.choice([HOUR, 2 * HOUR, 2 * DAY, 8 * DAY]) }, async ({ ms }) => this.h.advance(ms)),
      action("setFail", { key, on: Gen.bool() }, async ({ key, on }) => {
        const q = this.h.qualified(REF, key);
        if (on) this.h.failing.add(q);
        else this.h.failing.delete(q);
      }),
    ];
  }

  async check(c: C) {
    const h = this.h;
    h.failing.clear();
    for (let i = 0; i < 80 && h.rowsFor(REF).some((r) => !h.isParked(r)); i++) {
      h.advance(HOUR);
      await this.tickChecked();
    }
    c.verify(this.violations.length === 0, this.violations.join("; "));

    const appliedTags = new Set(h.applied.map((a) => a.tag));
    for (const a of h.applied) {
      if (a.containerRef === REF) {
        c.verify(!this.badTags.has(a.tag), `bad-scope row ${a.tag} was indexed`);
        c.verify(agentNotesScopesAllowed(a.scopes) && JSON.stringify(a.scopes) === JSON.stringify(this.scopesByTag.get(a.tag)), `note ${a.tag} indexed with scopes ${JSON.stringify(a.scopes)}, expected ${JSON.stringify(this.scopesByTag.get(a.tag))}`);
      } else {
        c.verify(JSON.stringify(a.scopes) === JSON.stringify(["global"]), `webhook container note indexed with scopes ${JSON.stringify(a.scopes)}`);
      }
    }
    for (const r of h.rows.values()) {
      if (r.event.type === "upsert") c.verify(!appliedTags.has(r.event.document.content), `row ${r.id} was delivered but its payload is still in the inbox`);
      if (r.source === SRC && r.event.type === "upsert" && this.badTags.has(r.event.document.content)) {
        c.verify(h.isParked(r) && r.lastError === "scopes_rejected", `bad-scope row ${r.id} is neither parked nor scopes_rejected (parked=${h.isParked(r)} lastError=${r.lastError})`);
      }
    }
    for (const key of KEYS) {
      const op = this.last.get(key);
      const q = h.qualified(REF, key);
      if (h.rowsFor(REF, key).some((r) => h.isParked(r) && !(r.event.type === "upsert" && this.badTags.has(r.event.document.content)))) continue; // a failed-to-park good row legitimately blocks convergence
      if (op?.kind === "remember") c.verify(h.docs.get(q) === op.tag, `last write wins: ${key} holds ${h.docs.get(q)}, expected ${op.tag}`);
      if (op?.kind === "forget") c.verify(!h.docs.has(q), `forgotten note ${key} still has a document`);
    }
  }
}

lawTest(() => new AgentNotesDeliveryAndForgetLaw());
