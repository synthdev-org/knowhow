// lexlegis law (stateful property test), DATABASE-BACKED: belief documents (source `agent-beliefs`, plan-agent-memory.md "Laws" row 5,
// spec-shared-memory.md P5-D1/D2) obey the viewer filter of every read surface exactly like notes. Real PgDocumentStore / PgIndexQuery /
// PgDocumentCatalog / PgHitSourceLookup / PgNoteCorpusReader over the dedicated test database (MemoryViewerWorld), members A and B and an
// ownerless org belief: as A, B, no viewer and an unresolvable viewer, nobody finds (search, both arms), fetches, reaches by related, lists
// (wiki inventory) or hit-source-resolves a private belief they do not own; denial equals absence; the writer-side belief list returns
// exactly the tenant's beliefs with their stored visibility and owner and never a note (and the notes-source probes never count a belief).
// Liveness: the world's registry probes plus the belief probe must have run, with a hidden private belief present at least once.
// LIMITS as in memory-viewer-isolation.test.ts (the test DB user bypasses RLS: this proves the SQL predicate). Sequential only.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { openTx, testDatabaseGate } from "./db-support.ts";
import { MemoryViewerWorld, WHOS } from "../support/memory-viewer-world.ts";

class BeliefLeakLaw extends Law {
  tx?: Tx;
  world = new MemoryViewerWorld();

  override async beforeRun() {
    this.tx = await openTx();
    this.world = new MemoryViewerWorld();
    await this.world.setup(this.tx.pool);
  }
  override async afterRun() {
    await this.tx?.rollback();
  }
  override runs() {
    return 20;
  }
  override maxActions() {
    return 10;
  }
  given() {}

  actions() {
    return [
      action("note", { owner: Gen.choice(["A", "B"] as const), visibility: Gen.choice(["private", "org"] as const) }, async ({ owner, visibility }) => {
        await this.world.ingest(owner, visibility, 1, false);
        for (const who of WHOS) await this.world.probeAll(who); // every viewer, so a short sequence still exercises every probe
      }),
      action("belief", { owner: Gen.choice(["A", "B"] as const), visibility: Gen.choice(["private", "org"] as const), chunks: Gen.int(1, 2), props: Gen.bool() }, async ({ owner, visibility, chunks, props }) => {
        await this.world.ingestBelief(owner, visibility, chunks, props);
        for (const who of WHOS) await this.world.probeAll(who);
      }),
      action("read", { who: Gen.choice(WHOS) }, async ({ who }) => {
        await this.world.probeAll(who);
      }),
    ];
  }

  check(c: C) {
    const problems = [...this.world.problems, ...this.world.liveness()];
    c.verify(problems.length === 0, problems.slice(0, 5).join(" | "));
  }
}

const gate = testDatabaseGate();
if (gate.ok) lawTest(() => new BeliefLeakLaw());
else it.skip(`belief_leak law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
