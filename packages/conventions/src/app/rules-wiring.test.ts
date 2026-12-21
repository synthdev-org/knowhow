// Sourced rules, Phase 3 wiring: SyncRules, RunConventions -> sync -> publish, PurgeProfiles, ReconcileProfiles (docs/plans/plan-conventions-sourced-rules.md R12, R23, R24).
import { describe, expect, it } from "vitest";

import { EMPTY_EVIDENCE, FakeIngest, FakeReader, InMemoryRunStore, RecordingLog } from "../testing/in-memory.js";
import type { EvidenceBundle } from "./build-deterministic-evidence.js";
import { PublishProfile } from "./publish-profile.js";
import { PurgeProfiles } from "./purge-profiles.js";
import { ReconcileProfiles } from "./reconcile-profiles.js";
import { RunConventions } from "./run-conventions.js";
import { pathKeyOf } from "../domain/rules/normalise.js";
import { candidate, ID, NOW, RULE_A, RULE_B, rulesWorld, scope, T } from "./rules-test-support.js";
import { isHarvestComplete } from "./sync-rules.js";

const BASE_STATS: EvidenceBundle["stats"] = { filesConsidered: 3, filesRead: 3, filesParsed: 3, filesFailed: 0, truncated: false, skipped: [], redactions: {} };
const bundle = (over: Partial<EvidenceBundle> = {}): EvidenceBundle => ({ ...EMPTY_EVIDENCE, frameworks: [...EMPTY_EVIDENCE.frameworks], measured: [...EMPTY_EVIDENCE.measured], idioms: [], contextDefaults: null, stats: BASE_STATS, ...over });

describe("isHarvestComplete (R12): only a truncated container read is doubtful; per-file doubt is per path", () => {
  const ok = { abstained: {}, grammarExcluded: {}, sources: {}, failedClasses: [] as never[] };
  it.each([
    ["a clean harvest", { rulesHarvest: ok }, true],
    ["no harvest result at all (verifier failed)", {}, false],
    ["the file cap cut the list", { rulesHarvest: ok, stats: { ...BASE_STATS, truncated: true } }, false],
    ["a file skipped as too large", { rulesHarvest: ok, stats: { ...BASE_STATS, skipped: [{ path: "a", reason: "x" } as never] } }, false],
    // Gap 4: one bad file no longer freezes every other file's stale transitions (its own path is held in `ruleSources.unfinishedPaths`).
    ["a failed class", { rulesHarvest: { ...ok, failedClasses: ["eslint" as const] } }, true],
    ["a file skipped whole", { rulesHarvest: { ...ok, abstained: { adr: { skipped_whole: 1 } } } }, true],
    ["a file too broad", { rulesHarvest: { ...ok, abstained: { adr: { file_too_broad: 1 } } } }, true],
    ["ordinary abstentions", { rulesHarvest: { ...ok, abstained: { adr: { too_long: 3, secret_like: 1 } } } }, true],
  ])("%s -> %s", (_name, over, want) => {
    expect(isHarvestComplete({ stats: BASE_STATS, ...over } as never)).toBe(want);
  });
});

describe("SyncRules", () => {
  it("writes nothing once a purge bumped the epoch (the sync observed a lower one)", async () => {
    const w = rulesWorld();
    await w.runs.bumpEpoch(T, ID, "acme/app", "main");
    const out = await w.syncRules.execute({ tenantId: T, profileId: ID, candidates: [candidate(RULE_A)], complete: true, sourceHashes: {}, epoch: 0 });
    expect(out).toBe("cancelled");
    expect(w.rules.rows.size).toBe(0);
  });

  it("logs counts only, never the quote", async () => {
    const w = rulesWorld();
    await w.harvest([candidate(RULE_A)]);
    const ev = w.log.events.find((e) => e.name === "conventions.rules_synced")!;
    expect(ev.fields).toMatchObject({ inserted: 1, complete: true });
    expect(JSON.stringify(ev)).not.toContain("adapters");
  });
});

describe("a file that becomes skipped whole un-publishes its approved rules (Gap 2)", () => {
  it("an approved rule leaves the published document on the next run even though that run is incomplete", async () => {
    const w = rulesWorld();
    const c = candidate(RULE_A);
    await w.harvest([c]);
    await w.publishNow();
    await w.decide(c.ruleId, "approve", "pending");
    expect(w.content()).toContain(RULE_A);
    await w.harvest([], false, { skippedPathKeys: [pathKeyOf(c.path)] }); // the file now holds a secret: it is removed before the harvest
    await w.publishNow();
    expect(w.content()).not.toContain(RULE_A);
    expect((await w.rules.get(T, ID, c.ruleId))!.status).toBe("stale");
    await w.harvest([c]); // the secret is gone, the line is back: the approval is restored
    await w.publishNow();
    expect(w.content()).toContain(RULE_A);
  });

  it("a file not harvested in full keeps its approved rule while a deleted file's rule goes stale (Gap 4)", async () => {
    const w = rulesWorld();
    const kept = candidate(RULE_A, { path: "docs/rules/big.md" });
    const gone = candidate(RULE_B, { path: "docs/rules/old.md" });
    await w.harvest([kept, gone]);
    await w.decide(kept.ruleId, "approve", "pending");
    await w.decide(gone.ruleId, "approve", "pending");
    await w.harvest([], true, { unfinishedPaths: ["docs/rules/big.md"] });
    expect((await w.rules.get(T, ID, kept.ruleId))!.status).toBe("approved");
    expect((await w.rules.get(T, ID, gone.ruleId))!.status).toBe("stale");
  });
});

describe("RunConventions with rules on", () => {
  function runWorld(evidence: () => Promise<EvidenceBundle>, syncOk = true) {
    const w = rulesWorld();
    w.reader.setFiles("acme/app", "main", { "package.json": "m" });
    const run = new RunConventions({
      evidence: { execute: evidence },
      publish: w.publish,
      syncRules: syncOk ? w.syncRules : { execute: async () => { throw new Error("injected sync failure"); } },
      reader: w.reader, store: w.runs, log: w.log, now: () => NOW, enabled: true, tenantIds: [T], rulesEnabled: true,
    });
    return { w, run };
  }

  it("harvests into pending rows, publishes none of them, and publishes a rule only after it is approved", async () => {
    const c = candidate(RULE_A);
    const { w, run } = runWorld(async () => bundle({ ruleCandidates: [c], rulesHarvest: { abstained: {}, grammarExcluded: {}, sources: {}, failedClasses: [] } }));
    expect(await run.runContainer(T, { repo: "acme/app", branch: "main" })).toMatchObject({ outcome: "published" });
    expect((await w.rules.get(T, ID, c.ruleId))!.status).toBe("pending");
    expect(w.content()).not.toContain(RULE_A);
    await w.decide(c.ruleId, "approve", "pending");
    expect(w.content()).toContain(RULE_A);
  });

  it("a sync failure never fails the profile (R26)", async () => {
    const { w, run } = runWorld(async () => bundle({ ruleCandidates: [candidate(RULE_A)] }), false);
    expect((await run.runContainer(T, { repo: "acme/app", branch: "main" })).outcome).toBe("published");
    expect(w.log.events.some((e) => e.name === "conventions.rules_sync_failed")).toBe(true);
  });

  it("flag off: no rules dependency, no baseContent, document byte-identical to one published with rules wired and nothing approved (R24)", async () => {
    const off = new FakeIngest();
    const reader = new FakeReader();
    reader.set("acme/app", "main", "internal");
    const runs = new InMemoryRunStore();
    await new PublishProfile({ ingest: off, reader, store: runs, log: new RecordingLog(), now: () => NOW }).execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
    expect((await runs.get(T, ID))!.baseContent).toBeNull();
    const on = rulesWorld();
    await on.publishNow();
    expect(on.content()).toBe(off.get(T, "conventions", ID)!.content);
  });
});

describe("PurgeProfiles removes the quotes (retention)", () => {
  it("deletes the profile's rule rows and leaves another tenant's", async () => {
    const w = rulesWorld({ tenantIds: [T, "tenant-b"] });
    const c = candidate(RULE_A);
    await w.harvest([c]);
    await w.rules.sync("tenant-b", ID, [c], { nowIso: NOW.toISOString(), complete: true, sourceHashes: {} });
    await w.publishNow();
    const purge = new PurgeProfiles({ ingest: w.ingest, store: w.runs, rules: w.rules, log: w.log, tenants: { listCreatedBefore: async () => [] } });
    await purge.execute({ tenantIds: [T] });
    expect(await w.rules.get(T, ID, c.ruleId)).toBeNull();
    expect(await w.rules.get("tenant-b", ID, c.ruleId)).not.toBeNull();
  });
});

describe("ReconcileProfiles picks up rules_dirty", () => {
  const tenants = { listCreatedBefore: async () => [{ id: T, createdAt: new Date(0) }] };
  async function dirtyWorld() {
    const w = rulesWorld();
    const c = candidate(RULE_A);
    await w.harvest([c]);
    await w.publishNow();
    await w.decide(c.ruleId, "approve", "pending");
    await w.decide(c.ruleId, "suspend", "approved");
    return { w, c };
  }

  it("flag turned off: the next reconcile tick publishes the document WITHOUT the rules section, once, and forgets the base (the kill switch)", async () => {
    const w = rulesWorld();
    const c = candidate(RULE_A);
    await w.harvest([c]);
    await w.publishNow();
    await w.decide(c.ruleId, "approve", "pending");
    const base = (await w.runs.get(T, ID))!.baseContent!;
    expect(w.content()).toContain(RULE_A);
    const off = () => new ReconcileProfiles({ ingest: w.ingest, reader: w.reader, store: w.runs, tenants, log: w.log, now: () => NOW }); // no `republish`: rules wiring is absent
    expect((await off().execute())[0]!.restamped).toBe(1);
    expect(w.content()).toBe(base);
    expect(w.content()).not.toContain(RULE_A);
    expect((await w.runs.get(T, ID))!.baseContent).toBeNull();
    expect((await off().execute())[0]!.restamped).toBe(0); // idempotent: nothing left to strip
  });

  it("flag on: a tick with no owed decision and an unchanged sensitivity leaves the published rules section alone", async () => {
    const { w, c } = await dirtyWorld();
    await w.rules.decide(T, ID, c.ruleId, "reinstate", "suspended", "admin-1", NOW.toISOString());
    await w.republish.execute(T, ID);
    const before = w.content();
    await new ReconcileProfiles({ ingest: w.ingest, reader: w.reader, store: w.runs, tenants, log: w.log, now: () => NOW, republish: w.republish }).execute();
    expect(w.content()).toBe(before);
    expect(before).toContain(RULE_A);
  });

  it("republishes an owed decision and clears the marker", async () => {
    const { w, c } = await dirtyWorld();
    await w.rules.decide(T, ID, c.ruleId, "reinstate", "suspended", "admin-1", NOW.toISOString());
    await w.runs.upsert(T, { profileId: ID, repo: "acme/app", branch: "main", rulesDirty: true });
    expect(w.content()).not.toContain(RULE_A);
    await new ReconcileProfiles({ ingest: w.ingest, reader: w.reader, store: w.runs, tenants, log: w.log, now: () => NOW, republish: w.republish }).execute();
    expect(w.content()).toContain(RULE_A);
    expect((await w.runs.get(T, ID))!.rulesDirty).toBe(false);
  });

  it("while a decision is still owed, a sensitivity re-stamp publishes the BASE document, never a stored section that predates the decision", async () => {
    const { w, c } = await dirtyWorld();
    await w.rules.decide(T, ID, c.ruleId, "reinstate", "suspended", "admin-1", NOW.toISOString());
    await w.republish.execute(T, ID);
    expect(w.content()).toContain(RULE_A);
    // The admin suspends it again but the republish is deferred (lease held), then the container tightens.
    await w.rules.decide(T, ID, c.ruleId, "suspend", "approved", "admin-1", NOW.toISOString());
    await w.runs.upsert(T, { profileId: ID, repo: "acme/app", branch: "main", rulesDirty: true, leaseExpiresAt: new Date(NOW.getTime() + 60_000).toISOString() });
    w.reader.set("acme/app", "main", "confidential");
    await new ReconcileProfiles({ ingest: w.ingest, reader: w.reader, store: w.runs, tenants, log: w.log, now: () => NOW, republish: w.republish }).execute();
    expect(w.ingest.get(T, "conventions", ID)!.contextDefaults.sensitivity).toBe("confidential");
    expect(w.content()).not.toContain(RULE_A);
  });
});
