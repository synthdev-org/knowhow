import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_REGENERATE_INTERVAL_MS } from "../domain/caps.js";
import { PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import { EMPTY_EVIDENCE, FakeIngest, FakeReader, InMemoryRunStore, RecordingLog } from "../testing/in-memory.js";
import type { EvidenceBundle } from "./build-deterministic-evidence.js";
import { PublishProfile } from "./publish-profile.js";
import { RunConventions, type RunConventionsDeps } from "./run-conventions.js";

const T = "tenant-a";
const A = { repo: "acme/a", branch: "main" };
const B = { repo: "acme/b", branch: "main" };
const BUNDLE: EvidenceBundle = { ...EMPTY_EVIDENCE, frameworks: [...EMPTY_EVIDENCE.frameworks], measured: [...EMPTY_EVIDENCE.measured], idioms: [], contextDefaults: null, stats: { filesConsidered: 3, filesRead: 3, filesParsed: 3, filesFailed: 0, truncated: false, skipped: [], redactions: {} } };
const files = (n = 0): Record<string, string> => ({ "package.json": "m", ...Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`src/f${i}.ts`, i < n ? "changed" : "h"])) });

let clock = new Date("2026-12-18T00:00:00Z").getTime();
const advance = (ms: number) => void (clock += ms);

function world(over: { enabled?: boolean; tenantIds?: string[]; evidence?: (repo: string) => Promise<EvidenceBundle>; timeoutMs?: number; leaseMs?: number; rulesEnabled?: boolean } = {}) {
  const store = new InMemoryRunStore();
  const ingest = new FakeIngest();
  const reader = new FakeReader();
  const log = new RecordingLog();
  const counts: { name: string; labels?: Record<string, string> }[] = [];
  const observed: string[] = [];
  const evidenceCalls: string[] = [];
  let beat: () => void = () => {};
  const publish = new PublishProfile({ ingest, reader, store, log, now: () => new Date(clock) });
  reader.set(A.repo, A.branch, "internal");
  reader.setFiles(A.repo, A.branch, files());
  const deps: RunConventionsDeps = {
    evidence: { execute: async (scope) => (evidenceCalls.push(scope.repo), over.evidence ? over.evidence(scope.repo) : BUNDLE) },
    publish,
    reader,
    store,
    log,
    metrics: { count: (name, labels) => void counts.push({ name, labels }), observe: (name) => void observed.push(name) },
    now: () => new Date(clock),
    enabled: over.enabled ?? true,
    tenantIds: over.tenantIds ?? [T],
    ...(over.rulesEnabled !== undefined && { rulesEnabled: over.rulesEnabled }),
    runTimeoutMs: over.timeoutMs ?? 1000,
    leaseMs: over.leaseMs ?? 120_000,
    heartbeatMs: 30_000,
    heartbeatTimer: (cb) => ((beat = cb), { cancel: () => void (beat = () => {}) }),
  };
  return { run: new RunConventions(deps), deps, store, ingest, reader, log, counts, observed, evidenceCalls, beat: () => beat(), profileId: profileSourceId(A.repo, A.branch) };
}

beforeEach(() => {
  clock = new Date("2026-12-18T00:00:00Z").getTime();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => vi.useRealTimers());

describe("RunConventions.runContainer", () => {
  it("publishes a new container, records the baseline and releases the lease", async () => {
    const w = world();
    expect(await w.run.runContainer(T, A)).toMatchObject({ outcome: "published", detail: "no_profile" });
    const row = (await w.store.get(T, w.profileId))!;
    expect(row).toMatchObject({ status: "published", outcome: "published", leaseExpiresAt: null, heartbeatAt: null, generatedAt: new Date(clock).toISOString() });
    expect(row.sourceHashes).toEqual({ "package.json": "m", ...Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`src/f${i}.ts`, "h"])) });
    expect(w.ingest.get(T, PROFILE_SOURCE, w.profileId)).toBeDefined();
    expect(w.observed).toContain("conventions_run_duration_seconds");
  });

  it("an unchanged container never starts a run (no evidence, no write), on any later tick", async () => {
    const w = world();
    await w.run.runContainer(T, A);
    const writes = w.ingest.indexCalls;
    for (let i = 0; i < 3; i++) {
      advance(30 * 3_600_000);
      expect(await w.run.runContainer(T, A)).toMatchObject({ outcome: "unchanged", detail: "unchanged" });
    }
    expect(w.evidenceCalls).toHaveLength(1);
    expect(w.ingest.indexCalls).toBe(writes);
    expect(w.counts).toContainEqual({ name: "conventions_runs_total", labels: { outcome: "unchanged" } });
    expect((await w.store.get(T, w.profileId))!.lastCheckedAt).toBe(new Date(clock).toISOString());
  });

  it("a 4% change does not regenerate; 5% does, but only after 24 h; the baseline then moves", async () => {
    const w = world();
    await w.run.runContainer(T, A);
    advance(MIN_REGENERATE_INTERVAL_MS);
    w.reader.setFiles(A.repo, A.branch, files(4));
    expect((await w.run.runContainer(T, A)).detail).toBe("below_threshold");
    w.reader.setFiles(A.repo, A.branch, files(5));
    expect(await w.run.runContainer(T, A)).toMatchObject({ outcome: "published", detail: "content_changed" });
    w.reader.setFiles(A.repo, A.branch, files(20));
    advance(MIN_REGENERATE_INTERVAL_MS - 60_000);
    expect((await w.run.runContainer(T, A)).detail).toBe("min_interval");
    expect(w.evidenceCalls).toHaveLength(2);
  });

  it("a sensitivity change regenerates inside the 24 h window", async () => {
    const w = world();
    await w.run.runContainer(T, A);
    w.reader.set(A.repo, A.branch, "confidential");
    advance(60_000);
    expect(await w.run.runContainer(T, A)).toMatchObject({ outcome: "published", detail: "sensitivity_changed" });
    expect(w.ingest.get(T, PROFILE_SOURCE, w.profileId)!.contextDefaults.sensitivity).toBe("confidential");
  });

  it("manual bypasses the thresholds", async () => {
    const w = world();
    await w.run.runContainer(T, A);
    expect(await w.run.runContainer(T, A, { manual: true })).toMatchObject({ outcome: "published", detail: "manual" });
  });

  it("flag off or tenant not allowlisted: nothing is read or generated, even manual", async () => {
    const off = world({ enabled: false });
    expect(await off.run.runContainer(T, A, { manual: true })).toMatchObject({ outcome: "skipped", detail: "disabled" });
    const other = world({ tenantIds: ["tenant-z"] });
    expect(await other.run.runContainer(T, A, { manual: true })).toMatchObject({ outcome: "skipped", detail: "not_allowlisted" });
    expect(off.evidenceCalls.concat(other.evidenceCalls)).toEqual([]);
    expect(off.ingest.indexCalls + other.ingest.indexCalls).toBe(0);
  });

  it("a purged container regenerates even though its sources are unchanged", async () => {
    const w = world();
    await w.run.runContainer(T, A);
    await w.store.upsert(T, { profileId: w.profileId, repo: A.repo, branch: A.branch, status: "purged" });
    expect((await w.run.runContainer(T, A)).detail).toBe("no_profile");
  });

  it("holds a lease with a heartbeat while running, and a slow heartbeating run is not reclaimed", async () => {
    let release!: () => void;
    const w = world({ evidence: () => new Promise((r) => (release = () => r(BUNDLE))), timeoutMs: 10 * 3_600_000 });
    const running = w.run.runContainer(T, A);
    await vi.waitFor(() => expect(release).toBeDefined());
    const first = (await w.store.get(T, w.profileId))!;
    expect(first).toMatchObject({ outcome: "running", status: "running" });
    expect(Date.parse(first.leaseExpiresAt!)).toBe(clock + 120_000);
    advance(100_000);
    w.beat();
    await vi.waitFor(async () => expect((await w.store.get(T, w.profileId))!.heartbeatAt).toBe(new Date(clock).toISOString()));
    advance(100_000); // past the ORIGINAL lease, inside the renewed one
    expect(await w.run.reclaimStuck(T)).toBe(0);
    release();
    expect((await running).outcome).toBe("published");
  });

  it("a timed-out run never publishes, even when the evidence finishes afterwards", async () => {
    let release!: () => void;
    const w = world({ evidence: () => new Promise((r) => (release = () => r(BUNDLE))), timeoutMs: 1000 });
    const running = w.run.runContainer(T, A);
    await vi.waitFor(() => expect(release).toBeDefined());
    await vi.advanceTimersByTimeAsync(1001);
    expect(await running).toMatchObject({ outcome: "timed_out" });
    release();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(w.ingest.indexCalls).toBe(0);
    expect(await w.store.get(T, w.profileId)).toMatchObject({ outcome: "timed_out", status: "failed", leaseExpiresAt: null, sourceHashes: null });
    expect(w.counts).toContainEqual({ name: "conventions_runs_total", labels: { outcome: "timed_out" } });
  });

  it("a timed-out refresh of a live profile leaves it published and searchable", async () => {
    let hang = false;
    const w = world({ evidence: () => (hang ? new Promise(() => {}) : Promise.resolve(BUNDLE)), timeoutMs: 1000 });
    await w.run.runContainer(T, A);
    const before = w.ingest.get(T, PROFILE_SOURCE, w.profileId);
    hang = true;
    advance(MIN_REGENERATE_INTERVAL_MS);
    w.reader.setFiles(A.repo, A.branch, files(30));
    const running = w.run.runContainer(T, A);
    await vi.advanceTimersByTimeAsync(1001);
    expect((await running).outcome).toBe("timed_out");
    expect(w.ingest.get(T, PROFILE_SOURCE, w.profileId)).toEqual(before);
    expect(await w.store.get(T, w.profileId)).toMatchObject({ status: "published", outcome: "timed_out" });
  });

  it("a purge while the run is in flight cancels the publish (epoch)", async () => {
    let release!: () => void;
    const w = world({ evidence: () => new Promise((r) => (release = () => r(BUNDLE))), timeoutMs: 10 * 3_600_000 });
    const running = w.run.runContainer(T, A);
    await vi.waitFor(() => expect(release).toBeDefined());
    await w.store.bumpEpoch(T, w.profileId, A.repo, A.branch);
    release();
    expect(await running).toMatchObject({ outcome: "skipped", detail: "cancelled" });
    expect(w.ingest.indexCalls).toBe(0);
    expect((await w.store.get(T, w.profileId))!.outcome).toBe("cancelled");
  });

  it("an evidence failure is a failed run that keeps the previous profile, backs off, and releases the lease", async () => {
    let fail = false;
    const w = world({ evidence: async () => (fail ? Promise.reject(new Error("boom")) : BUNDLE) });
    await w.run.runContainer(T, A);
    const before = w.ingest.get(T, PROFILE_SOURCE, w.profileId);
    advance(MIN_REGENERATE_INTERVAL_MS);
    w.reader.setFiles(A.repo, A.branch, files(30));
    fail = true;
    expect(await w.run.runContainer(T, A)).toMatchObject({ outcome: "failed" });
    expect(w.ingest.get(T, PROFILE_SOURCE, w.profileId)).toEqual(before);
    expect(await w.store.get(T, w.profileId)).toMatchObject({ status: "published", outcome: "failed", leaseExpiresAt: null });
    expect((await w.run.runContainer(T, A)).detail).toBe("backoff");
  });

  it("logs one content-free summary per run", async () => {
    const w = world();
    await w.run.runContainer(T, A);
    const line = w.log.events.filter((e) => e.name === "conventions.scheduled_run");
    expect(line).toHaveLength(1);
    expect(Object.keys(line[0]!.fields).sort()).toEqual(["branch", "detail", "durationMs", "outcome", "repo", "runId", "tenantId"]);
  });
});

describe("RunConventions.runManual (the CLI's path)", () => {
  it("runs a container whose content did not change, takes the lease, records the baseline so the next scheduled tick is a no-op", async () => {
    const w = world();
    await w.run.runContainer(T, A);
    advance(1000);
    expect(await w.run.runManual(T, { container: A })).toMatchObject([{ outcome: "published", detail: "manual" }]);
    expect(await w.store.get(T, w.profileId)).toMatchObject({ outcome: "published", leaseExpiresAt: null, generatedAt: new Date(clock).toISOString() });
    expect((await w.run.runContainer(T, A)).outcome).toBe("unchanged");
  });

  it("without a container it runs every container of the tenant in a stable order", async () => {
    const w = world();
    w.reader.set(B.repo, B.branch, "internal");
    w.reader.setFiles(B.repo, B.branch, files());
    expect((await w.run.runManual(T)).map((r) => [r.repo, r.outcome])).toEqual([[A.repo, "published"], [B.repo, "published"]]);
  });

  it.each([
    ["the flag is off", { enabled: false }, "disabled"],
    ["the tenant is not allowlisted", { tenantIds: ["other"] }, "not_allowlisted"],
  ])("never bypasses the gates: %s", async (_n, over, detail) => {
    const w = world(over);
    expect(await w.run.runManual(T, { container: A })).toMatchObject([{ outcome: "skipped", detail }]);
    expect(w.evidenceCalls).toEqual([]);
  });

  it("is skipped with lease_held while a scheduled run holds the lease", async () => {
    let release!: () => void;
    const w = world({ evidence: () => new Promise((r) => (release = () => r(BUNDLE))), timeoutMs: 10 * 3_600_000 });
    const scheduled = w.run.runContainer(T, A);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(await w.run.runManual(T, { container: A })).toMatchObject([{ outcome: "skipped", detail: "lease_held" }]);
    release();
    expect((await scheduled).outcome).toBe("published");
  });

  it("applies operator excludes to the evidence read only, so the baseline stays what the scheduler sees", async () => {
    const scopes: string[][] = [];
    const w = world();
    w.deps.evidence = { execute: async (scope) => (scopes.push([...scope.excludePathRegexes]), BUNDLE) };
    await new RunConventions(w.deps).runManual(T, { container: A, excludePathRegexes: ["^vendor/"] });
    expect(scopes).toEqual([["^vendor/"]]);
    expect((await w.store.get(T, w.profileId))!.sourceHashes).toHaveProperty("package.json");
  });
});

const runsTotal = (w: { counts: { name: string; labels?: Record<string, string> }[] }) => w.counts.filter((c) => c.name === "conventions_runs_total").map((c) => c.labels?.outcome);

describe("RunConventions lease (compare-and-set claim)", () => {
  const T0 = "2026-12-18T00:00:00.000Z";
  const running = (leaseExpiresAt: string | null, outcome: string | null = "running") => ({ outcome, leaseExpiresAt, status: "published" as const });
  it.each([
    ["no row", undefined, "published"],
    ["a finished row with no lease", running(null, "published"), "published"],
    ["a live lease", running("2026-12-18T00:01:00.000Z"), "skipped"],
    ["a lease that expires this very instant", running(T0), "published"],
    ["an expired lease", running("2026-12-17T23:59:59.000Z"), "published"],
  ] as const)("claims over %s: %s", async (_name, existing, expected) => {
    const w = world();
    if (existing) await w.store.upsert(T, { profileId: w.profileId, repo: A.repo, branch: A.branch, sourceHashes: {}, generatedAt: "2026-01-01T00:00:00.000Z", ...existing });
    const result = await w.run.runContainer(T, A, { manual: true });
    expect(result.outcome).toBe(expected);
    if (expected === "skipped") {
      expect(result.detail).toBe("lease_held");
      expect(w.evidenceCalls).toEqual([]);
      expect(await w.store.get(T, w.profileId)).toMatchObject({ leaseExpiresAt: "2026-12-18T00:01:00.000Z", outcome: "running" });
      expect(runsTotal(w)).toEqual(["skipped"]);
    }
  });

  it("a scheduled run passes no operator excludes (connector excludes act at index time; see the R18 note in the PRD)", async () => {
    const scopes: string[][] = [];
    const w = world();
    w.deps.evidence = { execute: async (scope) => (scopes.push([...scope.excludePathRegexes]), BUNDLE) };
    await new RunConventions(w.deps).runContainer(T, A);
    expect(scopes).toEqual([[]]);
  });

  it("two concurrent runs of one container: exactly one runs, the other is skipped with lease_held", async () => {
    let release!: () => void;
    const w = world({ evidence: () => new Promise((r) => (release = () => r(BUNDLE))), timeoutMs: 10 * 3_600_000 });
    const first = w.run.runContainer(T, A);
    const second = w.run.runContainer(T, A);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(await second).toMatchObject({ outcome: "skipped", detail: "lease_held" });
    release();
    expect((await first).outcome).toBe("published");
    expect(w.evidenceCalls).toHaveLength(1);
    expect(w.ingest.indexCalls).toBe(1);
  });
});

describe("RunConventions metrics: every run ends in exactly one counted outcome", () => {
  it.each([
    ["published", async (): Promise<void> => {}, "published"],
    ["unchanged", async (w: ReturnType<typeof world>): Promise<void> => void (await w.run.runContainer(T, A)), "unchanged"],
    ["a throw inside PublishProfile before its write path", async (w: ReturnType<typeof world>): Promise<void> => void (w.deps.publish = { execute: async () => Promise.reject(new Error("render blew up before any write")) }), "failed"],
    ["an evidence failure", async (w: ReturnType<typeof world>): Promise<void> => void (w.deps.evidence = { execute: async () => Promise.reject(new Error("boom")) }), "failed"],
    ["a fail-closed unpublish", async (w: ReturnType<typeof world>): Promise<void> => void (w.reader.unknownLevel = true), "publish_unavailable"],
  ] as const)("%s", async (_name, arrange, label) => {
    const w = world();
    await arrange(w);
    w.counts.length = 0;
    const run = new RunConventions(w.deps);
    await run.runContainer(T, A);
    expect(runsTotal(w)).toEqual([label]);
  });

  it("a timed-out run is counted once even when its late publish is cancelled in the background", async () => {
    let release!: () => void;
    const w = world({ evidence: () => new Promise((r) => (release = () => r(BUNDLE))), timeoutMs: 1000 });
    const running = w.run.runContainer(T, A);
    await vi.waitFor(() => expect(release).toBeDefined());
    vi.advanceTimersByTime(1001);
    await running;
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(runsTotal(w)).toEqual(["timed_out"]);
  });
});

describe("RunConventions.runTenant / reclaimStuck", () => {
  it("reclaims a running row whose lease expired, counts it, and the container runs again", async () => {
    const w = world();
    await w.store.upsert(T, { profileId: w.profileId, repo: A.repo, branch: A.branch, status: "running", outcome: "running", leaseExpiresAt: new Date(clock - 1).toISOString() });
    const results = await w.run.runTenant(T);
    expect(w.counts).toContainEqual({ name: "conventions_runs_reclaimed_total", labels: undefined });
    expect(results[0]).toMatchObject({ outcome: "published" });
  });

  it("reclaims even with generation off (a crash must not leave a row running forever), and generates nothing", async () => {
    const w = world({ enabled: false });
    await w.store.upsert(T, { profileId: w.profileId, repo: A.repo, branch: A.branch, status: "running", outcome: "running", leaseExpiresAt: new Date(clock - 1).toISOString() });
    expect(await w.run.runTenant(T)).toEqual([]);
    expect(await w.store.get(T, w.profileId)).toMatchObject({ status: "failed", outcome: "failed", leaseExpiresAt: null });
  });

  it("runs the containers strictly one at a time, in a stable order, and one failure never stops the next", async () => {
    let active = 0;
    let peak = 0;
    const w = world({
      evidence: async (repo) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (repo === A.repo) throw new Error("boom");
        return BUNDLE;
      },
    });
    w.reader.set(B.repo, B.branch, "internal");
    w.reader.setFiles(B.repo, B.branch, files());
    const results = await w.run.runTenant(T);
    expect(results.map((r) => [r.repo, r.outcome])).toEqual([[A.repo, "failed"], [B.repo, "published"]]);
    expect(peak).toBe(1);
  });
});

describe("RunConventions with CONVENTIONS_RULES_ENABLED (plan A4)", () => {
  // One changed rule-source file out of 100 is below the 5 percent threshold: only the rules flag turns it into a regeneration.
  const edited = (): Record<string, string> => ({ ...files(), "docs/rules/arch.md": "edited" });
  it.each<[boolean | undefined, string]>([
    [true, "manifest_changed"],
    [false, "below_threshold"],
    [undefined, "below_threshold"],
  ])("rulesEnabled=%s: an edited rule source gives %s", async (rulesEnabled, detail) => {
    const w = world({ ...(rulesEnabled !== undefined && { rulesEnabled }) });
    w.reader.setFiles(A.repo, A.branch, { ...files(), "docs/rules/arch.md": "original" });
    await w.run.runContainer(T, A);
    advance(MIN_REGENERATE_INTERVAL_MS);
    w.reader.setFiles(A.repo, A.branch, edited());
    expect((await w.run.runContainer(T, A)).detail).toBe(detail);
  });
});
