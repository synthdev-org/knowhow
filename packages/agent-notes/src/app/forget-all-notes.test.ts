import { describe, expect, it, vi } from "vitest";
import { noopNotesMetrics, type NotesMetrics } from "../domain/notes-metrics.js";
import { DEFAULT_NOTES_LIMITS } from "./config.js";
import { ForgetAllNotes } from "./forget-all-notes.js";
import { FakeNotes, ME, OTHER, TENANT } from "./test-support.js";

const mk = (limits = DEFAULT_NOTES_LIMITS) => {
  const fake = new FakeNotes();
  const metrics = Object.fromEntries(Object.keys(noopNotesMetrics).map((k) => [k, vi.fn()])) as unknown as NotesMetrics & { [K in keyof NotesMetrics]: ReturnType<typeof vi.fn> };
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const logger = { info: (event: string, fields: Record<string, unknown>) => void logs.push({ event, fields }), warn: (event: string, fields: Record<string, unknown>) => void logs.push({ event, fields }) };
  const uc = new ForgetAllNotes({ pusher: fake, pending: fake, catalog: fake, inbox: fake, metrics, limits, logger });
  return { fake, metrics, uc, logs, run: (confirm: unknown, author = ME, tenant = TENANT) => uc.execute({ tenantId: tenant, authorUuid: author, confirm }) };
};
const deleted = (f: FakeNotes) => f.pushed.map((p) => p.event.sourceId).sort();

describe("ForgetAllNotes", () => {
  it.each([undefined, false, "true", 1, null])("without a literal confirm (%s) touches nothing and counts a denial", async (confirm) => {
    const { fake, metrics, run } = mk();
    fake.seedMany(TENANT, ME, 2);
    expect(await run(confirm)).toEqual({ ok: false, error: { kind: "confirm_required" } });
    expect(fake.pushed).toEqual([]);
    expect(fake.dropCalls).toEqual([]);
    expect(metrics.forgetAll).toHaveBeenCalledWith("denied", "user");
  });

  it("queues a delete for each of the caller's own notes only: another author's and another tenant's are untouched", async () => {
    const { fake, metrics, run } = mk();
    fake.seedMany(TENANT, ME, 2, "private");
    fake.seed(TENANT, `${ME}/shared`, "t", "2026-02-01T00:00:00Z", "org");
    fake.seedMany(TENANT, OTHER, 2);
    fake.seedMany("tenant-b", ME, 2);
    expect(await run(true)).toEqual({ ok: true, value: { status: "accepted", requested: 3, pendingDropped: 0 } });
    expect(deleted(fake)).toEqual([`${ME}/k0000`, `${ME}/k0001`, `${ME}/shared`]);
    expect(fake.pushed.every((p) => p.tenantId === TENANT)).toBe(true);
    expect(fake.dropCalls).toEqual([{ tenantId: TENANT, authorUuid: ME }]);
    expect(metrics.forgotten.mock.calls.map((c) => c[0]).sort()).toEqual(["org", "private", "private"]);
    expect(metrics.forgetAll).toHaveBeenCalledWith("ok", "user");
    expect(metrics.forgetAllRequested).toHaveBeenCalledWith(3);
  });

  it("privateOnly (member removal) deletes only private notes, keeps org notes, and drops only PENDING PRIVATE upserts", async () => {
    const { fake, uc } = mk();
    fake.seedMany(TENANT, ME, 2, "private");
    fake.seed(TENANT, `${ME}/shared`, "t", "2026-02-01T00:00:00Z", "org");
    fake.pendingUpserts.add(`${TENANT}|${ME}/k0000`).add(`${TENANT}|${ME}/queued-private`).add(`${TENANT}|${ME}/queued-org`);
    fake.pendingPrivate.add(`${TENANT}|${ME}/k0000`).add(`${TENANT}|${ME}/queued-private`);
    // S1/F1: the queued edit of an indexed private note no longer hides it behind a "pending" skip; it is dropped, then the delete is queued.
    expect(await uc.execute({ tenantId: TENANT, authorUuid: ME, confirm: true, privateOnly: true })).toEqual({ ok: true, value: { status: "accepted", requested: 2, pendingDropped: 2 } });
    expect(deleted(fake)).toEqual([`${ME}/k0000`, `${ME}/k0001`]);
    expect([...fake.pendingUpserts]).toEqual([`${TENANT}|${ME}/queued-org`]);
    expect(fake.dropCalls).toEqual([{ tenantId: TENANT, authorUuid: ME }]);
  });

  it("drops pending-only notes (not yet indexed) of the caller and no one else's", async () => {
    const { fake, run } = mk();
    fake.pendingUpserts.add(`${TENANT}|${ME}/p1`).add(`${TENANT}|${ME}/p2`).add(`${TENANT}|${OTHER}/p1`).add(`tenant-b|${ME}/p1`);
    expect(await run(true)).toEqual({ ok: true, value: { status: "accepted", requested: 0, pendingDropped: 2 } });
    expect([...fake.pendingUpserts].sort()).toEqual([`${TENANT}|${OTHER}/p1`, `tenant-b|${ME}/p1`]);
    expect(fake.pushed).toEqual([]);
  });

  it("counts dropped pending upserts, labels member removal as its own source, and logs via (never a key)", async () => {
    const { fake, metrics, uc, logs } = mk();
    fake.pendingUpserts.add(`${TENANT}|${ME}/p1`);
    fake.seedMany(TENANT, ME, 1, "private");
    await uc.execute({ tenantId: TENANT, authorUuid: ME, confirm: true });
    expect(metrics.forgetAllPendingDropped).toHaveBeenCalledWith(1);
    expect(logs.at(-1)).toEqual({ event: "agent_notes.write", fields: { tenantId: TENANT, author: ME, operation: "forget_all", requested: 1, pendingDropped: 1, remaining: false, via: "http" } });
    fake.seedMany(TENANT, ME, 1, "private");
    await uc.execute({ tenantId: TENANT, authorUuid: ME, confirm: true, privateOnly: true });
    expect(metrics.forgetAll).toHaveBeenLastCalledWith("ok", "member_removal");
    expect(logs.at(-1)!.fields).toMatchObject({ via: "member_removal" });
    await uc.execute({ tenantId: TENANT, authorUuid: ME, confirm: true, via: "mcp" });
    expect(logs.at(-1)!.fields).toMatchObject({ via: "mcp" });
  });

  it("warns on a denied attempt and on each failure stage, with no key or note content", async () => {
    const denied = mk();
    await denied.run(false);
    expect(denied.logs).toEqual([{ event: "agent_notes.forget_all_denied", fields: { tenantId: TENANT, author: ME, reason: "confirm_required", via: "http" } }]);
    const drop = mk();
    drop.fake.failDrop = true;
    await drop.run(true);
    expect(drop.logs).toEqual([{ event: "agent_notes.forget_all_failed", fields: { tenantId: TENANT, author: ME, stage: "pending_drop", requested: 0, via: "http" } }]);
    const read = mk();
    read.fake.failCatalog = true;
    await read.run(true);
    expect(read.logs.at(-1)!.fields).toMatchObject({ stage: "backlog_read" });
    const push = mk();
    push.fake.seedMany(TENANT, ME, 2);
    push.fake.failPush = true;
    await push.run(true);
    expect(push.logs.at(-1)!.fields).toMatchObject({ stage: "push" });
    expect(push.metrics.pushError).toHaveBeenCalled();
  });

  it("pages through more notes than one page", async () => {
    const { fake, run } = mk();
    fake.seedMany(TENANT, ME, 250);
    expect(await run(true)).toMatchObject({ ok: true, value: { requested: 250 } });
    expect(new Set(deleted(fake)).size).toBe(250);
  });

  it("stops at the backlog guard with a partial result, and a retry finishes the rest without re-queuing", async () => {
    const { fake, metrics, run } = mk({ ...DEFAULT_NOTES_LIMITS, inboxMax: 5 });
    fake.seedMany(TENANT, ME, 8);
    fake.pending.set(TENANT, 2);
    expect(await run(true)).toEqual({ ok: true, value: { status: "accepted", requested: 3, pendingDropped: 0, remaining: true, retryAfterS: 30 } });
    expect(metrics.forgetAll).toHaveBeenLastCalledWith("partial", "user");
    // the runtime applies the queued deletes and the inbox drains
    for (const id of deleted(fake)) fake.docs.get(TENANT)!.delete(id);
    fake.pending.set(TENANT, 0);
    const first = new Set(deleted(fake));
    fake.pushed.length = 0;
    expect(await run(true)).toEqual({ ok: true, value: { status: "accepted", requested: 5, pendingDropped: 0 } });
    expect(deleted(fake).filter((id) => first.has(id))).toEqual([]);
    expect(metrics.forgetAll).toHaveBeenLastCalledWith("ok", "user");
  });

  it("does not queue a delete already waiting in the inbox, and a replay on an empty store is a no-op", async () => {
    const { fake, run } = mk();
    fake.seedMany(TENANT, ME, 2);
    fake.pendingIds.add(`${ME}/k0000`);
    expect(await run(true)).toMatchObject({ ok: true, value: { requested: 1 } });
    expect(deleted(fake)).toEqual([`${ME}/k0001`]);
    fake.docs.clear();
    expect(await run(true)).toEqual({ ok: true, value: { status: "accepted", requested: 0, pendingDropped: 0 } });
  });

  it("maps failures: nothing queued is retryable unavailable (error); a push failure after progress is partial", async () => {
    const a = mk();
    a.fake.seedMany(TENANT, ME, 2);
    a.fake.failPush = true;
    expect(await a.run(true)).toEqual({ ok: false, error: { kind: "unavailable", retryAfterS: 30, retryable: true } });
    expect(a.metrics.forgetAll).toHaveBeenCalledWith("error", "user");
    const b = mk();
    b.fake.failDrop = true;
    expect(await b.run(true)).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    expect(b.fake.pushed).toEqual([]);
    const c = mk();
    c.fake.failCatalog = true;
    expect(await c.run(true)).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    const d = mk();
    d.fake.seedMany(TENANT, ME, 3);
    let n = 0;
    const push = d.fake.push.bind(d.fake);
    d.fake.push = async (t, e) => { if (++n === 2) throw new Error("down"); return push(t, e); };
    expect(await d.run(true)).toMatchObject({ ok: true, value: { requested: 1, remaining: true } });
    expect(d.metrics.forgetAll).toHaveBeenCalledWith("partial", "user");
  });
});
