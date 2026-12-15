// lexlegis law (L2c): lifecycle of a push-inbox row through DeliverPushEvents
// (spec-webhook-connector.md "Durable inbox"; retry-policy.ts ceiling = 10). Real
// IngestPushEvent + DeliverPushEvents over a Map-backed PushInboxStore/DocumentIngest
// (laws/support/push-inbox-harness.ts). The model is: tags enqueued, attempts snapshots,
// and a count of onRowParked fires since the last unpark.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { TRANSIENT_FAILURE_QUARANTINE_CEILING } from "../packages/connectors/runtime/src/domain/retry-policy.ts";
import { CLAIM_LEASE_MS, PARKED_NEXT_ATTEMPT_AT } from "../packages/connectors/runtime/src/domain/push-inbox-store.ts";
import { CONTAINER, DOCS, PushInboxHarness, TENANT, qualified, upsert } from "./support/push-inbox-harness.ts";

const MS = [1_000, 60_000, CLAIM_LEASE_MS + 1, 2 * 3_600_000] as const;

class PushInboxLifecycleLaw extends Law {
  h!: PushInboxHarness;
  enqueuedTags: string[] = [];
  prevAttempts = new Map<string, number>();
  firesSinceUnpark = 0;
  firesSeen = 0;
  supersededParkedSeen = 0;
  parkedAtTickStart = new Set<string>();
  violations: string[] = [];
  asyncParkedCount = 0;

  given() {
    this.h = new PushInboxHarness();
    this.enqueuedTags = [];
    this.prevAttempts = new Map();
    this.firesSinceUnpark = 0;
    this.firesSeen = 0;
    this.supersededParkedSeen = 0;
    this.parkedAtTickStart = new Set();
    this.violations = [];
    this.asyncParkedCount = 0;
  }

  override runs() {
    return 200;
  }
  override maxActions() {
    return 60;
  }

  private async settle(afterUnpark = false): Promise<void> {
    // park fires are attributed to the model counter
    this.firesSinceUnpark += this.h.parkFires - this.firesSeen;
    this.firesSeen = this.h.parkFires;
    // a parked row removed by supersede is no longer parked (and never will be unparked)
    this.firesSinceUnpark -= this.h.supersededParked - this.supersededParkedSeen;
    this.supersededParkedSeen = this.h.supersededParked;
    for (const r of this.h.rows.values()) {
      const prev = this.prevAttempts.get(r.id) ?? 0;
      if (r.attempts < prev) this.violations.push(`attempts of ${r.id} dropped ${prev} -> ${r.attempts}`);
      if (r.attempts > prev + 1) this.violations.push(`attempts of ${r.id} jumped ${prev} -> ${r.attempts} in one step`);
      this.prevAttempts.set(r.id, r.attempts);
    }
    for (const id of [...this.prevAttempts.keys()]) if (!this.h.rows.has(id)) this.prevAttempts.delete(id);
    this.asyncParkedCount = await this.h.store.countParked(TENANT, CONTAINER);
    void afterUnpark;
  }

  private async tickInner(): Promise<void> {
    this.parkedAtTickStart = new Set([...this.h.rows.values()].filter((r) => r.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT).map((r) => r.id));
    await this.h.tick();
    for (const id of this.h.claimedThisTick) if (this.parkedAtTickStart.has(id)) this.violations.push(`parked row ${id} was claimed`);
    await this.settle();
  }

  actions() {
    return [
      action("enqueue", { doc: Gen.choice([...DOCS]) }, async ({ doc }) => {
        const tag = `e${this.enqueuedTags.length}`;
        this.enqueuedTags.push(tag);
        await this.h.enqueue(upsert(doc, tag));
        await this.settle();
      }),
      action("tick", {}, () => this.tickInner()),
      action("tickAfterBackoff", {}, async () => {
        this.h.advance(2 * 3_600_000);
        await this.tickInner();
      }),
      action("advance", { ms: Gen.choice([...MS]) }, async ({ ms }) => {
        this.h.advance(ms);
        await this.settle();
      }),
      action("setFail", { doc: Gen.choice([...DOCS]), on: Gen.bool() }, async ({ doc, on }) => {
        if (on) this.h.failing.add(qualified(doc));
        else this.h.failing.delete(qualified(doc));
        await this.settle();
      }),
      action("crashTick", {}, async () => {
        this.h.crashOnNextDelete = true;
        await this.tickInner();
      }),
      action("unpark", {}, async () => {
        const expected = this.firesSinceUnpark;
        const n = await this.h.unpark();
        if (n !== expected) this.violations.push(`unpark reset ${n} rows, model says ${expected} were parked`);
        this.firesSinceUnpark = 0;
        for (const r of this.h.rows.values()) if (this.prevAttempts.get(r.id)! >= TRANSIENT_FAILURE_QUARANTINE_CEILING) this.prevAttempts.set(r.id, 0);
        await this.settle(true);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
    const inbox = new Set([...this.h.rows.values()].map((r) => (r.event.type === "upsert" ? r.event.document.content : "")));
    for (const tag of this.enqueuedTags) c.verify(inbox.has(tag) || this.h.appliedTags.has(tag) || this.h.supersededTags.has(tag), `event ${tag} is neither in the inbox, applied, nor superseded (lost)`);
    for (const r of this.h.rows.values()) {
      const parked = r.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT;
      c.verify(parked === r.attempts >= TRANSIENT_FAILURE_QUARANTINE_CEILING, `row ${r.id}: parked=${parked} but attempts=${r.attempts}`);
      c.verify(r.attempts <= TRANSIENT_FAILURE_QUARANTINE_CEILING, `row ${r.id} attempts ${r.attempts} above the ceiling`);
    }
    c.verify(this.asyncParkedCount === this.firesSinceUnpark, `countParked=${this.asyncParkedCount}, model (park fires since unpark)=${this.firesSinceUnpark}`);
    c.verify(this.h.parkedCount() === this.firesSinceUnpark, `parked rows=${this.h.parkedCount()}, park fires since unpark=${this.firesSinceUnpark} (fired not exactly once per park)`);
  }
}

lawTest(() => new PushInboxLifecycleLaw());
