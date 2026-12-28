// lexlegis law (plan-agent-memory.md P1-08, spec-shared-memory.md finding 10): through the REAL IngestSourcedPushEvent +
// DeliverPushEvents over the Map-backed inbox (visibility validator registered), a note is only ever indexed with the
// visibility and owner it was pushed with. Random push / flip / corrupt-row / reject / tick steps. Properties:
//   1. every applied document carries the (visibility, owner) pair of the push with the same tag, never a default;
//   2. last write wins per key once drained, so a share/unshare flip lands in push order (ordering per owner);
//   3. a row whose visibility is bad at DELIVERY (written behind the ingest guard) is never indexed: parked, lastError visibility_missing;
//   4. ingest rejects a missing/invalid visibility or owner with SourcedPushRejectedError and no row.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { SourcedPushRejectedError } from "../packages/connectors/runtime/src/app/ingest-sourced-push-event.ts";
import { AGENT_NOTES_CONTAINER_REF as REF, AGENT_NOTES_SOURCE as SRC, AgentNotesHarness, KEYS, TENANT, upsertEvent } from "./support/agent-notes-inbox-harness.ts";

const OWNERS = ["user:aaaaaaaa-0000-0000-0000-000000000001", "user:bbbbbbbb-0000-0000-0000-000000000002"];
const VIS = ["org", "private"] as const;
const SCOPES = ["note:_"];

class AgentNotesVisibilityDeliveryLaw extends Law {
  h!: AgentNotesHarness;
  n = 0;
  pushed = new Map<string, { visibility: string; owner: string }>();
  last = new Map<string, string>();
  badTags = new Set<string>();
  violations: string[] = [];

  given() {
    this.h = new AgentNotesHarness(true);
    this.n = 0;
    this.pushed = new Map();
    this.last = new Map();
    this.badTags = new Set();
    this.violations = [];
  }
  override runs() {
    return 150;
  }
  override maxActions() {
    return 40;
  }

  actions() {
    const key = Gen.choice([...KEYS]);
    return [
      action("push", { key, visibility: Gen.choice([...VIS]), owner: Gen.choice(OWNERS) }, async ({ key, visibility, owner }) => {
        const tag = `t${this.n++}`;
        await this.h.ingestSourced.execute(TENANT, SRC, REF, upsertEvent(key, tag), { scopes: SCOPES, visibility, ownerSubject: owner });
        this.pushed.set(tag, { visibility, owner });
        this.last.set(key, tag);
      }),
      action("corruptRow", { key, visibility: Gen.choice([null, "group", ""] as const) }, async ({ key, visibility }) => {
        const tag = `t${this.n++}`;
        this.badTags.add(tag);
        await this.h.store.enqueue({ tenantId: TENANT, source: SRC, containerRef: REF, event: upsertEvent(key, tag), scopes: SCOPES, visibility: visibility as never, ownerSubject: OWNERS[0]! });
      }),
      action("rejected", { key, why: Gen.choice(["novis", "badvis", "noowner"] as const) }, async ({ key, why }) => {
        const before = this.h.rows.size;
        const opts = why === "novis" ? { scopes: SCOPES, ownerSubject: OWNERS[0] } : why === "badvis" ? { scopes: SCOPES, visibility: "group" as never, ownerSubject: OWNERS[0] } : { scopes: SCOPES, visibility: "org" as const };
        try {
          await this.h.ingestSourced.execute(TENANT, SRC, REF, upsertEvent(key, "rejected"), opts);
          this.violations.push(`ingest accepted a ${why} push`);
        } catch (e) {
          if (!(e instanceof SourcedPushRejectedError) || e.reason !== "visibility_missing") this.violations.push(`ingest rejected ${why} with ${String(e)}`);
        }
        if (this.h.rows.size !== before) this.violations.push(`a rejected ${why} push still enqueued a row`);
      }),
      action("tick", {}, async () => {
        await this.h.tick();
        this.h.advance(1000);
      }),
    ];
  }

  async check(c: C) {
    const h = this.h;
    for (let i = 0; i < 40 && h.rowsFor(REF).some((r) => !h.isParked(r)); i++) {
      await h.tick();
      h.advance(60_000);
    }
    c.verify(this.violations.length === 0, this.violations.join("; "));
    for (const a of h.applied) {
      c.verify(!this.badTags.has(a.tag), `bad-visibility row ${a.tag} was indexed`);
      const want = this.pushed.get(a.tag);
      c.verify(want !== undefined && a.visibility === want.visibility && a.ownerSubject === want.owner, `note ${a.tag} indexed as ${a.visibility}/${a.ownerSubject}, pushed as ${JSON.stringify(want)}`);
    }
    for (const r of h.rows.values()) {
      if (r.event.type === "upsert" && this.badTags.has(r.event.document.content)) {
        c.verify(h.isParked(r) && r.lastError === "visibility_missing", `bad-visibility row ${r.id} is neither parked nor visibility_missing (lastError=${r.lastError})`);
      }
    }
    for (const key of KEYS) {
      const tag = this.last.get(key);
      if (tag === undefined || h.rowsFor(REF, key).some((r) => h.isParked(r) && !(r.event.type === "upsert" && this.badTags.has(r.event.document.content)))) continue;
      c.verify(h.docs.get(h.qualified(REF, key)) === tag, `last write wins: ${key} holds ${h.docs.get(h.qualified(REF, key))}, expected ${tag}`);
    }
  }
}

lawTest(() => new AgentNotesVisibilityDeliveryLaw());
