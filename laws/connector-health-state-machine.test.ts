// lexlegis law: connector-health remediation state machine (spec-connector-health.md Decision 3).
//  (1) Quarantine, retry and clear transitions never reach a state the remediation actions cannot exit:
//      quarantined => nextAttemptAt null; clearing a quarantined row yields an unquarantined row with zeroed
//      failure counters, clearing anything else is a no-op; once faults are lifted, clear + scheduler ticks
//      (the "recover" action) bring EVERY container to a healthy, unexcluded state.
//  (2) Redelivering parked webhook events loses no event: unpark (RedeliverParkedEvents' store primitive)
//      returns exactly the parked rows to due, and after the fault is lifted the inbox drains fully.
// Real ClearConnectorQuarantine + SyncContainer (what RetryConnectorSync runs) + RunDueSyncs over the
// shared sync harness; real IngestPushEvent/DeliverPushEvents over the push-inbox harness. Fakes at ports only.
// LIMIT: the shared SyncStateStore fake is not tenant-keyed, so cross-tenant clearing is not modelled here (single-tenant law).
// Retry is only fired on containers with a persisted cursor: RetryConnectorSync always runs mode "incremental",
// which the harness (correctly, for a never-synced container) flags as an unfinished-first-sync fetchChanges.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ClearConnectorQuarantine } from "../packages/connectors/runtime/src/app/clear-connector-quarantine.ts";
import { SyncContainer } from "../packages/connectors/runtime/src/app/sync-container.ts";
import { PARKED_NEXT_ATTEMPT_AT } from "../packages/connectors/runtime/src/domain/push-inbox-store.ts";
import { CONTAINERS, SyncHarness, TENANT, instanceOf, type Fault } from "./support/sync-harness.ts";
import { DOCS, PushInboxHarness, qualified, upsert } from "./support/push-inbox-harness.ts";

const KINDS = ["plain", "transient", "rate_limited", "auth", "permanent"] as const;
const HOURS = 3_600_000;

class ConnectorHealthStateMachineLaw extends Law {
  h = new SyncHarness();
  clear!: ClearConnectorQuarantine;
  retry!: SyncContainer;
  p = new PushInboxHarness();
  tags: string[] = [];
  violations: string[] = [];

  given() {
    this.h = new SyncHarness();
    this.clear = new ClearConnectorQuarantine({ syncStateStore: this.h.store });
    this.retry = new SyncContainer({
      connectorRegistry: new Map([["code", this.h.connector]]),
      syncStateStore: this.h.store,
      documentIngest: this.h.ingest as never,
      tenantResolver: { resolve: async () => ({ ok: true, dbTarget: null }) },
      clock: { now: () => new Date(this.h.now) },
      randomSource: { next: () => 0.5 },
      pageLimit: 1,
    } as never);
    this.p = new PushInboxHarness();
    this.tags = [];
    this.violations = [];
  }

  override runs() {
    return 150;
  }
  override maxActions() {
    return 50;
  }

  actions() {
    const cont = Gen.choice([...CONTAINERS]);
    return [
      action("addDoc", { c: cont, n: Gen.int(0, 3) }, ({ c, n }) => this.h.put(c, `${c}-${n}`)),
      action("setFault", { c: cont, kind: Gen.choice([...KINDS]), page: Gen.int(0, 1) }, ({ c, kind, page }) => {
        this.h.faults.set(c, { kind, atPage: page } as Fault);
      }),
      action("clearFault", { c: cont }, ({ c }) => { this.h.faults.delete(c); }),
      action("advance", { ms: Gen.choice([30_000, 600_000, 2 * HOURS, 24 * HOURS]) }, ({ ms }) => { this.h.now += ms; this.p.advance(ms); }),
      action("tick", {}, async () => { await this.h.tick(); }),
      action("clearQuarantine", { c: cont }, async ({ c }) => {
        const before = this.h.rowOf(c);
        const res = await this.clear.execute(TENANT, instanceOf(c), c);
        const after = this.h.rowOf(c);
        if (before?.quarantined) {
          if (!res.cleared) this.violations.push(`${c}: quarantined row not cleared`);
          if (!after || after.quarantined || after.nextAttemptAt !== null || after.consecutiveFailures !== 0 || after.consecutiveErrorRuns !== 0) {
            this.violations.push(`${c}: clear left a non-exitable row ${JSON.stringify(after)}`);
          }
        } else if (res.cleared || JSON.stringify(after) !== JSON.stringify(before)) {
          this.violations.push(`${c}: clear on a non-quarantined row was not a no-op`);
        }
      }),
      action("retry", { c: cont }, async ({ c }) => {
        const row = this.h.rowOf(c);
        if (!row || row.cursor === null) return;
        this.h.calls = [];
        const err = console.error; console.error = () => {};
        try { await this.retry.execute(TENANT, instanceOf(c), c, "incremental"); } catch { /* run errors are persisted state */ }
        finally { console.error = err; }
      }),
      action("recover", {}, async () => {
        this.h.faults.clear();
        for (const c of CONTAINERS) await this.clear.execute(TENANT, instanceOf(c), c);
        for (let i = 0; i < 4; i++) { this.h.now += 2 * HOURS; await this.h.tick(); }
        for (const c of CONTAINERS) {
          const row = this.h.rowOf(c);
          if (!row || row.quarantined || this.h.isExcluded(c) || row.consecutiveFailures !== 0 || row.lastIncrementalAt === null) {
            this.violations.push(`${c}: not healthy after fault lifted + clear + ticks: ${JSON.stringify(row)}`);
          }
        }
      }),
      // webhook side
      action("enqueue", { doc: Gen.choice([...DOCS]) }, async ({ doc }) => {
        const tag = `e${this.tags.length}`;
        this.tags.push(tag);
        await this.p.enqueue(upsert(doc, tag));
      }),
      action("setPushFail", { doc: Gen.choice([...DOCS]), on: Gen.bool() }, ({ doc, on }) => {
        if (on) this.p.failing.add(qualified(doc)); else this.p.failing.delete(qualified(doc));
      }),
      action("pushTick", {}, async () => { this.p.advance(2 * HOURS); await this.p.tick(); }),
      // sustained failure: enough ticks past the backoff to cross the park ceiling (10 failures)
      action("pushBurst", { n: Gen.int(10, 14) }, async ({ n }) => {
        for (let i = 0; i < n; i++) { this.p.advance(24 * HOURS); await this.p.tick(); }
      }),
      action("redeliver", {}, async () => {
        const parked = this.p.parkedCount();
        const n = await this.p.unpark();
        if (n !== parked) this.violations.push(`unpark reset ${n} rows but ${parked} were parked`);
        for (const r of this.p.rows.values()) if (r.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT) this.violations.push(`row ${r.id} still parked after unpark`);
      }),
      action("pushRecover", {}, async () => {
        this.p.failing.clear();
        await this.p.unpark();
        for (let i = 0; i < 4; i++) { this.p.advance(2 * HOURS); await this.p.tick(); }
        if (this.p.rows.size !== 0) this.violations.push(`inbox not drained after fault lifted + redeliver: ${this.p.rows.size} rows left`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
    for (const container of CONTAINERS) {
      const row = this.h.rowOf(container);
      c.verify(!row || !row.quarantined || row.nextAttemptAt === null, `${container}: quarantined with a scheduled retry ${row?.nextAttemptAt}`);
    }
    const inbox = new Set([...this.p.rows.values()].map((r) => (r.event.type === "upsert" ? r.event.document.content : "")));
    for (const tag of this.tags) {
      c.verify(inbox.has(tag) || this.p.appliedTags.has(tag) || this.p.supersededTags.has(tag), `webhook event ${tag} lost`);
    }
  }
}

lawTest(() => new ConnectorHealthStateMachineLaw());
