// Shared body of the Phase 2 conventions law (plan-codebase-conventions.md "Laws", Phase 2): over any sequence of
// sensitivity edits, publishes, reconcile ticks and injected failures (the sensitivity lookup, the document write, a
// crash between the write and the run record):
//   1. a failed run never alters the last published profile (it stays byte-identical), except that the profile is
//      REMOVED, never replaced, when the failure is the fail-closed one (a failed sensitivity lookup, or a failed write
//      while the old profile is looser than its container);
//   2. a profile is never less restrictive than its container after the run or the next reconcile tick, and a failed
//      lookup never publishes (it never defaults to `internal`).
// The REAL PublishProfile and ReconcileProfiles run over whichever ports the subclass supplies: in-memory fakes
// (laws/conventions-publication.test.ts, always runs) or the real DocumentIngest + Postgres (laws/db/, only against a
// dedicated test database). Failure injection wraps the ports, so it is identical in both.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";

import { PublishProfile } from "../../packages/conventions/src/app/publish-profile.ts";
import { ReconcileProfiles } from "../../packages/conventions/src/app/reconcile-profiles.ts";
import type { ConventionRunStore } from "../../packages/conventions/src/domain/ports.ts";
import type { ProfileEvidence } from "../../packages/conventions/src/domain/render-profile.ts";
import { profileSourceId } from "../../packages/conventions/src/domain/profile-identity.ts";
import { RecordingLog } from "../../packages/conventions/src/testing/in-memory.ts";

export const LEVELS = ["public", "internal", "restricted", "confidential"] as const;
export type Level = (typeof LEVELS)[number];
export const CONTAINERS = [
  { repo: "acme/a", branch: "main" },
  { repo: "acme/b", branch: "main" },
] as const;
const rank = (l: string) => LEVELS.indexOf(l as Level);

type Ingest = ConstructorParameters<typeof ReconcileProfiles>[0]["ingest"];
type Reader = ConstructorParameters<typeof ReconcileProfiles>[0]["reader"];

export interface ConventionsWorld {
  tenantId: string;
  ingest: Ingest;
  reader: Reader;
  store: ConventionRunStore;
  /** Makes container `i`'s most restrictive sensitivity `level` (it exists, with documents, from the start). */
  setSensitivity(i: number, level: Level): Promise<void>;
  /** What is searchable for container `i`'s profile: its stamp and exact content, or null. */
  profile(i: number): Promise<{ sensitivity: string; content: string } | null>;
}

export abstract class ConventionsLaw extends Law {
  w!: ConventionsWorld;
  lookupFails = false;
  indexFails = false;
  recordCrashArmed = false;
  level: Level[] = ["internal", "internal"];
  version = 0;
  problems: string[] = [];
  publisher!: PublishProfile;
  reconciler!: ReconcileProfiles;

  protected abstract world(): Promise<ConventionsWorld>;

  override async beforeRun() {
    this.w = await this.world();
    this.lookupFails = false;
    this.indexFails = false;
    this.recordCrashArmed = false;
    this.version = 0;
    this.problems = [];
    this.level = ["internal", "internal"];
    for (let i = 0; i < CONTAINERS.length; i++) await this.w.setSensitivity(i, "internal");
    const ingest: Ingest = {
      indexDocument: (input) => (this.indexFails ? Promise.reject(new Error("injected: document write failed")) : this.w.ingest.indexDocument(input)),
      deleteDocument: (t, s, id) => this.w.ingest.deleteDocument(t, s, id),
      listDocumentRefs: (t, s) => this.w.ingest.listDocumentRefs(t, s),
    };
    const reader: Reader = {
      listContainers: (t) => this.w.reader.listContainers(t),
      readMetadata: (scope, max) => (this.lookupFails ? Promise.reject(new Error("injected: sensitivity lookup failed")) : this.w.reader.readMetadata(scope, max)),
    };
    const store: ConventionRunStore = {
      get: (t, p) => this.w.store.get(t, p),
      list: (t) => this.w.store.list(t),
      bumpEpoch: (t, p, r, b) => this.w.store.bumpEpoch(t, p, r, b),
      upsert: (t, patch) => {
        if (this.recordCrashArmed) {
          this.recordCrashArmed = false;
          return Promise.reject(new Error("injected: crash before the run was recorded"));
        }
        return this.w.store.upsert(t, patch);
      },
    };
    const log = new RecordingLog();
    this.publisher = new PublishProfile({ ingest, reader, store, log });
    this.reconciler = new ReconcileProfiles({ ingest, reader, store, log, tenants: { listCreatedBefore: async () => [{ id: this.w.tenantId, createdAt: new Date(0) }] } });
  }

  given() {}
  override runs() { return 150; }
  override maxActions() { return 30; }

  private evidence(tag: string): ProfileEvidence {
    return {
      frameworks: [{ kind: "language", name: tag, proofPath: "tsconfig.json" }],
      packageLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] },
      layerLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] },
      measured: [],
      packageGraph: { packages: 0, edges: 0, cycles: [] },
      stats: { filesConsidered: 1, filesParsed: 1, truncated: false, skipped: [] },
    };
  }

  /** The invariant that must hold once a run or a reconcile tick has finished. */
  private async notLooser(i: number, when: string) {
    const p = await this.w.profile(i);
    if (p !== null && rank(p.sensitivity) < rank(this.level[i]!)) this.problems.push(`${when}: profile of container ${i} is ${p.sensitivity}, container is ${this.level[i]}`);
  }

  actions() {
    const pick = { i: Gen.int(0, CONTAINERS.length - 1) };
    return [
      action("setSensitivity", { ...pick, level: Gen.choice([...LEVELS]) }, async ({ i, level }) => {
        this.level[i] = level;
        await this.w.setSensitivity(i, level);
      }),
      action("failLookup", { on: Gen.bool() }, async ({ on }) => void (this.lookupFails = on)),
      action("failWrite", { on: Gen.bool() }, async ({ on }) => void (this.indexFails = on)),
      action("armRecordCrash", {}, async () => void (this.recordCrashArmed = true)),
      action("publish", pick, async ({ i }) => {
        const c = CONTAINERS[i]!;
        const tag = `v${++this.version}`;
        const before = await this.w.profile(i);
        const crashArmed = this.recordCrashArmed;
        // A document with no `published` run row (the crash window), or a row claiming a looser level than the container, is not trusted: it is removed.
        const priorRow = await this.w.store.get(this.w.tenantId, profileSourceId(c.repo, c.branch));
        const unverifiable = priorRow === null || priorRow.status !== "published" || (priorRow.sensitivity !== null && rank(priorRow.sensitivity) < rank(this.level[i]!)); // a row claiming a looser level is trusted over the document
        let outcome: string | null = null;
        let threw = false;
        try {
          outcome = (await this.publisher.execute({ tenantId: this.w.tenantId, scope: { tenantId: this.w.tenantId, repo: c.repo, branch: c.branch, excludePathRegexes: [] }, evidence: this.evidence(tag) })).outcome;
        } catch {
          threw = true;
        }
        const after = await this.w.profile(i);
        const unchanged = before === null ? after === null : after !== null && after.content === before.content && after.sensitivity === before.sensitivity;
        const removed = after === null;
        const replaced = after !== null && after.content.includes(tag);
        const stampWasLooser = before !== null && rank(before.sensitivity) < rank(this.level[i]!);
        if (threw && !(unchanged || (removed && before !== null && (stampWasLooser || this.lookupFails || unverifiable)) || (replaced && crashArmed))) {
          this.problems.push(`failed publish altered the profile of container ${i} (before=${before?.sensitivity ?? "none"}, after=${after?.sensitivity ?? "none"})`);
        }
        if (!threw && outcome === "publish_unavailable" && after !== null) this.problems.push(`lookup failed but a profile of container ${i} is still searchable`);
        if (!threw && outcome === "published" && !replaced) this.problems.push(`published but container ${i}'s profile does not carry the new content`);
        await this.notLooser(i, "after publish");
        this.recordCrashArmed = false;
      }),
      action("reconcile", {}, async () => {
        await this.reconciler.execute();
        for (let i = 0; i < CONTAINERS.length; i++) {
          await this.notLooser(i, "after reconcile tick");
          if (this.lookupFails && (await this.w.profile(i)) !== null) this.problems.push(`lookup failed but container ${i}'s profile survived the reconcile tick`);
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}
