import { describe, expect, it } from "vitest";
import { noopNotesMetrics, type NotesMetrics } from "../domain/notes-metrics.js";
import { DEFAULT_NOTES_LIMITS } from "./config.js";
import { ExpireStaleNotes } from "./expire-stale-notes.js";
import { FakeNotes, ME, OTHER, TENANT } from "./test-support.js";

const NOW = "2027-01-01T00:00:00Z";
const PAST = "2026-06-01T00:00:00Z";
const FUTURE = "2028-01-01T00:00:00Z";

const mk = (over: { limits?: Partial<typeof DEFAULT_NOTES_LIMITS> } = {}) => {
  const fake = new FakeNotes();
  const events: string[] = [];
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const metrics: NotesMetrics = {
    ...noopNotesMetrics,
    expired: (v) => void events.push(`expired:${v}`),
    expirySweepRun: (o) => void events.push(`run:${o}`),
    expirySweepDuration: (s) => void events.push(`duration:${s}`),
    expiryDeferred: (r) => void events.push(`deferred:${r}`),
    expiryError: (st) => void events.push(`error:${st}`),
    pushError: (src) => void events.push(`pushError:${src}`),
  };
  let t = 0;
  const uc = new ExpireStaleNotes({
    pusher: fake, catalog: fake, inbox: fake, metrics, clock: () => (t += 500),
    limits: { ...DEFAULT_NOTES_LIMITS, ...over.limits },
    logger: { info: (event, fields) => void logs.push({ event, fields }), warn: (event, fields) => void logs.push({ event, fields }), debug: (event, fields) => void logs.push({ event: `debug:${event}`, fields }) },
  });
  return { fake, uc, events, logs };
};
const deleted = (f: FakeNotes) => f.pushed.map((p) => (p.event.type === "delete" ? p.event.sourceId : "?")).sort();

describe("ExpireStaleNotes", () => {
  it("is a no-op when nothing is expired (future expiry and no expiry untouched)", async () => {
    const { fake, uc, events } = mk();
    fake.seed(TENANT, `${ME}/future`, "t", "u", "org", "SECRET BODY", FUTURE);
    fake.seed(TENANT, `${ME}/forever`);
    expect(await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 })).toEqual({ outcome: "ok", expired: { private: 0, org: 0, group: 0 }, failed: 0, deferred: false });
    expect(fake.pushed).toEqual([]);
    expect(events).toEqual(["run:ok", "duration:0.5"]);
  });

  it("expires private and org notes of every author through delete pushes and counts by visibility", async () => {
    const { fake, uc, events } = mk();
    fake.seed(TENANT, `${ME}/a`, "t", "u", "private", undefined, PAST);
    fake.seed(TENANT, `${OTHER}/b`, "t", "u", "org", undefined, PAST);
    const out = await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(out).toMatchObject({ outcome: "ok", expired: { private: 1, org: 1 }, failed: 0, deferred: false });
    expect(deleted(fake)).toEqual([`${ME}/a`, `${OTHER}/b`]);
    expect(fake.pushed.every((p) => p.tenantId === TENANT && p.event.type === "delete")).toBe(true);
    expect(events).toContain("expired:private");
    expect(events).toContain("expired:org");
  });

  it("only sweeps the named tenant", async () => {
    const { fake, uc } = mk();
    fake.seed("tenant-b", `${ME}/a`, "t", "u", "org", undefined, PAST);
    await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(fake.pushed).toEqual([]);
  });

  it("a replay is idempotent: the same deletes are queued again, never a different effect, and a still-pending delete is not queued twice", async () => {
    const { fake, uc } = mk();
    fake.seed(TENANT, `${ME}/a`, "t", "u", "org", undefined, PAST);
    await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    fake.pendingIds.add(`${ME}/a`);
    await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(deleted(fake)).toEqual([`${ME}/a`]);
    fake.pendingIds.clear();
    await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(deleted(fake)).toEqual([`${ME}/a`, `${ME}/a`]);
  });

  it("one failing push does not abort the others and the outcome is partial", async () => {
    const { fake, uc, events } = mk();
    for (const k of ["a", "b", "c"]) fake.seed(TENANT, `${ME}/${k}`, "t", "u", "org", undefined, PAST);
    const real = fake.push.bind(fake);
    fake.push = async (t, e) => (e.type === "delete" && e.sourceId.endsWith("/b") ? Promise.reject(new Error("down")) : real(t, e));
    expect(await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 })).toMatchObject({ outcome: "partial", failed: 1, expired: { org: 2, private: 0 } });
    expect(deleted(fake)).toEqual([`${ME}/a`, `${ME}/c`]);
    expect(events).toContain("run:partial");
  });

  it("every push failing, or an unreadable catalog, is outcome error and does not throw", async () => {
    const { fake, uc } = mk();
    fake.seed(TENANT, `${ME}/a`, "t", "u", "org", undefined, PAST);
    fake.failPush = true;
    expect(await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 })).toMatchObject({ outcome: "error", failed: 1 });
    fake.failPush = false;
    fake.failCatalog = true;
    expect(await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 })).toMatchObject({ outcome: "error" });
  });

  it("the backlog guard queues only what fits under inboxMax and defers the rest; a full inbox queues nothing", async () => {
    const { fake, uc } = mk({ limits: { inboxMax: 10 } });
    for (let i = 0; i < 5; i++) fake.seed(TENANT, `${ME}/k${i}`, "t", "u", "org", undefined, PAST);
    fake.pending.set(TENANT, 8);
    expect(await uc.execute({ tenantId: TENANT, now: NOW, batch: 5 })).toMatchObject({ outcome: "ok", expired: { org: 2 }, deferred: true });
    fake.pushed.length = 0;
    fake.pending.set(TENANT, 10);
    expect(await uc.execute({ tenantId: TENANT, now: NOW, batch: 5 })).toMatchObject({ expired: { org: 0 }, deferred: true });
    expect(fake.pushed).toEqual([]);
  });

  it("a tick is bounded by batch, across pages", async () => {
    const { fake, uc } = mk();
    for (let i = 0; i < 250; i++) fake.seed(TENANT, `${ME}/k${String(i).padStart(3, "0")}`, "t", "u", "org", undefined, PAST);
    expect(await uc.execute({ tenantId: TENANT, now: NOW, batch: 150 })).toMatchObject({ expired: { org: 150 }, deferred: true });
    expect(fake.pushed).toHaveLength(150);
    fake.pushed.length = 0;
    expect(await uc.execute({ tenantId: TENANT, now: NOW, batch: 1000 })).toMatchObject({ expired: { org: 250 }, deferred: false });
  });

  it("logs author and key per note at debug only, one info summary per tenant, and never a body or title", async () => {
    const { fake, uc, logs } = mk();
    fake.seed(TENANT, `${ME}/payments/retry`, "TITLE-X", "u", "org", "BODY-X", PAST);
    fake.seed(TENANT, `${ME}/b`, "t", "u", "private", undefined, PAST);
    await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(logs.filter((l) => l.event === "agent_notes.expire")).toEqual([]);
    expect(logs).toContainEqual({ event: "debug:agent_notes.expire", fields: { tenantId: TENANT, author: ME, key: "payments/retry" } });
    expect(logs.filter((l) => l.event === "agent_notes.expire_tenant")).toEqual([
      { event: "agent_notes.expire_tenant", fields: { tenantId: TENANT, expired_private: 1, expired_org: 1, failed: 0, deferred: false, duration_ms: 500 } },
    ]);
    expect(JSON.stringify(logs)).not.toMatch(/BODY-X|TITLE-X/);
  });

  it("an idle ok sweep logs nothing at info or warn", async () => {
    const { uc, logs } = mk();
    await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(logs).toEqual([]);
  });

  it("a failing push warns once as agent_notes.expire_failed with the error class only, and counts push stage and sweep source", async () => {
    const { fake, uc, events, logs } = mk();
    for (const k of ["a", "b"]) fake.seed(TENANT, `${ME}/${k}`, "t", "u", "org", undefined, PAST);
    fake.failPush = true;
    await uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(events.filter((e) => e.startsWith("error:") || e.startsWith("pushError:"))).toEqual(["pushError:sweep", "error:push", "pushError:sweep", "error:push"]);
    const warns = logs.filter((l) => l.event === "agent_notes.expire_failed");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.fields).toMatchObject({ tenantId: TENANT, outcome: "error", failed: 2, stages: [{ stage: "push", kind: "Error" }] });
    expect(JSON.stringify(logs)).not.toContain("runtime down");
  });

  it("separates a failed backlog read from a failed catalog read", async () => {
    const a = mk();
    a.fake.pendingCount = () => Promise.reject(new TypeError("pg"));
    await a.uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(a.events).toContain("error:backlog");
    expect(a.logs.find((l) => l.event === "agent_notes.expire_failed")!.fields).toMatchObject({ stages: [{ stage: "backlog", kind: "TypeError" }] });
    const b = mk();
    b.fake.failCatalog = true;
    await b.uc.execute({ tenantId: TENANT, now: NOW, batch: 10 });
    expect(b.events).toContain("error:catalog");
    expect(b.events).not.toContain("error:backlog");
  });

  it("reports why a sweep deferred: inbox_full when the room is below the batch, batch_cap when the batch itself capped it", async () => {
    const full = mk({ limits: { inboxMax: 10 } });
    for (let i = 0; i < 5; i++) full.fake.seed(TENANT, `${ME}/k${i}`, "t", "u", "org", undefined, PAST);
    full.fake.pending.set(TENANT, 8);
    expect(await full.uc.execute({ tenantId: TENANT, now: NOW, batch: 5 })).toMatchObject({ deferred: true, deferredReason: "inbox_full" });
    expect(full.events.filter((e) => e.startsWith("deferred:"))).toEqual(["deferred:inbox_full"]);
    const cap = mk();
    for (let i = 0; i < 5; i++) cap.fake.seed(TENANT, `${ME}/k${i}`, "t", "u", "org", undefined, PAST);
    expect(await cap.uc.execute({ tenantId: TENANT, now: NOW, batch: 3 })).toMatchObject({ deferred: true, deferredReason: "batch_cap" });
    expect(cap.events.filter((e) => e.startsWith("deferred:"))).toEqual(["deferred:batch_cap"]);
    const none = mk();
    await none.uc.execute({ tenantId: TENANT, now: NOW, batch: 3 });
    expect(none.events.some((e) => e.startsWith("deferred:"))).toBe(false);
  });
});
