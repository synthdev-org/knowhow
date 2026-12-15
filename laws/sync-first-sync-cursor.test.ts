// Cursor contract of connectors/runtime's full-mode runs (sync-state-transition.ts `survivingCursor` doc):
//  (1) a container whose first full enumeration never reached its terminal page is always re-run in full mode
//      from a null cursor: fetchChanges is never called before a terminal fetchAll page completed for it, and no
//      cursor is persisted for it until then.
//  (2) an established container's persisted incremental watermark is never replaced by a mid-enumeration cursor
//      of a full-mode (sweep) run; only a terminal page may move it.
// MODELLING NOTE: the harness encodes mid-enumeration cursors as "off:n" and watermarks as "wm:n". Real connectors
// share ONE cursor shape across modes, so this is the runtime's mode-specific-cursor contract (a full run restarts
// from null and never resumes from its own cursor), not a claim that a leaked cursor would lose data.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { CONTAINERS, SyncHarness, type Fault } from "./support/sync-harness.ts";

const KINDS = ["plain", "transient", "rate_limited", "auth", "permanent"] as const;

class SyncFirstSyncCursorLaw extends Law {
  h = new SyncHarness();

  given() {
    this.h = new SyncHarness();
  }

  actions() {
    const cont = Gen.choice([...CONTAINERS]);
    return [
      action("addDoc", { c: cont, n: Gen.int(0, 5) }, ({ c, n }) => this.h.put(c, `${c}-${n}`)),
      action("removeDoc", { c: cont, n: Gen.int(0, 5), reported: Gen.bool() }, ({ c, n, reported }) => this.h.remove(c, `${c}-${n}`, reported)),
      action("setFault", { c: cont, kind: Gen.choice([...KINDS]), page: Gen.int(0, 2) }, ({ c, kind, page }) => {
        this.h.faults.set(c, { kind, atPage: page } as Fault);
      }),
      action("clearFault", { c: cont }, ({ c }) => { this.h.faults.delete(c); }),
      action("failStateUpsert", { n: Gen.int(1, 6) }, ({ n }) => { this.h.upsertFailAt = n; }),
      action("advance", { ms: Gen.choice([30_000, 120_000, 600_000, 7_200_000, 86_400_000]) }, ({ ms }) => { this.h.now += ms; }),
      action("tick", {}, async () => { await this.h.tick(); }),
    ];
  }

  check(c: C) {
    // (1) fetchChanges only ever follows a completed terminal fetchAll page, with a watermark cursor.
    c.verify(this.h.badIncrementals.length === 0, `incremental sync run on an unfinished first sync: ${this.h.badIncrementals.join("; ")}`);
    for (const container of CONTAINERS) {
      const row = this.h.rowOf(container);
      const enumerationFinished = this.h.terminalReturned.has(container);
      c.verify(enumerationFinished || !row || row.cursor === null, `${container} persisted cursor ${row?.cursor} before its first full enumeration reached a terminal page`);
      // (2) only terminal pages / incremental runs write watermarks; "off:n" is mid-enumeration only.
      c.verify(!row || row.cursor === null || row.cursor.startsWith("wm:"), `${container} persisted mid-enumeration cursor ${row?.cursor} over its watermark`);
    }
  }
}

lawTest(() => new SyncFirstSyncCursorLaw());
