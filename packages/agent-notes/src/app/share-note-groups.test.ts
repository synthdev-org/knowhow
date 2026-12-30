// ShareNote's group transitions (plan-memory-groups.md D5): the full matrix, membership resolution, tripwire on broadening only.
import { describe, expect, it } from "vitest";

import { noopNotesMetrics, type NotesMetrics } from "../domain/notes-metrics.js";
import { parseNoteFields } from "../domain/grammar.js";
import { renderNote } from "../domain/render-note.js";
import type { NoteVisibility } from "../domain/types.js";
import { DEFAULT_NOTES_LIMITS } from "./config.js";
import { ShareNote, shareDirection } from "./share-note.js";
import { FakeGroups, FakeNotes, ME, OTHER, TENANT } from "./test-support.js";

const G1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const G2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID = `${ME}/payments/retry`;
const render = (body = "Use backoff.") => {
  const f = parseNoteFields({ title: "Retry policy", body, repo: "org/payments" }, ME, DEFAULT_NOTES_LIMITS.caps);
  if (!f.ok) throw new Error("bad fixture");
  return renderNote({ key: "payments/retry", authorUuid: ME, authorDisplayName: "Ada", fields: f.value }).content;
};

function setup(stored: { visibility: NoteVisibility; groupId?: string; content?: string } | null, member: string[] = [G1, G2]) {
  const fake = new FakeNotes();
  const groups = new FakeGroups();
  groups.add(TENANT, G1, "Platform-Infra");
  groups.add(TENANT, G2, "Billing");
  for (const g of member) groups.join(TENANT, g, ME);
  if (stored) fake.seed(TENANT, ID, "Retry policy", "2026-01-01T00:00:00Z", stored.visibility, stored.content ?? render(), undefined, stored.groupId);
  const results: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const metrics: NotesMetrics = { ...noopNotesMetrics, shared: (d, r) => void results.push(`${d}:${r}`) };
  const uc = new ShareNote({ pusher: fake, catalog: fake, inbox: fake, groups, metrics, now: () => Date.UTC(2026, 11, 29), logger: { info: (_e, f) => void logs.push(f), warn: (_e, f) => void logs.push(f) } });
  const run = (target: Parameters<ShareNote["execute"]>[0]["target"], over: { authorUuid?: string } = {}) => uc.execute({ tenantId: TENANT, authorUuid: ME, key: "payments/retry", target, ...over });
  return { fake, groups, run, results, logs };
}

describe("ShareNote group transitions", () => {
  it("private to a group by NAME pushes a group upsert with the resolved id, no share stamp, and counts share_group", async () => {
    const { fake, run, results } = setup({ visibility: "private" });
    expect(await run({ group: "platform-infra" })).toEqual({ ok: true, value: { status: "accepted", key: "payments/retry", visibility: "group", groupId: G1 } });
    const e = fake.pushed[0]!.event;
    expect(e).toMatchObject({ type: "upsert", visibility: "group", groupId: G1, ownerSubject: `user:${ME}`, content: render() });
    expect(e).not.toHaveProperty("sharedBy");
    expect(results).toEqual(["share_group:applied"]);
  });

  it("a group target also resolves by id", async () => {
    const { fake, run } = setup({ visibility: "private" });
    await run({ group: G2 });
    expect(fake.pushed[0]!.event).toMatchObject({ groupId: G2 });
  });

  it("group to private narrows with no stamp and no group id, and counts unshare_group", async () => {
    const { fake, run, results } = setup({ visibility: "group", groupId: G1 });
    expect(await run("private")).toMatchObject({ ok: true, value: { status: "accepted", visibility: "private" } });
    const e = fake.pushed[0]!.event;
    expect(e).toMatchObject({ visibility: "private" });
    expect(e).not.toHaveProperty("groupId");
    expect(e).not.toHaveProperty("sharedBy");
    expect(results).toEqual(["unshare_group:applied"]);
  });

  it("group to a different group retargets (counts retarget_group); the same group is a noop that pushes nothing", async () => {
    const a = setup({ visibility: "group", groupId: G1 });
    expect(await a.run({ group: "billing" })).toMatchObject({ ok: true, value: { status: "accepted", groupId: G2 } });
    expect(a.results).toEqual(["retarget_group:applied"]);
    const b = setup({ visibility: "group", groupId: G1 });
    expect(await b.run({ group: G1 })).toMatchObject({ ok: true, value: { status: "noop", visibility: "group", groupId: G1 } });
    expect(b.fake.pushed).toHaveLength(0);
    expect(b.results).toEqual(["retarget_group:noop"]);
  });

  it("group to org broadens: stamps the sharer and counts retarget_group", async () => {
    const { fake, run, results } = setup({ visibility: "group", groupId: G1 });
    await run("org");
    expect(fake.pushed[0]!.event).toMatchObject({ visibility: "org", sharedBy: `user:${ME}`, sharedAt: "2026-12-29T00:00:00.000Z" });
    expect(fake.pushed[0]!.event).not.toHaveProperty("groupId");
    expect(results).toEqual(["retarget_group:applied"]);
  });

  it("org to a group narrows (counts share_group)", async () => {
    const { fake, run, results } = setup({ visibility: "org" });
    await run({ group: G1 });
    expect(fake.pushed[0]!.event).toMatchObject({ visibility: "group", groupId: G1 });
    expect(results).toEqual(["share_group:applied"]);
  });

  it("a group the caller is not in answers not_found exactly like an unknown group (no existence oracle), and pushes nothing", async () => {
    const { fake, run, results } = setup({ visibility: "private" }, [G2]);
    const notIn = await run({ group: "platform-infra" });
    const unknown = await run({ group: "no-such-group" });
    expect(notIn).toEqual({ ok: false, error: { kind: "not_found" } });
    expect(unknown).toEqual(notIn);
    expect(fake.pushed).toHaveLength(0);
    expect(results).toEqual(["share_group:not_found", "share_group:not_found"]);
  });

  it("no group port wired (flag off): a group target is not_found", async () => {
    const fake = new FakeNotes();
    fake.seed(TENANT, ID, "t", "2026-01-01T00:00:00Z", "private", render());
    const uc = new ShareNote({ pusher: fake, catalog: fake, inbox: fake });
    expect(await uc.execute({ tenantId: TENANT, authorUuid: ME, key: "payments/retry", target: { group: G1 } })).toEqual({ ok: false, error: { kind: "not_found" } });
  });

  it("a failing membership lookup is a retryable unavailable, never a widened share", async () => {
    const { fake, groups, run } = setup({ visibility: "private" });
    groups.failLookup = true;
    expect(await run({ group: G1 })).toMatchObject({ ok: false, error: { kind: "unavailable", retryable: true } });
    expect(fake.pushed).toHaveLength(0);
  });

  it("another author's key is not found even for a group they could name", async () => {
    const { fake, run } = setup({ visibility: "private" });
    expect(await run({ group: G1 }, { authorUuid: OTHER })).toEqual({ ok: false, error: { kind: "not_found" } });
    expect(fake.pushed).toHaveLength(0);
  });

  it("re-runs the secret tripwire when the audience widens (private to group, group to org) and refuses", async () => {
    const secret = render("token ghp_" + "a".repeat(36));
    for (const [stored, target] of [[{ visibility: "private" as const }, { group: G1 }], [{ visibility: "group" as const, groupId: G1 }, "org" as const]] as const) {
      const { fake, run, results } = setup({ ...stored, content: secret });
      expect(await run(target)).toMatchObject({ ok: false, error: { kind: "possible_secret" } });
      expect(fake.pushed).toHaveLength(0);
      expect(results[0]).toMatch(/:refused$/);
    }
  });

  it("does NOT re-run the tripwire when the audience only narrows (to private, org to group)", async () => {
    const secret = render("token ghp_" + "a".repeat(36));
    for (const [stored, target] of [[{ visibility: "org" as const }, { group: G1 }], [{ visibility: "group" as const, groupId: G1 }, "private" as const]] as const) {
      const { fake, run } = setup({ ...stored, content: secret });
      expect((await run(target)).ok).toBe(true);
      expect(fake.pushed).toHaveLength(1);
    }
  });

  it("the audit line carries audiences and ids only, never the title or body", async () => {
    const { run, logs } = setup({ visibility: "private" });
    await run({ group: G1 });
    expect(logs).toEqual([{ tenantId: TENANT, author: ME, key: "payments/retry", operation: "share", visibility: "group", from_visibility: "private", to_visibility: "group", group_id: G1 }]);
    expect(JSON.stringify(logs)).not.toMatch(/Retry policy|backoff/);
  });

  it("a replay of the same transition is idempotent: the second run is a noop once the first is applied", async () => {
    const { fake, run } = setup({ visibility: "private" });
    await run({ group: G1 });
    const e = fake.pushed[0]!.event;
    if (e.type !== "upsert") throw new Error("upsert expected");
    fake.seed(TENANT, ID, e.title, "2026-01-02T00:00:00Z", "group", e.content, undefined, G1); // the drain applied it
    expect(await run({ group: G1 })).toMatchObject({ ok: true, value: { status: "noop" } });
    expect(fake.pushed).toHaveLength(1);
  });
});

describe("shareDirection", () => {
  const cases: [Parameters<typeof shareDirection>[0], Parameters<typeof shareDirection>[1], string][] = [
    [{ visibility: "private" }, { visibility: "org" }, "share"],
    [{ visibility: "org" }, { visibility: "private" }, "unshare"],
    [{ visibility: "private" }, { visibility: "group", groupId: G1 }, "share_group"],
    [{ visibility: "org" }, { visibility: "group", groupId: G1 }, "share_group"],
    [{ visibility: "group", groupId: G1 }, { visibility: "private" }, "unshare_group"],
    [{ visibility: "group", groupId: G1 }, { visibility: "group", groupId: G2 }, "retarget_group"],
    [{ visibility: "group", groupId: G1 }, { visibility: "org" }, "retarget_group"],
  ];
  it.each(cases)("%j to %j is %s", (from, to, want) => {
    expect(shareDirection(from, to)).toBe(want);
  });
});
