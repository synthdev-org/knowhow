import { describe, expect, it } from "vitest";

import { PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import { EMPTY_EVIDENCE, FakeIngest, FakeReader, InMemoryRunStore, RecordingLog } from "../testing/in-memory.js";
import { PublishProfile } from "./publish-profile.js";
import { PurgeProfiles } from "./purge-profiles.js";

const A = "tenant-a";
const B = "tenant-b";
const ID = profileSourceId("acme/app", "main");

function setup() {
  const ingest = new FakeIngest();
  const reader = new FakeReader();
  reader.set("acme/app", "main", "internal");
  const store = new InMemoryRunStore();
  const log = new RecordingLog();
  const publish = new PublishProfile({ ingest, reader, store, log });
  const purge = new PurgeProfiles({ ingest, store, log, tenants: { listCreatedBefore: async () => [A, B].map((id) => ({ id, createdAt: new Date(0) })) } });
  const seed = (tenantId: string) => publish.execute({ tenantId, scope: { tenantId, repo: "acme/app", branch: "main", excludePathRegexes: [] }, evidence: EMPTY_EVIDENCE });
  return { ingest, store, log, publish, purge, seed };
}

describe("PurgeProfiles", () => {
  it("purging tenant A never touches tenant B", async () => {
    const s = setup();
    await s.seed(A);
    await s.seed(B);
    const [result] = await s.purge.execute({ tenantIds: [A] });
    expect(result).toMatchObject({ tenantId: A, deleted: 1, failed: 0 });
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
    expect(s.ingest.get(B, PROFILE_SOURCE, ID)).toBeDefined();
    expect((await s.store.get(B, ID))?.status).toBe("published");
  });

  it("with no tenant list it enumerates every tenant through the lister", async () => {
    const s = setup();
    await s.seed(A);
    await s.seed(B);
    const results = await s.purge.execute();
    expect(results.map((r) => r.deleted)).toEqual([1, 1]);
    expect(s.ingest.docs.size).toBe(0);
  });

  it("a dry run deletes nothing and changes no epoch", async () => {
    const s = setup();
    await s.seed(A);
    const [result] = await s.purge.execute({ tenantIds: [A], dryRun: true });
    expect(result?.deleted).toBe(1);
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeDefined();
    expect((await s.store.get(A, ID))?.epoch).toBe(0);
  });

  it("purges one container only", async () => {
    const s = setup();
    await s.seed(A);
    await s.publish.execute({ tenantId: A, scope: { tenantId: A, repo: "acme/two", branch: "main", excludePathRegexes: [] }, evidence: EMPTY_EVIDENCE });
    await s.purge.execute({ tenantIds: [A], container: { repo: "acme/two", branch: "main" } });
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeDefined();
  });

  it("bumps the epoch before deleting, so a run that started earlier cannot re-publish", async () => {
    const s = setup();
    await s.seed(A);
    await s.purge.execute({ tenantIds: [A] });
    const stale = await s.publish.execute({ tenantId: A, scope: { tenantId: A, repo: "acme/app", branch: "main", excludePathRegexes: [] }, evidence: EMPTY_EVIDENCE, epoch: 0 });
    expect(stale.outcome).toBe("cancelled");
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
  });

  it("keeps the run row (status purged) so a re-enable resumes, and a fresh run publishes again", async () => {
    const s = setup();
    await s.seed(A);
    await s.purge.execute({ tenantIds: [A] });
    expect((await s.store.get(A, ID))?.status).toBe("purged");
    expect((await s.seed(A)).outcome).toBe("published");
  });

  it("also purges an in-flight first run that has a row but no document yet", async () => {
    const s = setup();
    await s.store.upsert(A, { profileId: ID, repo: "acme/app", branch: "main", status: "running" });
    const [result] = await s.purge.execute({ tenantIds: [A] });
    expect(result?.deleted).toBe(1);
    expect((await s.store.get(A, ID))?.epoch).toBe(1);
  });

  it("writes an audit line with counts only and keeps going after a failed delete", async () => {
    const s = setup();
    await s.seed(A);
    s.ingest.failDelete = new Error("db down");
    const [result] = await s.purge.execute({ tenantIds: [A] });
    expect(result).toMatchObject({ deleted: 0, failed: 1 });
    expect(s.log.events.find((e) => e.name === "conventions.purge")?.fields).toEqual({ tenantId: A, deleted: 0, failed: 1, dryRun: false, scope: "all" });
  });
});
