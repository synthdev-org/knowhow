import { describe, expect, it } from "vitest";

import { PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import { EMPTY_EVIDENCE, FakeIngest, FakeReader, InMemoryRunStore, RecordingLog } from "../testing/in-memory.js";
import { PublishProfile } from "./publish-profile.js";
import { ReconcileProfiles } from "./reconcile-profiles.js";

const A = "tenant-a";
const B = "tenant-b";
const ID = profileSourceId("acme/app", "main");
const scopeOf = (tenantId: string) => ({ tenantId, repo: "acme/app", branch: "main", excludePathRegexes: [] as string[] });

function setup(tenantIds: string[] = [A], extra: Partial<ConstructorParameters<typeof ReconcileProfiles>[0]> = {}) {
  const ingest = new FakeIngest();
  const reader = new FakeReader();
  reader.set("acme/app", "main", "internal");
  const store = new InMemoryRunStore();
  const log = new RecordingLog();
  const metrics: string[] = [];
  const m = { count: (n: string, l?: Record<string, string>) => void metrics.push(l ? `${n}:${Object.values(l).join(",")}` : n) };
  const tenants = { listCreatedBefore: async () => tenantIds.map((id) => ({ id, createdAt: new Date(0) })) };
  const publish = new PublishProfile({ ingest, reader, store, log, metrics: m });
  const reconcile = new ReconcileProfiles({ ingest, reader, store, tenants, log, metrics: m, ...extra });
  return { ingest, reader, store, log, metrics, publish, reconcile };
}
const seed = async (s: ReturnType<typeof setup>, tenantId = A) => void (await s.publish.execute({ tenantId, scope: scopeOf(tenantId), evidence: EMPTY_EVIDENCE }));

describe("ReconcileProfiles - orphan removal (R16)", () => {
  it("removes a profile only after its container is missing for two consecutive cycles", async () => {
    const s = setup();
    await seed(s);
    s.reader.set("other/repo", "main", "internal"); // a non-empty, trusted listing that no longer has acme/app
    s.reader.remove("acme/app", "main");
    await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeDefined();
    await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
    expect((await s.store.get(A, ID))?.status).toBe("removed");
  });

  it("a container that reappears resets the missing counter, which is persisted in the store", async () => {
    const s = setup();
    await seed(s);
    s.reader.set("other/repo", "main", "internal");
    s.reader.remove("acme/app", "main");
    await s.reconcile.execute();
    expect((await s.store.get(A, ID))?.missingCycles).toBe(1);
    s.reader.set("acme/app", "main", "internal");
    await s.reconcile.execute();
    expect((await s.store.get(A, ID))?.missingCycles).toBe(0);
    s.reader.remove("acme/app", "main");
    await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeDefined();
  });

  it("a restart does not reset the count (a fresh ReconcileProfiles over the same store continues it)", async () => {
    const s = setup();
    await seed(s);
    s.reader.set("other/repo", "main", "internal");
    s.reader.remove("acme/app", "main");
    await s.reconcile.execute();
    const restarted = new ReconcileProfiles({ ...(s.reconcile as any).deps });
    await restarted.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
  });

  it("a listing error skips the cycle and counts it, deleting nothing", async () => {
    const s = setup();
    await seed(s);
    s.reader.failListing = true;
    for (let i = 0; i < 3; i++) await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeDefined();
    expect(s.metrics).toContain("conventions_reconcile_skipped_total:listing_error");
  });

  it("an empty listing while profiles exist is trusted only after two consecutive empty cycles", async () => {
    const s = setup();
    await seed(s);
    s.reader.remove("acme/app", "main");
    await s.reconcile.execute(); // empty #1: guarded
    expect((await s.store.get(A, ID))?.missingCycles).toBe(0);
    expect(s.metrics).toContain("conventions_reconcile_skipped_total:empty_listing");
    await s.reconcile.execute(); // empty #2: trusted, missing #1
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeDefined();
    await s.reconcile.execute(); // missing #2: removed
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
  });

  it("a non-empty listing between two empty ones resets the empty-cycle count", async () => {
    const s = setup();
    await seed(s);
    s.reader.remove("acme/app", "main");
    await s.reconcile.execute();
    s.reader.set("acme/app", "main", "internal");
    await s.reconcile.execute();
    expect((await s.store.get(A, ID))?.emptyListingCycles).toBe(0);
  });

  it("skips a tenant with no profiles without listing its containers (a tenant off any allowlist costs one query)", async () => {
    const s = setup([B]);
    let listed = 0;
    s.reader.listContainers = async () => void listed++ as never;
    const [summary] = await s.reconcile.execute();
    expect(summary?.skipped).toBe("no_profiles");
    expect(listed).toBe(0);
  });

  it("still protects a leftover profile of a tenant that is not on any allowlist (it never reads the flags)", async () => {
    const s = setup([B]);
    await seed(s, B);
    s.reader.set("acme/app", "main", "confidential"); // raised
    await s.reconcile.execute();
    expect(s.ingest.get(B, PROFILE_SOURCE, ID)?.contextDefaults.sensitivity).toBe("confidential");
  });

  it("one tenant's failure does not stop the others", async () => {
    const s = setup([A, B]);
    await seed(s, A);
    await seed(s, B);
    const original = s.ingest.listDocumentRefs.bind(s.ingest);
    s.ingest.listDocumentRefs = async (t, src) => (t === A ? Promise.reject(new Error("boom")) : original(t, src));
    s.reader.set("acme/app", "main", "confidential");
    const out = await s.reconcile.execute();
    expect(out.map((o) => o.tenantId)).toEqual([B]);
    expect(s.metrics).toContain("conventions_reconcile_failures_total");
    expect(s.ingest.get(B, PROFILE_SOURCE, ID)?.contextDefaults.sensitivity).toBe("confidential");
  });
});

describe("ReconcileProfiles - sensitivity re-check (R29)", () => {
  it("re-stamps a raised sensitivity through indexDocument", async () => {
    const s = setup();
    await seed(s);
    s.reader.set("acme/app", "main", "restricted");
    const [summary] = await s.reconcile.execute();
    expect(summary?.restamped).toBe(1);
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)?.contextDefaults.sensitivity).toBe("restricted");
    expect((await s.store.get(A, ID))?.sensitivity).toBe("restricted");
  });

  it("does not write or embed when the sensitivity is unchanged", async () => {
    const s = setup();
    await seed(s);
    const before = s.ingest.indexCalls;
    await s.reconcile.execute();
    expect(s.ingest.indexCalls).toBe(before);
  });

  it("unpublishes when the re-stamp fails, so an embedder outage never leaves the looser profile searchable", async () => {
    const s = setup();
    await seed(s);
    s.reader.set("acme/app", "main", "confidential");
    s.ingest.failIndex = new Error("embedder down");
    await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
  });

  it("unpublishes (never defaults to internal) when the sensitivity lookup fails", async () => {
    const s = setup();
    await seed(s);
    s.reader.failSensitivity = true;
    await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
    expect(s.metrics).toContain("conventions_runs_total:publish_unavailable");
  });

  it("once a re-stamp fails the embedder is not retried this tick: later unsafe profiles are unpublished directly", async () => {
    const s = setup();
    s.reader.set("acme/two", "main", "internal");
    await seed(s);
    await s.publish.execute({ tenantId: A, scope: { ...scopeOf(A), repo: "acme/two" }, evidence: EMPTY_EVIDENCE });
    s.reader.set("acme/app", "main", "confidential");
    s.reader.set("acme/two", "main", "confidential");
    s.ingest.failIndex = new Error("embedder down");
    const before = s.ingest.indexCalls;
    await s.reconcile.execute();
    expect(s.ingest.indexCalls - before).toBe(1);
    expect(s.ingest.docs.size).toBe(0);
  });

  it("beyond the per-tick cap an unsafe profile is unpublished, a safe (stricter-than-needed) one is kept", async () => {
    const s = setup([A], { maxRestampsPerTick: 1 });
    s.reader.set("acme/two", "main", "confidential");
    await s.publish.execute({ tenantId: A, scope: { ...scopeOf(A), repo: "acme/two" }, evidence: EMPTY_EVIDENCE });
    await seed(s); // acme/app internal
    s.reader.set("acme/two", "main", "internal"); // looser container: safe to defer
    s.reader.set("acme/app", "main", "confidential"); // stricter container: unsafe
    await s.reconcile.execute();
    // refs are listed in insertion order: two (1 restamp, uses the cap) then app (over the cap, unsafe -> unpublished)
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
    expect(s.ingest.get(A, PROFILE_SOURCE, profileSourceId("acme/two", "main"))?.contextDefaults.sensitivity).toBe("internal");
  });

  it("a document with no run record (the crash window) is unpublished and gets a row", async () => {
    const s = setup();
    await s.ingest.indexDocument({ tenantId: A, source: PROFILE_SOURCE, sourceID: ID, sourceUrl: null, title: "t", content: "c", format: "markdown", assertedAt: "2026-12-18T00:00:00Z", metadata: {}, contextDefaults: { scopes: [], trustTier: 3, sensitivity: "public" } });
    await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
    expect(await s.store.get(A, ID)).toMatchObject({ status: "unpublished", outcome: "unverifiable", repo: "acme/app", branch: "main" });
  });

  it("a failed delete does not stop the other profiles and is retried next tick", async () => {
    const s = setup();
    await seed(s);
    s.reader.failSensitivity = true;
    s.ingest.failDelete = new Error("db down");
    await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeDefined();
    expect(s.metrics).toContain("conventions_reconcile_failures_total");
    s.ingest.failDelete = null;
    await s.reconcile.execute();
    expect(s.ingest.get(A, PROFILE_SOURCE, ID)).toBeUndefined();
  });

  it("logs counts only: no profile content or secret reaches the log", async () => {
    const s = setup();
    await seed(s);
    s.reader.failSensitivity = true;
    await s.reconcile.execute();
    expect(JSON.stringify(s.log.events)).not.toContain("typescript");
  });
});
