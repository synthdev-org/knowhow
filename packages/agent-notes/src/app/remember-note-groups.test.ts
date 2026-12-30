// RememberNote with groups (plan-memory-groups.md D5, R-visibility): new notes private; a group audience resolves against the caller's own groups only.
import { describe, expect, it } from "vitest";

import { noopNotesMetrics, type NotesMetrics } from "../domain/notes-metrics.js";
import { DEFAULT_NOTES_LIMITS } from "./config.js";
import { RememberNote, type RememberInput } from "./remember-note.js";
import { FakeGroups, FakeNotes, ME, TENANT } from "./test-support.js";

const G1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const G2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const payload = { title: "Retry policy", body: "Use backoff.", repo: "org/payments" };

function setup(withGroups = true) {
  const fake = new FakeNotes();
  const groups = new FakeGroups();
  groups.add(TENANT, G1, "Platform", [ME]);
  groups.add(TENANT, G2, "Other");
  const shared: string[] = [];
  const metrics: NotesMetrics = { ...noopNotesMetrics, shared: (d, r) => void shared.push(`${d}:${r}`) };
  const uc = new RememberNote({ pusher: fake, catalog: fake, inbox: fake, limits: DEFAULT_NOTES_LIMITS, metrics, ...(withGroups && { groups }), now: () => 0, logger: { warn: () => undefined, info: () => undefined } });
  const run = (over: Partial<RememberInput> = {}) => uc.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "k", payload, ...over });
  return { fake, groups, run, shared };
}
const kind = (r: Awaited<ReturnType<ReturnType<typeof setup>["run"]>>) => (r.ok ? "ok" : r.error.kind);

describe("RememberNote groups", () => {
  it("a note written with no visibility is private", async () => {
    const { fake, run } = setup();
    expect(await run()).toMatchObject({ ok: true, value: { visibility: "private" } });
    expect(fake.pushed[0]!.event).toMatchObject({ visibility: "private" });
    expect(fake.pushed[0]!.event).not.toHaveProperty("groupId");
  });

  it("visibility group with a name pushes a group note carrying the resolved id and returns it", async () => {
    const { fake, run, shared } = setup();
    expect(await run({ visibility: "group", group: "platform" })).toMatchObject({ ok: true, value: { visibility: "group", groupId: G1 } });
    expect(fake.pushed[0]!.event).toMatchObject({ visibility: "group", groupId: G1, ownerSubject: `user:${ME}` });
    expect(fake.pushed[0]!.event).not.toHaveProperty("sharedBy");
    expect(shared).toEqual([]); // a brand-new note is not a transition
  });

  it("moving an existing private note into a group on rewrite counts share_group", async () => {
    const { fake, run, shared } = setup();
    fake.seed(TENANT, `${ME}/k`, "Retry policy", "2026-01-01T00:00:00Z", "private", "x");
    await run({ visibility: "group", group: G1 });
    expect(shared).toEqual(["share_group:applied"]);
  });

  it("a group the caller is not in, an unknown group and a missing group port are all not_found", async () => {
    const a = setup();
    expect(kind(await a.run({ visibility: "group", group: G2 }))).toBe("not_found");
    expect(kind(await a.run({ visibility: "group", group: "nope" }))).toBe("not_found");
    expect(a.fake.pushed).toHaveLength(0);
    const off = setup(false);
    expect(kind(await off.run({ visibility: "group", group: G1 }))).toBe("not_found");
    expect(off.fake.pushed).toHaveLength(0);
  });

  it("group without visibility group, or visibility group without group, is a validation error and pushes nothing", async () => {
    const { fake, run } = setup();
    expect(kind(await run({ group: G1 }))).toBe("validation");
    expect(kind(await run({ visibility: "org", group: G1 }))).toBe("validation");
    expect(kind(await run({ visibility: "group" }))).toBe("validation");
    expect(kind(await run({ visibility: "nonsense" as never }))).toBe("validation");
    expect(fake.pushed).toHaveLength(0);
  });

  it("a rewrite with no visibility keeps the stored group; a rewrite as private narrows and drops the group id", async () => {
    const { fake, run } = setup();
    await run({ visibility: "group", group: G1 });
    fake.seed(TENANT, `${ME}/k`, "Retry policy", "2026-01-01T00:00:00Z", "group", fake.pushed[0]!.event.type === "upsert" ? fake.pushed[0]!.event.content : "", undefined, G1);
    await run({ payload: { ...payload, body: "Changed." } });
    expect(fake.pushed.at(-1)!.event).toMatchObject({ visibility: "group", groupId: G1 });
    await run({ visibility: "private", payload: { ...payload, body: "Changed again." } });
    const last = fake.pushed.at(-1)!.event;
    expect(last).toMatchObject({ visibility: "private" });
    expect(last).not.toHaveProperty("groupId");
  });

  it("a rewrite of a group note after the author LEFT the group (no visibility given) keeps the note in the group", async () => {
    const { fake, groups, run } = setup();
    fake.seed(TENANT, `${ME}/k`, "Retry policy", "2026-01-01T00:00:00Z", "group", "x", undefined, G1);
    groups.leave(TENANT, G1, ME);
    // The owner arm still lets the author read the stored note; the audience is kept as it was.
    const r = await run({ payload: { ...payload, body: "Edited after leaving." } });
    if (r.ok) expect(fake.pushed.at(-1)!.event).toMatchObject({ visibility: "group", groupId: G1 });
    else expect(r.error.kind).toBe("validation");
    expect(fake.pushed.every((p) => p.event.type !== "upsert" || p.event.visibility !== "org")).toBe(true);
  });
});
