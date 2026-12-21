import { describe, expect, it } from "vitest";

import { PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import { EMPTY_EVIDENCE, FakeIngest, FakeReader, InMemoryRunStore, RecordingLog } from "../testing/in-memory.js";
import { PublishProfile } from "./publish-profile.js";

const T = "tenant-a";
const ID = profileSourceId("acme/app", "main");
const scope = { tenantId: T, repo: "acme/app", branch: "main", excludePathRegexes: [] as string[] };

function setup(sensitivity: "public" | "internal" | "restricted" | "confidential" = "internal") {
  const ingest = new FakeIngest();
  const reader = new FakeReader();
  reader.set("acme/app", "main", sensitivity);
  const store = new InMemoryRunStore();
  const log = new RecordingLog();
  const metrics: string[] = [];
  const publish = new PublishProfile({ ingest, reader, store, log, metrics: { count: (n, l) => void metrics.push(`${n}:${l?.outcome ?? ""}`) }, now: () => new Date("2026-12-18T00:00:00Z") });
  return { ingest, reader, store, log, metrics, publish };
}

describe("PublishProfile", () => {
  it("publishes one document with source conventions, trust tier 3, the container's sensitivity and no container key, then records the run", async () => {
    const { ingest, store, publish } = setup("restricted");
    expect(await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).toEqual({ outcome: "published" });
    const doc = ingest.get(T, PROFILE_SOURCE, ID)!;
    expect(doc.contextDefaults).toEqual({ scopes: ["team"], trustTier: 3, sensitivity: "restricted" });
    expect(doc.containerKey).toBeUndefined();
    expect(doc.tenantId).toBe(T);
    expect((await store.get(T, ID))).toMatchObject({ status: "published", sensitivity: "restricted", outcome: "published" });
  });

  it("publishes the system-rendered claims of the default selection and no model text", async () => {
    const { ingest, publish } = setup();
    const measured = [{ id: "env:vars-read-by-one-package", label: "x", numerator: 129, denominator: 165, examples: [] }];
    await publish.execute({ tenantId: T, scope, evidence: { ...EMPTY_EVIDENCE, measured, packageGraph: { packages: 35, edges: 10, cycles: [] } } });
    const content = ingest.get(T, PROFILE_SOURCE, ID)!.content;
    expect(content).toContain("Most environment variables (literal reads in non-test source) are read by exactly one package (129 of 165).");
    expect(content).toContain("no language model wrote it");
  });

  it("is idempotent: an unchanged republish sends the same assertedAt so indexing's dedup matches", async () => {
    const { ingest, publish } = setup();
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    const first = ingest.get(T, PROFILE_SOURCE, ID)!;
    const later = new PublishProfile({ ...(publish as any).deps, now: () => new Date("2027-01-01T00:00:00Z") });
    await later.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    expect(ingest.get(T, PROFILE_SOURCE, ID)!.assertedAt).toBe(first.assertedAt);
  });

  it("re-stamps a raised sensitivity through indexDocument", async () => {
    const { ingest, reader, publish } = setup("internal");
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    reader.set("acme/app", "main", "confidential");
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    expect(ingest.get(T, PROFILE_SOURCE, ID)!.contextDefaults.sensitivity).toBe("confidential");
  });

  it("unpublishes, and does not default to internal, when the sensitivity lookup fails", async () => {
    const { ingest, reader, store, publish } = setup("confidential");
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    reader.failSensitivity = true;
    expect(await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).toEqual({ outcome: "publish_unavailable" });
    expect(ingest.get(T, PROFILE_SOURCE, ID)).toBeUndefined();
    expect((await store.get(T, ID))?.status).toBe("unpublished");
  });

  it("publishes nothing new on a failed lookup for a container with no profile yet", async () => {
    const { ingest, reader, publish } = setup();
    reader.failSensitivity = true;
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    expect(ingest.indexCalls).toBe(0);
  });

  it("treats an unknown sensitivity level as unavailable (ambiguous read)", async () => {
    const { ingest, reader, publish } = setup();
    reader.unknownLevel = true;
    expect((await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).outcome).toBe("publish_unavailable");
    expect(ingest.docs.size).toBe(0);
  });

  it("sensitivity raised, then the write fails: the looser old profile is unpublished, not left searchable", async () => {
    const { ingest, reader, publish } = setup("internal");
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    reader.set("acme/app", "main", "confidential");
    ingest.failIndex = new Error("embedder down");
    await expect(publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).rejects.toThrow("embedder down");
    expect(ingest.get(T, PROFILE_SOURCE, ID)).toBeUndefined();
  });

  it("a failed write keeps the previous profile when it is not looser than the container", async () => {
    const { ingest, reader, publish } = setup("confidential");
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    reader.set("acme/app", "main", "internal");
    ingest.failIndex = new Error("embedder down");
    await expect(publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).rejects.toThrow();
    expect(ingest.get(T, PROFILE_SOURCE, ID)?.contextDefaults.sensitivity).toBe("confidential");
  });

  it("a container that tightens between the sensitivity read and the write is unpublished, never left looser", async () => {
    const { ingest, reader, store, publish } = setup("internal");
    ingest.afterIndex = () => reader.set("acme/app", "main", "confidential");
    expect(await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).toEqual({ outcome: "publish_unavailable" });
    expect(ingest.get(T, PROFILE_SOURCE, ID)).toBeUndefined();
    expect((await store.get(T, ID))?.status).toBe("unpublished");
  });

  it("writes nothing for a container with no documents", async () => {
    const { ingest, reader, publish } = setup();
    reader.remove("acme/app", "main");
    expect((await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).outcome).toBe("no_container");
    expect(ingest.indexCalls).toBe(0);
  });

  it("a purge that bumped the epoch since the run started cancels the publish", async () => {
    const { ingest, store, publish } = setup();
    await store.bumpEpoch(T, ID, "acme/app", "main");
    expect((await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE, epoch: 0 })).outcome).toBe("cancelled");
    expect(ingest.indexCalls).toBe(0);
  });

  it("a purge that lands during the write is not undone", async () => {
    const { ingest, store, publish } = setup();
    const original = ingest.indexDocument.bind(ingest);
    ingest.indexDocument = async (input) => {
      const r = await original(input);
      await store.bumpEpoch(T, ID, "acme/app", "main");
      return r;
    };
    expect((await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE, epoch: 0 })).outcome).toBe("cancelled");
    expect(ingest.get(T, PROFILE_SOURCE, ID)).toBeUndefined();
  });

  it("a crash between indexDocument and the run record leaves a retry-safe state", async () => {
    const { ingest, store, publish } = setup();
    store.failNextUpsert = true;
    await expect(publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).rejects.toThrow("run record");
    expect(ingest.get(T, PROFILE_SOURCE, ID)).toBeDefined();
    expect((await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).outcome).toBe("published");
    expect((await store.get(T, ID))?.status).toBe("published");
  });

  it("does not count runs itself: RunConventions counts each run exactly once", async () => {
    const { metrics, publish } = setup();
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    expect(metrics.filter((m) => m.startsWith("conventions_runs_total"))).toEqual([]);
  });

  it("records a looser stamp BEFORE writing it, so a crash before the run record cannot leave the row claiming a stricter level than the document", async () => {
    const { ingest, reader, store, publish } = setup("confidential");
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    reader.set("acme/app", "main", "public");
    store.failNextUpsert = false;
    const original = store.upsert.bind(store);
    let calls = 0;
    store.upsert = async (t, patch) => {
      if (++calls === 2) throw new Error("crash before the run record"); // call 1 is the pending marker, call 2 the run record
      return original(t, patch);
    };
    await expect(publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).rejects.toThrow("crash");
    expect(ingest.get(T, PROFILE_SOURCE, ID)?.contextDefaults.sensitivity).toBe("public");
    expect((await store.get(T, ID))?.sensitivity).toBe("public");
  });
  it("logs one run-summary line per run: run id, outcome and estimated tokens, no content", async () => {
    const { log, publish } = setup();
    await publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    const lines = log.events.filter((e) => e.name === "conventions.run_summary");
    expect(lines).toEqual([{ name: "conventions.run_summary", fields: { tenantId: T, repo: "acme/app", branch: "main", runId: ID, outcome: "published", estimatedTokens: 0 } }]);
  });

  it("logs a run summary for a failed write too", async () => {
    const { ingest, log, publish } = setup();
    ingest.indexDocument = async () => {
      throw new Error("embed down");
    };
    await expect(publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE })).rejects.toThrow("embed down");
    expect(log.events.find((e) => e.name === "conventions.run_summary")?.fields).toMatchObject({ outcome: "failed" });
  });

  it("counts and logs redactions by pattern kind only, never the value", async () => {
    const { log, publish } = setup();
    const counts: { name: string; labels?: Record<string, string>; value?: number }[] = [];
    const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0";
    const p = new PublishProfile({ ...(publish as any).deps, metrics: { count: (name: string, labels?: Record<string, string>, value?: number) => void counts.push({ name, labels, value }) } });
    await p.execute({ tenantId: T, scope, evidence: { ...EMPTY_EVIDENCE, frameworks: [{ kind: "ci", name: "github-actions", proofPath: ".github/workflows/x.yml", detail: `run ${secret}` }] } });
    expect(counts).toContainEqual({ name: "conventions_redactions_total", labels: { kind: "github-pat" }, value: 1 });
    expect(JSON.stringify(log.events)).not.toContain(secret);
  });
});
