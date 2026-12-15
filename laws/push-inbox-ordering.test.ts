// lexlegis law (L1c): per-document ordering of push-inbox delivery (last-writer-wins).
// Each push event is a full upsert/delete of one document, so the newest event per document
// supersedes older ones (deleteOlderForSource); a failed older event can never land after a newer
// one, while a poisoned document still cannot block others (rows are never held back, only dropped
// when superseded). Oracle: once the inbox is fully drained (failures cleared, clock advanced past
// backoff, parked rows unparked, ticked until empty), each doc's indexed state equals its LAST
// enqueued event (enqueue order; deletes included). The interleaved ticks with per-doc failures
// also exercise poisoned documents next to healthy ones.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { del, DOCS, PushInboxHarness, qualified, upsert } from "./support/push-inbox-harness.ts";

type Last = { type: "upsert"; tag: string } | { type: "delete" };

class PushInboxOrderingLaw extends Law {
  h!: PushInboxHarness;
  last = new Map<string, Last>();
  n = 0;
  mismatch: string | null = null;

  given() {
    this.h = new PushInboxHarness();
    this.last = new Map();
    this.n = 0;
    this.mismatch = null;
  }

  override runs() {
    return 5000;
  }
  override maxActions() {
    return 30;
  }

  actions() {
    return [
      action("upsert", { doc: Gen.choice([...DOCS]) }, async ({ doc }) => {
        const tag = `e${this.n++}`;
        this.last.set(doc, { type: "upsert", tag });
        await this.h.enqueue(upsert(doc, tag));
      }),
      action("delete", { doc: Gen.choice([...DOCS]) }, async ({ doc }) => {
        this.n++;
        this.last.set(doc, { type: "delete" });
        await this.h.enqueue(del(doc));
      }),
      action("tick", {}, () => this.h.tick()),
      action("advance", { ms: Gen.choice([1_000, 60_000, 3_600_000]) }, ({ ms }) => this.h.advance(ms)),
      action("setFail", { doc: Gen.choice([...DOCS]), on: Gen.bool() }, ({ doc, on }) => {
        if (on) this.h.failing.add(qualified(doc));
        else this.h.failing.delete(qualified(doc));
      }),
      action("drainAndCompare", {}, async () => {
        this.h.failing.clear();
        for (let i = 0; i < 30 && this.h.rows.size > 0; i++) {
          this.h.advance(2 * 3_600_000);
          await this.h.unpark();
          await this.h.tick();
        }
        if (this.h.rows.size > 0) this.mismatch = "inbox did not drain";
        else {
          for (const doc of DOCS) {
            const want = this.last.get(doc);
            const got = this.h.docs.get(qualified(doc));
            const expected = want?.type === "upsert" ? want.tag : undefined;
            if (got !== expected) {
              this.mismatch = `doc ${doc}: indexed ${got ?? "(absent)"}, last enqueued event says ${expected ?? "(absent)"}`;
              break;
            }
          }
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.mismatch === null, this.mismatch ?? "");
  }
}

lawTest(() => new PushInboxOrderingLaw());
