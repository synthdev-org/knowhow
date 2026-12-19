// Phase 4 conventions laws (plan-codebase-conventions.md "Laws", Phase 4, re-scoped for deterministic generation: no model call,
// so the budget and daily-cap halves of the original law are vacuous and not asserted). Over any order of ticks, retries,
// restarts, flag changes, container edits, purges, failures, time passing and runs that hang past their timeout or are purged
// mid-flight, the REAL RunConventions + PublishProfile over in-memory ports must satisfy:
//   1. An unchanged commit never starts a run: when a container's content and sensitivity equal what its published profile was
//      last generated from (and it has not been purged), no scheduled run (evidence stage) starts for it.
//   2. A run never publishes after its epoch is cancelled or after it timed out: once the run has timed out or been purged, no
//      document write happens for it, even when its evidence finishes later.
//   3. Two runners (a scheduler and a CLI, or two servers) racing for one container never both run it: at most one evidence stage
//      is in flight per container at any time, and the loser is skipped with `lease_held`.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";

import { PublishProfile } from "../../packages/conventions/src/app/publish-profile.ts";
import { RunConventions } from "../../packages/conventions/src/app/run-conventions.ts";
import type { EvidenceBundle } from "../../packages/conventions/src/app/build-deterministic-evidence.ts";
import { profileSourceId } from "../../packages/conventions/src/domain/profile-identity.ts";
import type { ConventionRunStore } from "../../packages/conventions/src/domain/ports.ts";
import { EMPTY_EVIDENCE, FakeIngest, FakeReader, InMemoryRunStore, RecordingLog } from "../../packages/conventions/src/testing/in-memory.ts";

const TENANT = "t-generation";
const CONTAINERS = [
  { repo: "acme/a", branch: "main" },
  { repo: "acme/b", branch: "main" },
] as const;
const LEVELS = ["public", "internal", "restricted", "confidential"] as const;
const BUNDLE: EvidenceBundle = { ...EMPTY_EVIDENCE, frameworks: [...EMPTY_EVIDENCE.frameworks], measured: [], idioms: [], contextDefaults: null, stats: { filesConsidered: 1, filesRead: 1, filesParsed: 1, filesFailed: 0, truncated: false, skipped: [], redactions: {} } };
const HOUR = 3_600_000;
const tick = () => new Promise<void>((r) => setImmediate(r));

export class ConventionsGenerationLaw extends Law {
  store!: ConventionRunStore & InMemoryRunStore;
  ingest!: FakeIngest;
  reader!: FakeReader;
  runner!: RunConventions;
  clock = 0;
  enabled = true;
  version: number[] = [];
  level: (typeof LEVELS)[number][] = [];
  /** What container i's published profile was last generated from; null = none (never run, or purged). */
  lastGood: ({ version: number; level: string } | null)[] = [];
  failEvidence = false;
  hang = false;
  pending: (() => void)[] = [];
  inFlight: number[] = [];
  problems: string[] = [];

  private build(timeoutMs: number) {
    const log = new RecordingLog();
    const publish = new PublishProfile({ ingest: this.ingest, reader: this.reader, store: this.store, log, now: () => new Date(this.clock) });
    this.runner = new RunConventions({
      evidence: {
        execute: async (scope) => {
          const i = CONTAINERS.findIndex((c) => c.repo === scope.repo);
          const good = this.lastGood[i];
          // Law 1, checked where a run actually starts.
          if (good && good.version === this.version[i] && good.level === this.level[i]) this.problems.push(`a run started for unchanged container ${i}`);
          this.inFlight[i]!++;
          if (this.inFlight[i]! > 1) this.problems.push(`two evidence stages ran at once for container ${i}`);
          try {
          if (this.failEvidence) throw new Error("injected: evidence failed");
          if (this.hang) await new Promise<void>((r) => this.pending.push(r));
          return BUNDLE;
          } finally {
            this.inFlight[i]!--;
          }
        },
      },
      publish,
      reader: this.reader,
      store: this.store,
      log,
      now: () => new Date(this.clock),
      enabled: this.enabled,
      tenantIds: [TENANT],
      runTimeoutMs: timeoutMs,
      heartbeatTimer: () => ({ cancel: () => {} }),
    });
  }

  private publish(i: number) {
    this.reader.setFiles(CONTAINERS[i]!.repo, CONTAINERS[i]!.branch, { "package.json": `v${this.version[i]}`, "src/a.ts": `v${this.version[i]}` });
  }

  override async beforeRun() {
    this.store = new InMemoryRunStore();
    this.ingest = new FakeIngest();
    this.reader = new FakeReader();
    this.clock = Date.parse("2026-12-18T00:00:00Z");
    this.enabled = true;
    this.failEvidence = false;
    this.hang = false;
    this.pending = [];
    this.inFlight = CONTAINERS.map(() => 0);
    this.problems = [];
    this.version = CONTAINERS.map(() => 0);
    this.level = CONTAINERS.map(() => "internal");
    this.lastGood = CONTAINERS.map(() => null);
    CONTAINERS.forEach((c, i) => {
      this.reader.set(c.repo, c.branch, "internal");
      this.publish(i);
    });
    this.build(60_000);
  }

  given() {}
  override runs() { return 150; }
  override maxActions() { return 30; }

  private async sweep() {
    const results = await this.runner.runTenant(TENANT);
    for (const r of results) {
      const i = CONTAINERS.findIndex((c) => c.repo === r.repo);
      if (r.outcome === "published") this.lastGood[i] = { version: this.version[i]!, level: this.level[i]! };
    }
  }

  /** A hanging run on container i that is then timed out (or purged); the evidence is released afterwards. Nothing may be written for it. */
  private async hungRun(i: number, how: "timeout" | "purge") {
    const c = CONTAINERS[i]!;
    this.clock += 25 * HOUR; // past the 24 h window and any failure backoff, so the container is due once its content changes
    this.version[i]!++;
    this.publish(i);
    this.build(how === "timeout" ? 1 : 60_000);
    this.hang = true;
    const writesBefore = this.ingest.indexCalls;
    const running = this.runner.runContainer(TENANT, c);
    for (let n = 0; n < 20 && this.pending.length === 0; n++) await tick(); // the run reached its evidence stage (or was declined)
    if (how === "purge") {
      await this.store.bumpEpoch(TENANT, profileSourceId(c.repo, c.branch), c.repo, c.branch);
      this.lastGood[i] = null;
      this.release(); // the evidence finishes AFTER the purge
      await running;
    } else {
      await running; // the 1 ms run timeout resolves it while the evidence is still pending
      this.release(); // the evidence finishes AFTER the timeout
    }
    for (let n = 0; n < 5; n++) await tick();
    this.hang = false;
    this.build(60_000);
    if (this.ingest.indexCalls !== writesBefore) this.problems.push(`a ${how === "timeout" ? "timed-out" : "purged"} run wrote a document for container ${i}`);
  }

  /** Two runners start the same due container together while its evidence is slow: exactly one may run it. */
  private async racingRunners(i: number, manual: boolean) {
    const c = CONTAINERS[i]!;
    this.clock += 25 * HOUR;
    this.version[i]!++;
    this.publish(i);
    this.hang = true;
    const racers = [this.runner.runContainer(TENANT, c), this.runner.runContainer(TENANT, c, { manual })];
    for (let n = 0; n < 20 && this.pending.length === 0; n++) await tick();
    this.release();
    for (let n = 0; n < 5; n++) await tick();
    this.hang = false;
    const results = await Promise.all(racers);
    if (results.filter((r) => r.detail === "lease_held").length > 1) this.problems.push(`both racing runners were refused for container ${i}`);
    if (results.some((r) => r.outcome === "published")) this.lastGood[i] = { version: this.version[i]!, level: this.level[i]! };
  }

  private release() {
    for (const r of this.pending.splice(0)) r();
  }

  actions() {
    const pick = { i: Gen.int(0, CONTAINERS.length - 1) };
    return [
      action("tick", {}, async () => this.sweep()),
      action("retryTwice", {}, async () => { await this.sweep(); await this.sweep(); }),
      action("restart", {}, async () => this.build(60_000)),
      action("setFlag", { on: Gen.bool() }, async ({ on }) => { this.enabled = on; this.build(60_000); }),
      action("editContent", pick, async ({ i }) => { this.version[i]!++; this.publish(i); }),
      action("setSensitivity", { ...pick, level: Gen.choice([...LEVELS]) }, async ({ i, level }) => {
        this.level[i] = level;
        this.reader.set(CONTAINERS[i]!.repo, CONTAINERS[i]!.branch, level);
      }),
      action("advance", { hours: Gen.int(0, 48) }, async ({ hours }) => void (this.clock += hours * HOUR)),
      action("failEvidence", { on: Gen.bool() }, async ({ on }) => void (this.failEvidence = on)),
      action("purge", pick, async ({ i }) => {
        const c = CONTAINERS[i]!;
        const id = profileSourceId(c.repo, c.branch);
        await this.store.bumpEpoch(TENANT, id, c.repo, c.branch);
        await this.ingest.deleteDocument(TENANT, "conventions", id);
        await this.store.upsert(TENANT, { profileId: id, repo: c.repo, branch: c.branch, status: "purged", sourceHashes: null });
        this.lastGood[i] = null;
      }),
      action("racingRunners", { ...pick, manual: Gen.bool() }, async ({ i, manual }) => this.racingRunners(i, manual)),
      action("hungRunTimesOut", pick, async ({ i }) => this.hungRun(i, "timeout")),
      action("hungRunPurged", pick, async ({ i }) => this.hungRun(i, "purge")),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}
