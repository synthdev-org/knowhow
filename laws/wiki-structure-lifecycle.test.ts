// lexlegis law W1: wiki structure lifecycle (observe -> reconcile -> approve/reject).
// Model: the wiki's page/redirect tables must stay consistent however the reviewer drives
// ReconcileStructure/ApproveStructureChange. The oracle is the table invariants plus "repeated
// reconcile+approve rounds reach a state where reconcile proposes nothing within a small bound".
//
// Store: the shared fake (packages/wiki/src/app/fakes.ts) is reused but wrapped, because it lacks
// two real-store behaviours (adapters/postgres/pg-structure-store.ts + migrations 0002/0003):
//   - UNIQUE(tenant_id, slug) on pages, and the whole approve rolling back when it is violated;
//   - approve order DELETE retired -> INSERT pages -> redirect upsert ON CONFLICT(old_slug) (the fake
//     inserts first, then deletes, and appends duplicate redirects);
//   - listObservations ORDER BY observed_at DESC (the fake has a constant timestamp, so it returns
//     the OLDEST first and would hand reconcile a stale "latest" observation).
// The wrapper is a faithful restatement of that SQL; it is not independent of it.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ApproveStructureChange } from "../packages/wiki/src/app/approve-structure-change.ts";
import { createFakeStructureStore, emptySignature, fakeCandidateGrouping, seedObservation, seedPage } from "../packages/wiki/src/app/fakes.ts";
import { ReconcileStructure } from "../packages/wiki/src/app/reconcile-structure.ts";
import { RejectStructureChange } from "../packages/wiki/src/app/reject-structure-change.ts";
import type { StructureStore } from "../packages/wiki/src/domain/ports.ts";

const T = "t";
const ent = (n: number) => `e${n}`;
const range = (start: number, len: number) => Array.from({ length: len }, (_, i) => ent(start + i));

const MAX_ROUNDS = 3;

class DuplicateSlugError extends Error {}

function hardenedStore() {
  const fake = createFakeStructureStore();
  const { state } = fake;
  const store: StructureStore & { state: typeof state } = {
    ...fake,
    state,
    listObservations: async (tenantId, opts) => {
      const all = state.observations.filter((o) => o.tenantId === tenantId).reverse();
      return opts?.limit !== undefined ? all.slice(0, opts.limit) : all;
    },
    approveStructureChange: async (tenantId, input) => {
      const index = state.proposals.findIndex((p) => p.tenantId === tenantId && p.id === input.proposalId);
      if (index === -1) throw new Error("no proposal");
      const savedPages = [...state.pages];
      const savedRedirects = [...state.redirects];
      try {
        for (const id of input.retiredPageIds) {
          const i = state.pages.findIndex((p) => p.id === id && p.tenantId === tenantId);
          if (i !== -1) state.pages.splice(i, 1);
        }
        for (const page of input.pages) {
          if (state.pages.some((p) => p.tenantId === tenantId && p.slug === page.slug)) {
            throw new DuplicateSlugError(`duplicate live slug "${page.slug}"`);
          }
          await fake.upsertPage(tenantId, page);
        }
        for (const r of input.redirects) {
          const existing = state.redirects.find((x) => x.tenantId === tenantId && x.oldSlug === r.oldSlug);
          if (existing) existing.newSlug = r.newSlug;
          else await fake.writeRedirect(tenantId, r);
        }
      } catch (e) {
        state.pages.splice(0, state.pages.length, ...savedPages);
        state.redirects.splice(0, state.redirects.length, ...savedRedirects);
        throw e;
      }
      const updated = { ...state.proposals[index]!, status: "approved" as const, reviewedBy: input.reviewedBy, reviewedAt: "x" };
      state.proposals[index] = updated;
      return updated;
    },
  };
  return store;
}

class WikiStructureLifecycleLaw extends Law {
  store!: ReturnType<typeof hardenedStore>;
  reconcile!: ReconcileStructure;
  approve!: ApproveStructureChange;
  reject!: RejectStructureChange;
  fresh: string | null = null; // id of the proposal that was made against the current state
  runs_ = 0;
  violations: string[] = [];
  maxLen = 6;
  seedSlugs: string[] = ["community-1", "community-2", "community-1-hub", "community-1-1", "misc"];

  given() {
    this.store = hardenedStore();
    this.reconcile = new ReconcileStructure({
      structureStore: this.store,
      config: { window: 1, minPersistence: 0.75, jaccardMin: 0.5, shallowMinMembers: 2, overloadMaxMembers: 3 },
    });
    this.approve = new ApproveStructureChange({ structureStore: this.store });
    this.reject = new RejectStructureChange({ structureStore: this.store });
    this.fresh = null;
    this.runs_ = 0;
    this.violations = [];
  }

  actions() {
    return [
      action(
        "observe",
        { aLen: Gen.int(1, this.maxLen), withB: Gen.bool(), gap: Gen.int(0, 2), bLen: Gen.int(1, this.maxLen) },
        ({ aLen, withB, gap, bLen }) => {
          const groupings = [fakeCandidateGrouping("community:1", range(0, aLen))];
          if (withB) groupings.push(fakeCandidateGrouping("community:2", range(aLen + gap, bLen)));
          seedObservation(this.store.state, T, { rerunRef: `r${this.runs_++}`, groupings, signature: emptySignature() });
          this.fresh = null;
        },
      ),
      action(
        "seedPage",
        {
          slug: Gen.choice(this.seedSlugs),
          start: Gen.int(0, 4),
          len: Gen.int(1, this.maxLen),
          origin: Gen.choice(["manual", "reconciled"] as const),
        },
        ({ slug, start, len, origin }) => {
          if (this.store.state.pages.some((p) => p.slug === slug)) return; // UNIQUE(tenant_id, slug)
          if (this.store.state.redirects.some((r) => r.oldSlug === slug)) return; // retired slugs are not hand-reusable
          seedPage(this.store.state, T, { kind: "cluster", slug, memberEntityIds: range(start, len), origin });
          this.fresh = null;
        },
      ),
      action("reconcile", {}, async () => {
        const p = await this.reconcile.execute(T);
        this.fresh = p?.id ?? null;
      }).when(() => this.fresh === null),
      action("approveFresh", {}, async () => {
        const id = this.fresh!;
        this.fresh = null;
        try {
          await this.approve.execute(T, id, "u");
        } catch (e) {
          if (e instanceof DuplicateSlugError) {
            this.violations.push(`approve violated UNIQUE(tenant_id, slug): ${e.message}`);
            return;
          }
          throw e;
        }
        // Converges: a few more reconcile+approve rounds must reach "nothing to propose".
        for (let round = 0; round < MAX_ROUNDS; round++) {
          const next = await this.reconcile.execute(T);
          if (!next) return;
          try {
            await this.approve.execute(T, next.id, "u");
          } catch (e) {
            if (!(e instanceof DuplicateSlugError)) throw e;
            this.violations.push(`approve violated UNIQUE(tenant_id, slug): ${e.message}`);
            return;
          }
        }
        this.violations.push(`no fixed point: reconcile still proposing after ${MAX_ROUNDS} further rounds`);
      }).when(() => this.fresh !== null),
      action("rejectFresh", {}, async () => {
        await this.reject.execute(T, this.fresh!, "u");
        this.fresh = null;
      }).when(() => this.fresh !== null),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations[0] ?? "");
    const { pages, redirects } = this.store.state;
    const slugs = pages.map((p) => p.slug);
    c.verify(new Set(slugs).size === slugs.length, `live page slugs not unique: ${slugs.join(",")}`);
    for (const r of redirects) {
      c.verify(r.oldSlug !== r.newSlug, `self-redirect ${r.oldSlug} -> ${r.newSlug}`);
      c.verify(!slugs.includes(r.oldSlug), `redirect old slug "${r.oldSlug}" is also a live page slug`);
    }
  }
}

lawTest(() => new WikiStructureLifecycleLaw());
