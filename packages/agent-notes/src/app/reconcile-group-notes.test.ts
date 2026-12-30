// ReconcileGroupNotes (plan-memory-groups.md G3, D4/MG-R7; review finding g): orphaned group notes go back to PRIVATE, never org;
// idempotent, bounded, resumable, and a failing directory changes nothing.
import { describe, expect, it } from "vitest";

import type { GroupReconcileMetrics } from "../domain/notes-metrics.js";
import { parseNoteFields } from "../domain/grammar.js";
import { renderNote } from "../domain/render-note.js";
import { DEFAULT_NOTES_LIMITS } from "./config.js";
import { ReconcileGroupNotes } from "./reconcile-group-notes.js";
import { FakeGroups, FakeNotes, ME, OTHER, TENANT } from "./test-support.js";

const LIVE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DEAD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const content = (() => {
  const f = parseNoteFields({ title: "T", body: "b", repo: "org/payments" }, ME, DEFAULT_NOTES_LIMITS.caps);
  if (!f.ok) throw new Error("fixture");
  return renderNote({ key: "k", authorUuid: ME, authorDisplayName: "Ada", fields: f.value }).content;
})();

function setup(inboxMax = DEFAULT_NOTES_LIMITS.inboxMax) {
  const fake = new FakeNotes();
  const groups = new FakeGroups();
  groups.add(TENANT, LIVE, "live", [ME]);
  const runs: string[] = [];
  let reverted = 0;
  const pending: number[] = [];
  const warns: { event: string; fields: Record<string, unknown> }[] = [];
  const metrics: GroupReconcileMetrics = { run: (o) => void runs.push(o), reverted: (n) => void (reverted += n), tick: () => undefined, lastTick: () => undefined, orphansPending: (_t, n) => void pending.push(n) };
  const logger = { info: () => undefined, warn: (event: string, fields: Record<string, unknown>) => void warns.push({ event, fields }) };
  const uc = new ReconcileGroupNotes({ pusher: fake, catalog: fake, inbox: fake, groups, limits: { ...DEFAULT_NOTES_LIMITS, inboxMax }, metrics, logger });
  return { fake, groups, uc, runs, pending, warns, count: () => reverted };
}
const seedGroup = (fake: FakeNotes, id: string, group: string, author = ME) => fake.seed(TENANT, `${author}/${id}`, id, "2026-01-01T00:00:00Z", "group", content, undefined, group);

describe("ReconcileGroupNotes", () => {
  it("reverts a note of a deleted group to private for its author, with the same body, and leaves live-group notes alone", async () => {
    const { fake, uc, runs, count } = setup();
    seedGroup(fake, "gone", DEAD);
    seedGroup(fake, "kept", LIVE);
    const r = await uc.execute({ tenantId: TENANT, batch: 50 });
    expect(r).toMatchObject({ outcome: "ok", scanned: 2, reverted: 1, failed: 0 });
    expect(fake.pushed).toHaveLength(1);
    const e = fake.pushed[0]!.event;
    expect(e).toMatchObject({ type: "upsert", sourceId: `${ME}/gone`, visibility: "private", ownerSubject: `user:${ME}`, content, scopes: ["note:org/payments"] });
    expect(e).not.toHaveProperty("groupId");
    expect(e).not.toHaveProperty("sharedBy");
    expect(runs).toEqual(["ok"]);
    expect(count()).toBe(1);
  });

  it("never reverts to org, whatever the notes are", async () => {
    const { fake, uc } = setup();
    for (let i = 0; i < 5; i++) seedGroup(fake, `n${i}`, DEAD, i % 2 ? ME : OTHER);
    await uc.execute({ tenantId: TENANT, batch: 50 });
    expect(fake.pushed.length).toBe(5);
    expect(fake.pushed.every((p) => p.event.type === "upsert" && p.event.visibility === "private")).toBe(true);
  });

  it("is idempotent: once the drain applied the private upserts a second run finds nothing", async () => {
    const { fake, uc } = setup();
    seedGroup(fake, "gone", DEAD);
    await uc.execute({ tenantId: TENANT, batch: 50 });
    fake.seed(TENANT, `${ME}/gone`, "gone", "2026-01-02T00:00:00Z", "private", content);
    const again = await uc.execute({ tenantId: TENANT, batch: 50 });
    expect(again).toMatchObject({ outcome: "ok", scanned: 0, reverted: 0 });
    expect(fake.pushed).toHaveLength(1);
  });

  it("skips a note whose own write is still pending (never supersedes a newer write)", async () => {
    const { fake, uc } = setup();
    seedGroup(fake, "busy", DEAD);
    fake.pendingIds.add(`${ME}/busy`);
    expect(await uc.execute({ tenantId: TENANT, batch: 50 })).toMatchObject({ reverted: 0, failed: 0 });
    expect(fake.pushed).toHaveLength(0);
  });

  it("stops at the batch bound with a partial outcome and a cursor, and a later run continues", async () => {
    const { fake, uc, runs } = setup();
    for (let i = 0; i < 5; i++) seedGroup(fake, `n${i}`, DEAD);
    const first = await uc.execute({ tenantId: TENANT, batch: 2 });
    expect(first).toMatchObject({ outcome: "partial", reverted: 2 });
    expect(fake.pushed).toHaveLength(2);
    for (const p of fake.pushed) fake.seed(TENANT, p.event.sourceId, "x", "2026-01-02T00:00:00Z", "private", content);
    const second = await uc.execute({ tenantId: TENANT, batch: 10 });
    expect(second.reverted).toBe(3);
    expect(runs).toEqual(["partial", "ok"]);
  });

  it("is bounded by the inbox room: a full inbox reverts nothing and reports partial", async () => {
    const { fake, uc } = setup(1);
    fake.pending.set(TENANT, 1);
    seedGroup(fake, "gone", DEAD);
    expect(await uc.execute({ tenantId: TENANT, batch: 50 })).toMatchObject({ outcome: "partial", reverted: 0 });
    expect(fake.pushed).toHaveLength(0);
  });

  it("a directory outage changes NOTHING (an unreachable directory is never read as 'group gone') and reports error", async () => {
    const { fake, groups, uc, runs } = setup();
    seedGroup(fake, "gone", DEAD);
    seedGroup(fake, "kept", LIVE);
    groups.failLookup = true;
    expect(await uc.execute({ tenantId: TENANT, batch: 50 })).toMatchObject({ outcome: "error", reverted: 0 });
    expect(fake.pushed).toHaveLength(0);
    expect(runs).toEqual(["error"]);
  });

  it("a catalog outage reports error and pushes nothing", async () => {
    const { fake, uc } = setup();
    seedGroup(fake, "gone", DEAD);
    fake.failListGroupNotes = true;
    expect(await uc.execute({ tenantId: TENANT, batch: 50 })).toMatchObject({ outcome: "error" });
    expect(fake.pushed).toHaveLength(0);
  });

  it("a push failure counts as failed (error when nothing reverted) and the note stays group, unreadable to non-members", async () => {
    const { fake, uc, warns, pending } = setup();
    seedGroup(fake, "gone", DEAD);
    fake.failPush = true;
    expect(await uc.execute({ tenantId: TENANT, batch: 50 })).toMatchObject({ outcome: "error", reverted: 0, failed: 1 });
    expect(warns.map((w) => w.event)).toEqual(["agent_notes.group_reconcile_revert_failed", "agent_notes.group_reconcile_failed_notes"]);
    expect(warns[1]!.fields).toEqual({ tenantId: TENANT, failed: 1, scanned: 1 });
    expect(JSON.stringify(warns)).not.toContain(DEAD);
    expect(pending).toEqual([]); // an errored run keeps the last good reading
  });

  it("reports the orphans left unreverted: none after a full revert, the unreached ones after a partial run", async () => {
    const full = setup();
    seedGroup(full.fake, "a", DEAD);
    await full.uc.execute({ tenantId: TENANT, batch: 50 });
    expect(full.pending).toEqual([0]);
    const part = setup();
    for (const id of ["a", "b", "c"]) seedGroup(part.fake, id, DEAD);
    await part.uc.execute({ tenantId: TENANT, batch: 1 });
    expect(part.pending).toEqual([2]);
  });

  it("only looks at group notes of the tenant asked about", async () => {
    const { fake, uc } = setup();
    fake.seed("tenant-b", `${ME}/x`, "x", "2026-01-01T00:00:00Z", "group", content, undefined, DEAD);
    expect(await uc.execute({ tenantId: TENANT, batch: 50 })).toMatchObject({ scanned: 0, reverted: 0 });
    expect(fake.pushed).toHaveLength(0);
  });
});
