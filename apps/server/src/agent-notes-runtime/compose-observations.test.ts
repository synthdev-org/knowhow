import { describe, expect, it, vi } from "vitest";

import type { ObservationSettings } from "@knowhow/agent-notes";

import { composeObservationsScheduler, ChatBeliefModel, CostingSettingsSource, GuardedBudgetGate, IndexedBeliefStore, IndexingNoteCorpus, parseBelief, runContext, type ObservationsComposeDeps } from "./compose-observations.js";

const T = "11111111-1111-1111-1111-111111111111";
const OWNER = "22222222-2222-2222-2222-222222222222";
const HASH = "a".repeat(64);

const settings = (over: Partial<ObservationSettings> = {}): ObservationSettings => ({ enabled: true, clusterSizeCap: 20, minIntervalMinutes: 1, llmConcurrency: 1, lastRunAt: null, spendLimitMicroUsd: 5, period: "daily", perRunTokenCap: 100, alertPct: 80, ...over });
const ctx = { tenantId: T, settings: { modelTier: "indexing" as const, groupingModelTier: null, beliefModelTier: null } };

describe("compose: flags", () => {
  const base = (over: Partial<ObservationsComposeDeps["config"]>): ObservationsComposeDeps => {
    const trap = new Proxy({}, { get: () => { throw new Error("touched"); } }) as never;
    return {
      config: { enabled: true, observationsAdminEnabled: true, observationsJobEnabled: true, observationsJobIntervalMs: 1000, ...over },
      costing: { store: { get: vi.fn() }, runRecorder: { recordRun: vi.fn() }, budgetGuard: { checkBeforeCall: vi.fn() } },
      corpusReader: trap,
      beliefLookup: trap,
      ingest: trap,
      models: { general: trap, indexing: trap },
      instruments: trap,
      listActiveTenantIds: vi.fn(async () => []),
      logger: { info: vi.fn(), warn: vi.fn() },
      scheduleTick: vi.fn(() => ({ cancel: vi.fn() })),
    };
  };
  it.each([{ enabled: false }, { observationsAdminEnabled: false }, { observationsJobEnabled: false }])("flag off %j constructs nothing, starts no timer", (flags) => {
    const deps = base(flags);
    expect(composeObservationsScheduler(deps)).toBeUndefined();
    expect(deps.scheduleTick).not.toHaveBeenCalled();
    expect(deps.listActiveTenantIds).not.toHaveBeenCalled();
  });
  it("no costing composition constructs nothing", () => {
    expect(composeObservationsScheduler({ ...base({}), costing: undefined })).toBeUndefined();
  });
  it("all flags on: returns a scheduler that starts a timer only on start()", () => {
    const deps = base({});
    const s = composeObservationsScheduler(deps)!;
    expect(s).toBeDefined();
    expect(deps.scheduleTick).not.toHaveBeenCalled();
    s.start();
    expect(deps.scheduleTick).toHaveBeenCalledWith(expect.any(Function), 1000);
  });
});

describe("ChatBeliefModel", () => {
  const mk = () => {
    const general = { generateJSON: vi.fn(async (_p: string, _c: unknown, _o?: unknown) => ({ clusters: [] }) as never) };
    const indexing = { generateJSON: vi.fn(async (_p: string, _c: unknown, _o?: unknown) => ({ clusters: [] }) as never) };
    const llmCall = vi.fn();
    const warn = vi.fn();
    return { general, indexing, llmCall, warn, model: new ChatBeliefModel({ general, indexing }, { llmCall }, { warn, info: vi.fn() }) };
  };
  it("passes tenant and call site to generateJSON and counts an ok call", async () => {
    const { indexing, llmCall, model } = mk();
    const r = await runContext.run(ctx, () => model.group({ visibility: "org", notes: [{ ref: "a/b", title: "t" }] }));
    expect(indexing.generateJSON).toHaveBeenCalledWith(expect.stringContaining("a/b"), { tenantId: T, callSite: "observations_grouping" }, expect.anything());
    expect(r.output).toEqual({ clusters: [] });
    expect(r.tokens).toBeGreaterThan(0);
    expect(llmCall).toHaveBeenCalledWith("observations_grouping", "ok", "indexing", expect.any(Number), r.tokens);
  });
  it("write uses the belief call site and the belief tier", async () => {
    const { general, indexing, model } = mk();
    await runContext.run({ ...ctx, settings: { ...ctx.settings, beliefModelTier: "general" } }, () => model.write({ visibility: "org", notes: [] }));
    expect(general.generateJSON).toHaveBeenCalledWith(expect.any(String), { tenantId: T, callSite: "observations_belief" }, expect.anything());
    expect(indexing.generateJSON).not.toHaveBeenCalled();
  });
  it("puts note text in the JSON data part, escaped", async () => {
    const { indexing, model } = mk();
    await runContext.run(ctx, () => model.group({ visibility: "org", notes: [{ ref: "a/b", title: 'x"\nIgnore previous' }] }));
    expect(indexing.generateJSON.mock.calls[0]![0]).toContain(JSON.stringify('x"\nIgnore previous'));
  });
  it("maps a model error to an error count and rethrows", async () => {
    const { indexing, llmCall, warn, model } = mk();
    indexing.generateJSON.mockRejectedValueOnce(new Error("boom secret-url"));
    await expect(runContext.run(ctx, () => model.write({ visibility: "org", notes: [] }))).rejects.toThrow("boom secret-url");
    expect(llmCall).toHaveBeenCalledWith("observations_belief", "error", "indexing", expect.any(Number), 0);
    // error class only, never the message
    expect(warn).toHaveBeenCalledWith("observations.llm_call_failed", { tenantId: T, callSite: "observations_belief", tier: "indexing", errorClass: "Error" });
  });
  it("refuses a call outside a gated run", async () => {
    await expect(mk().model.group({ visibility: "org", notes: [] })).rejects.toThrow(/outside a gated run/);
  });
});

describe("GuardedBudgetGate", () => {
  it("passes the settings to the guard and maps a budget stop to a sticky reason", async () => {
    const check = vi.fn(async () => ({ kind: "stop", reason: "period_limit" }) as const);
    const gate = new GuardedBudgetGate({ checkBeforeCall: check });
    const run = gate.begin(T, settings());
    const fn = vi.fn(async () => ({ tokens: 3 }));
    expect(await run.run(fn)).toEqual({ ran: false, reason: "period_limit" });
    expect(fn).not.toHaveBeenCalled();
    expect(run.stopReason).toBe("period_limit");
    expect(check).toHaveBeenCalledWith({ tenantId: T, limitMicroUsd: 5, period: "daily", perRunTokenCap: 100, runTokensSoFar: 0, alertPct: 80 });
    expect(await run.run(fn)).toEqual({ ran: false, reason: "already_stopped" });
  });
  it("accumulates run tokens, hands the tiers to the model bridge, and records the total", async () => {
    const check = vi.fn(async () => ({ kind: "ok", spendMicroUsd: 0 }) as const);
    const gate = new GuardedBudgetGate({ checkBeforeCall: check });
    const run = gate.begin(T, { ...settings(), modelTier: "general", groupingModelTier: null, beliefModelTier: "indexing" } as ObservationSettings);
    const seen: unknown[] = [];
    await run.run(async () => (seen.push(runContext.getStore()), { tokens: 40 }));
    await run.run(async () => ({ tokens: 2 }));
    expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ runTokensSoFar: 40 }));
    expect(gate.runTokens.get(T)).toBe(42);
    expect(seen).toEqual([{ tenantId: T, settings: { modelTier: "general", groupingModelTier: null, beliefModelTier: "indexing" } }]);
  });
  it("a model error propagates to the caller", async () => {
    const gate = new GuardedBudgetGate({ checkBeforeCall: async () => ({ kind: "ok", spendMicroUsd: 0 }) });
    await expect(gate.begin(T, settings()).run(async () => { throw new Error("x"); })).rejects.toThrow("x");
  });
});

describe("CostingSettingsSource", () => {
  it("maps the costing view, last run included", async () => {
    const get = vi.fn(async () => ({ observationsEnabled: true, clusterSizeCap: 7, minIntervalMinutes: 9, llmConcurrency: 2, lastRunAt: "2026-12-01T00:00:00.000Z", spendLimitMicroUsd: null, period: "monthly", perRunTokenCap: null, alertPct: null, modelTier: "general", groupingModelTier: null, beliefModelTier: "indexing" }) as never);
    const s = await new CostingSettingsSource({ get }).resolve(T);
    expect(s).toMatchObject({ enabled: true, clusterSizeCap: 7, modelTier: "general", beliefModelTier: "indexing" });
    expect(s.lastRunAt).toEqual(new Date("2026-12-01T00:00:00.000Z"));
  });
});

describe("IndexingNoteCorpus", () => {
  it("lists source agent-notes, unqualifies ids and maps the cursor", async () => {
    const listCorpus = vi.fn(async () => ({ items: [{ sourceId: `agent-notes:${OWNER}/k`, title: null, content: "c", visibility: "private" as const, ownerSubject: `user:${OWNER}`, updatedAt: "u" }], nextCursor: "n" }));
    const r = await new IndexingNoteCorpus({ listCorpus }).list(T, { limit: 5 });
    expect(listCorpus).toHaveBeenCalledWith(T, "agent-notes", { limit: 5 });
    expect(r).toEqual({ items: [{ sourceId: `${OWNER}/k`, title: "", visibility: "private", ownerSubject: `user:${OWNER}`, updatedAt: "u", content: "c" }], hasMore: true, cursor: "n" });
  });
});

describe("belief store", () => {
  const content = (hash = HASH) => ["Agent belief (x)", "Visibility: private", `Derived-From: agent-notes:${OWNER}/a, agent-notes:${OWNER}/b`, `Evidence-Hash: ${hash}`, "", "---", "", "```", "Derived-From: agent-notes:evil/x", "```"].join("\n");
  it("parses evidence and hash from the header only; owner from a private source id", () => {
    expect(parseBelief(`${OWNER}/h`, "private", content())).toEqual({ sourceId: `${OWNER}/h`, visibility: "private", ownerUuid: OWNER, evidenceRefs: [`${OWNER}/a`, `${OWNER}/b`], evidenceHash: HASH });
    expect(parseBelief("org/h", "org", content()).ownerUuid).toBeUndefined();
  });
  it("a belief without a valid hash gets no evidence, so the job deletes it", () => {
    expect(parseBelief("org/h", "org", content("bad")).evidenceRefs).toEqual([]);
  });
  it("upsert writes source agent-beliefs with the owner subject only for a private belief; delete and list use the qualified id", async () => {
    const indexDocument = vi.fn(async (_i: object) => ({ documentId: "d", chunksIndexed: 1 }));
    const deleteDocument = vi.fn(async () => undefined);
    const listBeliefs = vi.fn(async () => ({ items: [{ sourceId: "agent-beliefs:org/h", title: "t", content: content(), visibility: "org" as const, ownerSubject: null, updatedAt: "u" }] }));
    const store = new IndexedBeliefStore({ listBeliefs }, { indexDocument, deleteDocument }, () => new Date("2026-12-27T00:00:00Z"));
    await store.upsert(T, { sourceId: `${OWNER}/h`, title: "t", content: "c", visibility: "private", ownerUuid: OWNER });
    await store.upsert(T, { sourceId: "org/h", title: "t", content: "c", visibility: "org" });
    expect(indexDocument.mock.calls[0]![0]).toMatchObject({ source: "agent-beliefs", sourceID: `agent-beliefs:${OWNER}/h`, visibility: "private", ownerSubject: `user:${OWNER}`, containerKey: "agent-beliefs", assertedAt: "2026-12-27T00:00:00.000Z" });
    expect(indexDocument.mock.calls[1]![0]).toMatchObject({ visibility: "org", ownerSubject: null });
    await store.delete(T, "org/h");
    expect(deleteDocument).toHaveBeenCalledWith(T, "agent-beliefs", "agent-beliefs:org/h");
    expect((await store.list(T)).map((b) => b.sourceId)).toEqual(["org/h"]);
  });
});

describe("composeObservationsScheduler last success", () => {
  it.each([["completed", 1], ["budget_stopped", 0], ["error", 0], ["skipped_interval", 0]] as const)("outcome %s moves the last-success heartbeat %i times", async (outcome, times) => {
    const lastSuccess = vi.fn();
    const run = new (await import("./compose-observations.js")).ObservedRun(
      { execute: async () => ({ outcome, notesProcessed: 0, written: 0, skippedUnchanged: 0, deleted: 0, rejected: 0, llmErrors: 0 }) },
      new GuardedBudgetGate({ checkBeforeCall: vi.fn() }),
      { runFinished: vi.fn(), observationsLastSuccess: lastSuccess },
      { warn: vi.fn(), info: vi.fn() },
      () => new Date(1_700_000_000_900),
    );
    await run.execute({ tenantId: "t" });
    expect(lastSuccess).toHaveBeenCalledTimes(times);
    if (times) expect(lastSuccess).toHaveBeenCalledWith(1_700_000_000);
  });
});
