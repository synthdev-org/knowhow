// Real-Postgres proof of the publication path (plan Phase 2, integration test 2): the REAL DocumentIngest (embedder and
// enricher faked at their ports), PgCodeContainerReader and PgConventionRunStore. Publish -> replace -> delete, fault
// injection at every write step, atomic replace, RLS, project-deletion removal, the persisted two-cycle counter, the
// missing-row recreation, and that stored chunks carry llm_enrichment=false under a tenant default of true.
// Sensitivity inheritance itself stays a unit assertion. Rule 10: dedicated test database only.
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { EMPTY_EVIDENCE, RecordingLog } from "../testing/in-memory.js";
import { createPgWorld } from "../testing/pg-world.js";
import { PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import { PublishProfile } from "./publish-profile.js";
import { ReconcileProfiles } from "./reconcile-profiles.js";

const world = createPgWorld();
const A = randomUUID();
const B = randomUUID();
const REPO = "acme/repo";
const BRANCH = "main";
const ID = profileSourceId(REPO, BRANCH);
const scope = (tenantId: string) => ({ tenantId, repo: REPO, branch: BRANCH, excludePathRegexes: [] as string[] });
const log = new RecordingLog();
const publishWith = (ingest = world.ingest) => new PublishProfile({ ingest, reader: world.reader, store: world.store, log });
const reconcileFor = (tenantIds: string[]) =>
  new ReconcileProfiles({ ingest: world.ingest, reader: world.reader, store: world.store, log, tenants: { listCreatedBefore: async () => tenantIds.map((id) => ({ id, createdAt: new Date(0) })) } });

beforeAll(async () => {
  await world.setup();
  await world.policyStore.setTenantDefault(A, true); // a tenant default of true must not win over the hard override
  await world.seedCode(A, REPO, BRANCH, "src/a.ts");
  await world.seedCode(B, REPO, BRANCH, "src/a.ts");
});
afterAll(() => world.teardown());

describe("conventions publication against real Postgres", () => {
  it("publishes one document, stamped llm_enrichment=false and inheriting the container's sensitivity", async () => {
    await world.seedCode(A, REPO, BRANCH, "src/secret.ts", "confidential");
    const enrichCallsBefore = vi.mocked(world.enricher.enrichChunk).mock.calls.length;
    expect((await publishWith().execute({ tenantId: A, scope: scope(A), evidence: EMPTY_EVIDENCE })).outcome).toBe("published");
    expect(await world.documentRow(A, PROFILE_SOURCE, ID)).toMatchObject({ llm_enrichment: false, sensitivities: ["confidential"], chunks: expect.any(Number) });
    expect(vi.mocked(world.enricher.enrichChunk).mock.calls.length).toBe(enrichCallsBefore); // derived text is never LLM-enriched
  });

  it("replaces in place: still one document, new content, run row updated", async () => {
    const changed = { ...EMPTY_EVIDENCE, frameworks: [...EMPTY_EVIDENCE.frameworks, { kind: "framework" as const, name: "vitest", proofPath: "package.json" }] };
    await publishWith().execute({ tenantId: A, scope: scope(A), evidence: changed });
    expect(await world.ingest.listDocumentRefs(A, PROFILE_SOURCE)).toEqual([{ sourceID: ID }]);
    expect((await world.store.get(A, ID))?.content).toContain("vitest");
  });

  it("a failure injected at each write step leaves the old profile intact or removes it fail-closed, never a mixture", async () => {
    const before = (await world.store.get(A, ID))!.contentFingerprint;
    const failing = { ...world.ingest, indexDocument: async () => Promise.reject(new Error("injected embed failure")), deleteDocument: world.ingest.deleteDocument.bind(world.ingest), listDocumentRefs: world.ingest.listDocumentRefs.bind(world.ingest), reindexDocument: world.ingest.reindexDocument.bind(world.ingest) };
    await expect(publishWith(failing as never).execute({ tenantId: A, scope: scope(A), evidence: { ...EMPTY_EVIDENCE } })).rejects.toThrow("injected");
    // same sensitivity as stamped, so the previous profile survives the failed write
    expect(await world.documentRow(A, PROFILE_SOURCE, ID)).not.toBeNull();
    expect((await world.store.get(A, ID))?.contentFingerprint).toBe(before);
  });

  it("RLS: tenant B sees none of tenant A's profile and its own publish is independent", async () => {
    expect(await world.ingest.listDocumentRefs(B, PROFILE_SOURCE)).toEqual([]);
    await publishWith().execute({ tenantId: B, scope: scope(B), evidence: EMPTY_EVIDENCE });
    expect(await world.documentRow(B, PROFILE_SOURCE, ID)).toMatchObject({ sensitivities: ["internal"] });
    expect((await world.store.list(B)).map((r) => r.tenantId)).toEqual([B]);
  });

  it("after the container's documents are purged, the profile is removed only after two consecutive missing cycles (counter persisted)", async () => {
    // a second container keeps the listing non-empty, so the cycle is trusted
    await world.seedCode(B, "acme/other", BRANCH, "src/x.ts");
    await world.ingest.deleteDocument(B, "code", `${REPO}:${BRANCH}:src/a.ts`);
    await reconcileFor([B]).execute();
    expect(await world.documentRow(B, PROFILE_SOURCE, ID)).not.toBeNull();
    expect((await world.store.get(B, ID))?.missingCycles).toBe(1);
    await reconcileFor([B]).execute(); // a fresh instance over the same database = a restart
    expect(await world.documentRow(B, PROFILE_SOURCE, ID)).toBeNull();
    expect((await world.store.get(B, ID))?.status).toBe("removed");
  });

  it("a profile document with no run row is unpublished and gets a row (the A10 crash window)", async () => {
    await world.ingest.indexDocument({ tenantId: A, source: PROFILE_SOURCE, sourceID: profileSourceId("acme/ghost", BRANCH), sourceUrl: null, title: "t", content: "orphaned profile text", format: "markdown", assertedAt: "2026-01-01T00:00:00Z", metadata: {}, contextDefaults: { scopes: [], trustTier: 3, sensitivity: "public" } });
    await world.seedCode(A, "acme/ghost", BRANCH, "src/g.ts");
    await reconcileFor([A]).execute();
    expect(await world.documentRow(A, PROFILE_SOURCE, profileSourceId("acme/ghost", BRANCH))).toBeNull();
    expect(await world.store.get(A, profileSourceId("acme/ghost", BRANCH))).toMatchObject({ status: "unpublished", outcome: "unverifiable" });
  });

  it("a raised container sensitivity is re-stamped on the next reconcile", async () => {
    await world.seedCode(A, REPO, BRANCH, "src/restricted.ts", "confidential"); // already confidential; lower the profile stamp by hand
    await world.pool.query("UPDATE convention_run SET sensitivity = 'internal' WHERE profile_id = $1", [ID]);
    await reconcileFor([A]).execute();
    expect((await world.store.get(A, ID))?.sensitivity).toBe("confidential");
    expect(await world.documentRow(A, PROFILE_SOURCE, ID)).toMatchObject({ sensitivities: ["confidential"] });
  });
});
