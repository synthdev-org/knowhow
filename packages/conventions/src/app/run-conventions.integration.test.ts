// Real-Postgres proof of the scheduled generation (plan Phase 4, integration tests 1 and 2): RunConventions over the REAL
// PgCodeContainerReader (per-file content hashes of really-seeded code documents), PgConventionRunStore and DocumentIngest; only
// the evidence stage (covered by Phase 1) is a fake. Rule 10: dedicated test database only.
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MIN_REGENERATE_INTERVAL_MS } from "../domain/caps.js";
import { PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import { EMPTY_EVIDENCE, RecordingLog } from "../testing/in-memory.js";
import { createPgWorld } from "../testing/pg-world.js";
import type { EvidenceBundle } from "./build-deterministic-evidence.js";
import { PublishProfile } from "./publish-profile.js";
import { RunConventions } from "./run-conventions.js";

const world = createPgWorld();
const A = randomUUID();
const B = randomUUID();
const REPO = "acme/repo";
const BRANCH = "main";
const ID = profileSourceId(REPO, BRANCH);
const BUNDLE: EvidenceBundle = { ...EMPTY_EVIDENCE, frameworks: [...EMPTY_EVIDENCE.frameworks], measured: [], idioms: [], contextDefaults: null, stats: { filesConsidered: 1, filesRead: 1, filesParsed: 1, filesFailed: 0, truncated: false, skipped: [], redactions: {} } };

let clock = Date.parse("2026-12-18T00:00:00Z");
let evidenceCalls = 0;
const log = new RecordingLog();
const runner = (tenantIds: string[]) =>
  new RunConventions({
    evidence: { execute: async () => (evidenceCalls++, BUNDLE) },
    publish: new PublishProfile({ ingest: world.ingest, reader: world.reader, store: world.store, log, now: () => new Date(clock) }),
    reader: world.reader,
    store: world.store,
    log,
    now: () => new Date(clock),
    enabled: true,
    tenantIds,
    heartbeatTimer: () => ({ cancel: () => {} }),
  });

beforeAll(async () => {
  await world.setup();
  for (const t of [A, B]) for (const f of ["a", "b", "c", "d"]) await world.seedCode(t, REPO, BRANCH, `src/${f}.ts`);
});
afterAll(() => world.teardown());

describe("scheduled generation against real Postgres", () => {
  it("the tick: publishes once, then an unchanged commit starts no run; drift past 5% and 24 h regenerates; another tenant is untouched", async () => {
    const run = runner([A]);
    expect((await run.runTenant(A)).map((r) => r.outcome)).toEqual(["published"]);
    expect(await world.ingest.listDocumentRefs(A, PROFILE_SOURCE)).toEqual([{ sourceID: ID }]);
    const row = (await world.store.get(A, ID))!;
    expect(Object.keys(row.sourceHashes!).sort()).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);

    clock += 3 * 24 * 3_600_000;
    expect((await run.runTenant(A)).map((r) => [r.outcome, r.detail])).toEqual([["unchanged", "unchanged"]]);
    expect(evidenceCalls).toBe(1);

    await world.seedCode(A, REPO, BRANCH, "src/e.ts"); // 1 of 5 files: 20% drift
    clock += MIN_REGENERATE_INTERVAL_MS;
    expect((await run.runTenant(A)).map((r) => [r.outcome, r.detail])).toEqual([["published", "content_changed"]]);
    expect(Object.keys((await world.store.get(A, ID))!.sourceHashes!)).toContain("src/e.ts");

    expect(await world.ingest.listDocumentRefs(B, PROFILE_SOURCE)).toEqual([]);
    expect(await world.store.get(B, ID)).toBeNull();
    expect((await run.runContainer(B, { repo: REPO, branch: BRANCH })).outcome).toBe("skipped"); // B is not allowlisted
  });

  it("lease reclaim: an expired running row is marked failed and counted; a live lease is left alone", async () => {
    const run = runner([A]);
    const other = { profileId: "conventions:acme/other:main", repo: "acme/other", branch: "main" };
    await world.store.upsert(A, { ...other, status: "running", outcome: "running", startedAt: new Date(clock - 600_000).toISOString(), leaseExpiresAt: new Date(clock - 1).toISOString(), heartbeatAt: new Date(clock - 120_000).toISOString() });
    const live = { profileId: "conventions:acme/live:main", repo: "acme/live", branch: "main" };
    await world.store.upsert(A, { ...live, status: "running", outcome: "running", leaseExpiresAt: new Date(clock + 60_000).toISOString() });

    expect(await run.reclaimStuck(A)).toBe(1);
    expect(await world.store.get(A, other.profileId)).toMatchObject({ status: "failed", outcome: "failed", leaseExpiresAt: null, heartbeatAt: null });
    expect(await world.store.get(A, live.profileId)).toMatchObject({ status: "running", outcome: "running" });
    expect(await run.reclaimStuck(A)).toBe(0);
  });
});
