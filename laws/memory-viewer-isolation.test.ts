// lexlegis law (stateful property test), DATABASE-BACKED: memory viewer isolation, the named Phase 1 deliverable of
// plan-agent-memory.md (spec-shared-memory.md R5/R8, findings 1 and 10). Member A and member B of ONE tenant write
// notes, each `private` or `org`. As A, B, no viewer (wiki/export shape) and an unresolvable viewer (`null`):
//  - nobody finds (Search, dense and lexical arms), fetches (document/chunk/proposition/guessed refs, aggregate members),
//    counts, lists or pages to (search cursor, notes list cursor), or reaches by related (include_related, entities),
//    through the wiki inventory lists, or through the agent-notes catalog (team list, count_total, disputes), a note
//    they cannot read; a missing/unresolvable viewer gets org rows only;
//  - denial equals absence (the same NOT_FOUND an unknown id gets); a cursor minted for one viewer fails for another;
//  - positive controls (a viewer reads its own private notes) keep every probe from passing blind;
//  - liveness: the probes are keyed by the read-surface registries (indexing INDEX_QUERY/DOCUMENT_CATALOG/HIT_SOURCE
//    surfaces) plus a source scan of the MCP tool registry, the notes-server route table and the wiki inventory lists;
//    a registry entry with no probe fails the law;
//  - flip (LL5): a share/unshare flip on documents alone is obeyed by every arm on the next read; foreignWrite (HL4) and foreignGroup (G3 review finding a, another tenant's group note carrying this tenant's group id): a note of
//    another tenant under a colliding member id is never visible;
//  - negative control: a deliberately unfiltered chunk read is flagged by the same checker.
// LIMITS: the test DB user normally bypasses RLS (superuser) and the RLS backstop (P1-04) is not shipped (P1-01), so this
// proves the SQL predicate only. In Phase 1 /mcp has no member credential: member viewers reach the use cases here through
// QueryContext, exactly as the notes listener does. Depth > 1 graph traversal (AGE) is not exercised. Sequential only.
//
// Runs only against a dedicated test database (rule-testing rule 10): see db/db-support.ts.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { afterAll, expect, it } from "vitest";

import { openTx, testDatabaseGate } from "./db/db-support.ts";
import { MemoryViewerWorld, PROBES, requiredProbes, WHOS, type Who } from "./support/memory-viewer-world.ts";

const flips = { group: 0, runs: 0 };

class MemoryViewerIsolationLaw extends Law {
  tx?: Tx;
  world = new MemoryViewerWorld();

  override async beforeRun() {
    this.tx = await openTx();
    this.world = new MemoryViewerWorld();
    await this.world.setup(this.tx.pool);
    // Seed: one org note probed as a member and as no viewer, so every member-only probe has run even in a short sequence.
    await this.world.ingest("A", "org", 1, false);
    for (const who of ["A", "none"] as const) await this.world.probeAll(who);
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  override runs() {
    return 25;
  }
  override maxActions() {
    return 10;
  }

  given() {}

  actions() {
    return [
      action("write", { owner: Gen.choice(["A", "B"] as const), visibility: Gen.choice(["private", "org"] as const), chunks: Gen.int(1, 2), props: Gen.bool() }, async ({ owner, visibility, chunks, props }) => {
        await this.world.ingest(owner, visibility, chunks, props);
        await this.world.probeAll(WHOS[this.world.ingested % WHOS.length]!);
      }),
      // HL4: a second tenant's note under a COLLIDING member id is invisible to every viewer of this tenant.
      action("foreignWrite", { owner: Gen.choice(["A", "B"] as const), visibility: Gen.choice(["private", "org"] as const), who: Gen.choice(WHOS) }, async ({ owner, visibility, who }) => {
        await this.world.ingestForeign(owner, visibility);
        await this.world.probeAll(who);
      }),
      // G3 review finding (a): a group note of ANOTHER tenant that carries one of THIS tenant's group ids is invisible to every member of that group.
      action("foreignGroup", { owner: Gen.choice(["A", "B"] as const), group: Gen.choice(["X", "Y"] as const), who: Gen.choice(WHOS) }, async ({ owner, group, who }) => {
        await this.world.ingestForeign(owner, "group", group);
        await this.world.probeAll(who);
        await this.world.probeAll("D"); // D is in both groups
      }),
      // LL5: a share/unshare flip touches documents only; the next read by every viewer must obey it at once.
      action("flip", { at: Gen.int(0, 50), who: Gen.choice(WHOS) }, async ({ at, who }) => {
        if (this.world.ingested === 0) return;
        await this.world.flip(at);
        await this.world.probeAll(who);
      }),
      // plan-memory-groups.md G2: group notes (written by a current member into one of its groups), group beliefs, live membership
      // changes (revocation must be immediate on every surface and for every cursor), group delete, and the reconcile revert.
      action("writeGroup", { owner: Gen.choice(["A", "B"] as const), group: Gen.choice(["X", "Y"] as const), chunks: Gen.int(1, 2), props: Gen.bool(), who: Gen.choice(WHOS) }, async ({ owner, group, chunks, props, who }) => {
        if (!(await this.world.ingestGroup(owner, group, chunks, props))) return;
        await this.world.probeAll(who);
      }),
      // plan-memory-groups.md D5 / the plan's laws agent-notes-share-forget-ordering: share to a group, unshare from it and retarget flip `documents` only;
      // every viewer (a member of the old group, of the new one, of neither, no viewer) must obey the new audience on the very next read.
      action("flipGroup", { at: Gen.int(0, 50), group: Gen.choice(["X", "Y"] as const), to: Gen.choice(["group", "private", "org"] as const), who: Gen.choice(WHOS) }, async ({ at, group, to, who }) => {
        if (!(await this.world.flipGroup(at, group, to))) return;
        await this.world.probeAll(who);
        await this.world.probeAll("D"); // in both groups
        await this.world.probeAll("E"); // in none
      }),
      action("groupBelief", { group: Gen.choice(["X", "Y"] as const), who: Gen.choice(WHOS) }, async ({ group, who }) => {
        await this.world.ingestBelief("A", "group", 1, false, group);
        await this.world.probeAll(who);
      }),
      action("membership", { who: Gen.choice(["A", "B", "C", "D", "E"] as const), group: Gen.choice(["X", "Y"] as const), on: Gen.bool(), probe: Gen.choice(WHOS) }, async ({ who, group, on, probe }) => {
        await this.world.setMember(who, group, on);
        await this.world.probeAll(who); // the affected viewer, on the very next request
        await this.world.probeAll(probe);
      }),
      action("deleteGroup", { group: Gen.choice(["X", "Y"] as const), revert: Gen.bool(), who: Gen.choice(WHOS) }, async ({ group, revert, who }) => {
        this.world.deleteGroup(group);
        await this.world.probeAll(who); // orphaned: readable by the author alone, before any reconcile
        if (revert) {
          await this.world.revertGroup(group);
          await this.world.probeAll(who);
        }
      }),
      action("read", { who: Gen.choice(WHOS) }, async ({ who }) => {
        await this.world.probeAll(who);
      }),
    ];
  }

  check(c: C) {
    // Static liveness: every registry entry / scanned tool, route and wiki list is a registered probe name (scans not empty).
    const required = requiredProbes();
    const names = (r: string) => required.filter((x) => x.registry === r).map((x) => x.name).sort().join(",");
    c.verify(names("mcpTools") === "knowhow_fetch,knowhow_my_memories,knowhow_reflect,knowhow_related,knowhow_search,knowhow_sources", `MCP tool scan found: ${names("mcpTools")}`);
    c.verify(names("notesRoutes") === "list,note", `notes route scan found: ${names("notesRoutes")}`);
    for (const { registry, name } of required) c.verify((PROBES[registry] as readonly string[]).includes(name), `${registry}.${name} has no probe`);
    const problems = [...this.world.problems, ...this.world.liveness()];
    c.verify(problems.length === 0, problems.slice(0, 5).join(" | "));
    flips.runs++;
    flips.group += this.world.ran.get("flipGroup") ?? 0;
  }
}

// NEGATIVE CONTROL: the same checker over a world with a deliberately unfiltered chunk read must FLAG it; this law passes
// only when the leak is detected, and a clean read in the same world is not flagged.
class MemoryViewerNegativeControlLaw extends Law {
  tx?: Tx;
  world = new MemoryViewerWorld({ unfilteredProbe: true });

  override async beforeRun() {
    this.tx = await openTx();
    this.world = new MemoryViewerWorld({ unfilteredProbe: true });
    await this.world.setup(this.tx.pool);
    await this.world.ingest("A", "private", 2, true);
    await this.world.ingest("B", "org", 1, false);
    await this.world.probeAll("B");
  }
  override async afterRun() {
    await this.tx?.rollback();
  }
  override runs() {
    return 1;
  }
  override maxActions() {
    return 1;
  }
  given() {}
  actions() {
    return [action("noop", {}, async () => {})];
  }
  check(c: C) {
    c.verify(this.world.problems.some((p) => p.includes("UNFILTERED")), "the law did not flag a deliberately unfiltered read");
    c.verify(this.world.problems.every((p) => p.includes("UNFILTERED")), `the filtered surfaces reported ${this.world.problems.filter((p) => !p.includes("UNFILTERED")).join(" | ")}`);
  }
}

// TRUTH TABLE (plan-memory-groups.md "Law test extension plan" 2): a fixed world pins the model itself, so the random law above
// cannot pass by the oracle and the database sharing one mistake. Group X = {A, C, D}, group Y = {B, D}, E in none.
class MemoryViewerGroupTruthTableLaw extends Law {
  tx?: Tx;
  world = new MemoryViewerWorld();
  async build() {
    this.tx = await openTx();
    this.world = new MemoryViewerWorld();
    await this.world.setup(this.tx.pool);
    await this.world.ingestGroup("A", "X", 2, true); // X note by A
    await this.world.ingestGroup("B", "Y", 1, true); // Y note by B
    await this.world.ingest("B", "org", 1, false);
    await this.world.ingest("A", "private", 1, false);
    await this.world.ingestBelief("A", "group", 1, false, "X"); // a stored group belief: audience X only
    await this.world.ingestForeign("A", "group", "X"); // another tenant's group note under THIS tenant's group id: never readable here
    await this.world.ingestForeign("B", "group", "Y");
  }
  override async beforeRun() {
    await this.build();
  }
  override async afterRun() {
    await this.tx?.rollback();
  }
  override runs() {
    return 1;
  }
  override maxActions() {
    return 1;
  }
  given() {}
  actions() {
    return [action("scenario", {}, async () => { await this.scenario(); })];
  }
  fails: string[] = [];
  check(c: C) {
    c.verify(this.fails.length === 0, this.fails.slice(0, 5).join(" | "));
  }
  private async scenario() {
    const c = { verify: (ok: boolean, msg: string) => { if (!ok) this.fails.push(msg); } };
    // [notes readable, beliefs readable] expected per viewer. org note = 1 for everyone with a viewer (and for none/unresolvable).
    const expected: Record<Who, [number, number]> = {
      A: [1 + 1 + 1, 1], // X note (own + member), org, own private
      B: [1 + 1, 0], // Y note, org
      C: [1 + 1, 1], // X note, org
      D: [1 + 1 + 1, 1], // X note, Y note, org
      E: [1, 0], // org only: a member of no group sees no group note
      none: [1, 0],
      unresolvable: [1, 0],
    };
    for (const who of WHOS) {
      await this.world.probeAll(who);
      c.verify(this.world.readableNotes(who) === expected[who][0], `model: ${who} should read ${expected[who][0]} notes, model says ${this.world.readableNotes(who)}`);
      c.verify(this.world.readableBeliefs(who) === expected[who][1], `model: ${who} should read ${expected[who][1]} beliefs, model says ${this.world.readableBeliefs(who)}`);
    }
    // Revocation is immediate: remove D from X, then C leaves, then the group is deleted and finally reverted to private.
    await this.world.setMember("D", "X", false);
    await this.world.probeAll("D");
    c.verify(this.world.readableNotes("D") === 1 + 1, "D, removed from X, still reads X's note");
    await this.world.setMember("C", "X", false);
    await this.world.probeAll("C");
    c.verify(this.world.readableNotes("C") === 1, "C, removed from X, still reads X's note");
    this.world.deleteGroup("X");
    for (const who of WHOS) await this.world.probeAll(who);
    c.verify(this.world.readableNotes("A") === 3 && this.world.readableNotes("B") === 2, "after group delete only the author keeps the note");
    await this.world.revertGroup("X");
    for (const who of WHOS) await this.world.probeAll(who);
    c.verify(this.world.readableBeliefs("A") === 0, "a deleted group's belief must be gone after the revert");
    this.fails.push(...this.world.problems, ...this.world.liveness());
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new MemoryViewerIsolationLaw());
  afterAll(() => {
    // Liveness: a generator that never shares/unshares/retargets a note across groups would pass the flipGroup probes vacuously.
    if (flips.runs > 0) expect(flips.group, "no group share/unshare flip ever ran").toBeGreaterThan(0);
  });
  lawTest(() => new MemoryViewerNegativeControlLaw());
  lawTest(() => new MemoryViewerGroupTruthTableLaw());
} else {
  it.skip(`memory_viewer_isolation law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}

