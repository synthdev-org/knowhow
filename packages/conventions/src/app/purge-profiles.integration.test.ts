// Real-Postgres proof of PurgeProfiles (destructive; dedicated test database only, rule 10): purge for tenant A never
// touches tenant B, the run rows survive as `purged`, and the epoch bump cancels a stale run.
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EMPTY_EVIDENCE, RecordingLog } from "../testing/in-memory.js";
import { createPgWorld } from "../testing/pg-world.js";
import { PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import { PublishProfile } from "./publish-profile.js";
import { PurgeProfiles } from "./purge-profiles.js";

const world = createPgWorld();
const A = randomUUID();
const B = randomUUID();
const ID = profileSourceId("acme/repo", "main");
const scope = (tenantId: string) => ({ tenantId, repo: "acme/repo", branch: "main", excludePathRegexes: [] as string[] });
const log = new RecordingLog();
const publish = () => new PublishProfile({ ingest: world.ingest, reader: world.reader, store: world.store, log });

beforeAll(async () => {
  await world.setup();
  for (const t of [A, B]) {
    await world.seedCode(t, "acme/repo", "main", "src/a.ts");
    await publish().execute({ tenantId: t, scope: scope(t), evidence: EMPTY_EVIDENCE });
  }
});
afterAll(() => world.teardown());

describe("PurgeProfiles against real Postgres", () => {
  it("purges tenant A without touching tenant B, keeps A's run row, and cancels a stale run", async () => {
    const purge = new PurgeProfiles({ ingest: world.ingest, store: world.store, log, tenants: { listCreatedBefore: async () => [] } });
    expect(await purge.execute({ tenantIds: [A] })).toEqual([{ tenantId: A, deleted: 1, failed: 0 }]);
    expect(await world.documentRow(A, PROFILE_SOURCE, ID)).toBeNull();
    expect(await world.documentRow(B, PROFILE_SOURCE, ID)).not.toBeNull();
    expect(await world.store.get(A, ID)).toMatchObject({ status: "purged", epoch: 1 });
    expect((await world.store.get(B, ID))?.status).toBe("published");
    expect((await publish().execute({ tenantId: A, scope: scope(A), evidence: EMPTY_EVIDENCE, epoch: 0 })).outcome).toBe("cancelled");
  });

  it("a dry run changes nothing", async () => {
    const purge = new PurgeProfiles({ ingest: world.ingest, store: world.store, log, tenants: { listCreatedBefore: async () => [] } });
    expect(await purge.execute({ tenantIds: [B], dryRun: true })).toEqual([{ tenantId: B, deleted: 1, failed: 0 }]);
    expect(await world.documentRow(B, PROFILE_SOURCE, ID)).not.toBeNull();
  });
});
