// lexlegis law, DATABASE-BACKED: lifecycle deletion is proven BY RETRIEVAL (plan-agent-memory.md Phase 3, laws HL3 and LL3;
// spec-shared-memory.md Phase 3 decisions, R15). Two members (A, B) of one tenant write `private` and `org` notes, some
// already expired, some not; a second tenant holds notes under the SAME member ids. Random steps then run the REAL use cases:
//   - ExpireStaleNotes at a chosen time (every author, private included, only notes at or before it),
//   - ForgetAllNotes for one member (own notes only, confirm must be the literal `true`, a repeat queues nothing),
//   - ForgetAllNotes with privateOnly, which is exactly what member removal calls (private notes go, org notes stay),
// each queueing deletes that the REAL DeleteDocument then applies. After every step every read surface is probed as A, B, no
// viewer (wiki/export shape) and an unresolvable viewer, enumerated by memory-viewer-world.ts from the read-surface registries
// (search dense and lexical, fetch of document/chunk/proposition refs, related, hit-source, wiki lists, catalog count/exists/
// find/list, notes routes, MCP my_memories). Deleted notes must be absent everywhere, NOT_FOUND exactly like an unknown id;
// survivors must still be readable by whoever could read them (the exact-set probes); and, as an integration-level check,
// no document, chunk, proposition, embedding or fact_context row of a deleted note remains. The queued set must equal the model's
// expected set, so another author, tenant or visibility being touched, or a note being missed, fails.
// LIMITS (erasure): this proves LOGICAL absence through the store's own reads. It does NOT claim physical erasure: Postgres
// leaves dead tuples until VACUUM and rows persist in WAL, replicas and backups until rotation (see spec-shared-memory.md).
// Delete-vs-pending-upsert ordering and the inbox rows are covered in agent-notes-delivery-and-forget / -share-forget-ordering.
//
// Runs only against a dedicated test database (rule-testing rule 10): see db/db-support.ts.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { afterAll, expect, it } from "vitest";

import { openTx, testDatabaseGate } from "./db/db-support.ts";
import { MemoryViewerWorld, WHOS } from "./support/memory-viewer-world.ts";

// "Expired" is relative to the sweep clock (2100): a date in the real future, because reads now hide a note once the DATABASE clock passes expires_at.
const PAST = "2099-01-01T00:00:00Z";
const FUTURE = "2200-01-01T00:00:00Z";
const totals = { expire: 0, forgetAll: 0, removal: 0, noops: 0, groupNotes: 0, probesAfterDelete: 0, runs: 0 };

class ExpiryForgetRetrievalLaw extends Law {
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
    return 25;
  }
  override maxActions() {
    return 12;
  }
  given() {}

  private async step(who: (typeof WHOS)[number], run: () => Promise<void>) {
    await run();
    await this.world.probeAll(who);
  }

  actions() {
    const who = Gen.choice(WHOS);
    const owner = Gen.choice(["A", "B"] as const);
    return [
      action("write", { owner, visibility: Gen.choice(["private", "org"] as const), chunks: Gen.int(1, 2), props: Gen.bool(), expired: Gen.bool(), who }, ({ owner, visibility, chunks, props, expired, who }) =>
        this.step(who, () => this.world.ingest(owner, visibility, chunks, props, expired ? PAST : FUTURE)),
      ),
      // Group notes (plan-memory-groups.md; the lifecycle paths run over them too): written by a current member, expired or not, with live
      // membership changes in between. Expiry and forget-all delete them for every reader; the member-removal purge (privateOnly) leaves them
      // readable by the group's CURRENT members only, never by a removed one or a non-member (the world's group-aware oracle and probes).
      action("writeGroup", { owner, group: Gen.choice(["X", "Y"] as const), chunks: Gen.int(1, 2), props: Gen.bool(), expired: Gen.bool(), who }, ({ owner, group, chunks, props, expired, who }) =>
        this.step(who, async () => { await this.world.ingestGroup(owner, group, chunks, props, expired ? PAST : FUTURE); }),
      ),
      action("membership", { member: Gen.choice(["A", "B", "C", "D", "E"] as const), group: Gen.choice(["X", "Y"] as const), on: Gen.bool(), who }, ({ member, group, on, who }) =>
        this.step(who, async () => { await this.world.setMember(member, group, on); await this.world.probeAll(member); }),
      ),
      action("foreignWrite", { owner, visibility: Gen.choice(["private", "org"] as const), who }, ({ owner, visibility, who }) => this.step(who, () => this.world.ingestForeign(owner, visibility))),
      // A sweep before the future date expires only the PAST notes; after it, everything.
      action("expire", { late: Gen.bool(), who }, ({ late, who }) => this.step(who, () => this.world.expire(late ? "2300-01-01T00:00:00Z" : "2100-01-01T00:00:00Z"))),
      action("forgetAll", { owner, who }, ({ owner, who }) => this.step(who, () => this.world.forgetAll(owner, true))),
      action("removeMember", { owner, who }, ({ owner, who }) => this.step(who, () => this.world.forgetAll(owner, true, true))),
      // Anything but the literal true deletes nothing.
      action("unconfirmed", { owner, confirm: Gen.choice<unknown>([false, "true", 1, undefined, null]), who }, ({ owner, confirm, who }) => this.step(who, () => this.world.forgetAll(owner, confirm))),
      action("read", { who }, ({ who }) => this.step(who, async () => {})),
    ];
  }

  async check(c: C) {
    // Final sweep as every viewer, so each registry probe (member-only ones included) has run against the surviving and the deleted notes.
    for (const who of WHOS) await this.world.probeAll(who);
    const problems = [...this.world.problems, ...this.world.liveness()];
    c.verify(problems.length === 0, problems.slice(0, 5).join(" | "));
    totals.runs++;
    for (const k of ["expire", "forgetAll", "removal", "noops", "groupNotes"] as const) totals[k] += this.world.deleted[k];
    totals.probesAfterDelete += (this.world.ran.get("gone:fetch") ?? 0) + (this.world.ran.get("gone:catalog") ?? 0);
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new ExpiryForgetRetrievalLaw());
  afterAll(() => {
    // Liveness: a world that never deleted through one of the paths, or never probed a deleted note, would pass vacuously.
    // Skipped when a --law filter kept this law from running.
    if (totals.runs > 0) {
      expect(totals.expire).toBeGreaterThan(0);
      expect(totals.forgetAll).toBeGreaterThan(0);
      expect(totals.removal).toBeGreaterThan(0);
      expect(totals.noops).toBeGreaterThan(0);
      expect(totals.groupNotes, "no group note was ever deleted by a lifecycle path").toBeGreaterThan(0);
      expect(totals.probesAfterDelete).toBeGreaterThan(0);
    }
  });
} else if (process.env.CI === "true") {
  // Review F3: the lifecycle erasure proof must not silently become a skip in CI.
  it("agent_notes_expiry_forget_retrieval needs a dedicated test database in CI", () => {
    throw new Error(`test database gate closed in CI: ${gate.reason}`);
  });
} else {
  it.skip(`agent_notes_expiry_forget_retrieval law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
