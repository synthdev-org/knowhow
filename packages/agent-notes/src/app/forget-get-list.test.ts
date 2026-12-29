import { describe, expect, it } from "vitest";
import { ForgetNote } from "./forget-note.js";
import { GetNote } from "./get-note.js";
import { ListNotes } from "./list-notes.js";
import { FakeGroups, FakeNotes, ME, OTHER, TENANT } from "./test-support.js";

describe("ForgetNote", () => {
  it("deletes only the caller's own namespace, whatever key the caller names", async () => {
    const fake = new FakeNotes();
    const uc = new ForgetNote({ pusher: fake });
    expect(await uc.execute({ tenantId: TENANT, authorUuid: ME, key: "payments/retry" })).toEqual({ ok: true, value: { status: "accepted", key: "payments/retry", visibility: "unknown" } });
    expect(fake.pushed).toEqual([{ tenantId: TENANT, event: { type: "delete", sourceId: `${ME}/payments/retry` } }]);
    // a key trying to address another namespace is a plain key, still under the caller's uuid
    expect((await uc.execute({ tenantId: TENANT, authorUuid: ME, key: `${OTHER}/payments/retry` })).ok).toBe(true);
    expect(fake.pushed[1]!.event.sourceId).toBe(`${ME}/${OTHER}/payments/retry`);
  });
  it("is idempotent: forgetting an unknown key, twice, succeeds both times", async () => {
    const fake = new FakeNotes();
    const uc = new ForgetNote({ pusher: fake });
    expect((await uc.execute({ tenantId: TENANT, authorUuid: ME, key: "nope" })).ok).toBe(true);
    expect((await uc.execute({ tenantId: TENANT, authorUuid: ME, key: "nope" })).ok).toBe(true);
  });
  it("rejects an invalid key and maps a runtime failure to retryable unavailable", async () => {
    const fake = new FakeNotes();
    const uc = new ForgetNote({ pusher: fake });
    expect(await uc.execute({ tenantId: TENANT, authorUuid: ME, key: "A/../b" })).toMatchObject({ ok: false, error: { kind: "validation", field: "key" } });
    fake.failPush = true;
    expect(await uc.execute({ tenantId: TENANT, authorUuid: ME, key: "k" })).toEqual({ ok: false, error: { kind: "unavailable", retryAfterS: 30, retryable: true } });
  });
});

describe("GetNote", () => {
  const mk = () => {
    const fake = new FakeNotes();
    return { fake, uc: new GetNote({ catalog: fake, inbox: fake }) };
  };
  const get = (uc: GetNote, author = ME) => uc.execute({ tenantId: TENANT, authorUuid: author, key: "k" });
  it("reports indexed with title and updated_at, absent, pending and parked with its reason", async () => {
    const { fake, uc } = mk();
    expect(await get(uc)).toEqual({ ok: true, value: { state: "absent" } });
    fake.seed(TENANT, `${ME}/k`, "Title", "2026-02-02T00:00:00Z");
    expect(await get(uc)).toEqual({ ok: true, value: { state: "indexed", title: "Title", updatedAt: "2026-02-02T00:00:00Z", visibility: "org" } });
    fake.pendingIds.add(`${ME}/k`);
    expect(await get(uc)).toEqual({ ok: true, value: { state: "pending" } });
    fake.pendingIds.clear();
    fake.parked.set(`${ME}/k`, "embed_failed");
    expect(await get(uc)).toEqual({ ok: true, value: { state: "parked", reason: "embed_failed" } });
  });
  it("only ever looks in the caller's own namespace", async () => {
    const { fake, uc } = mk();
    fake.seed(TENANT, `${OTHER}/k`);
    expect(await get(uc)).toEqual({ ok: true, value: { state: "absent" } });
  });
  it("maps port failure to unavailable and a bad key to validation", async () => {
    const { fake, uc } = mk();
    fake.failCatalog = true;
    expect(await get(uc)).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    expect(await uc.execute({ tenantId: TENANT, authorUuid: ME, key: "a//b" })).toMatchObject({ ok: false, error: { kind: "validation" } });
  });
});

describe("ListNotes", () => {
  const mk = () => {
    const fake = new FakeNotes();
    return { fake, uc: new ListNotes({ catalog: fake }) };
  };
  it("gives a definitive empty state with zero counts and the caps", async () => {
    const { uc } = mk();
    expect(await uc.execute({ tenantId: TENANT, authorUuid: ME })).toEqual({
      ok: true,
      value: { countTotal: 0, countMine: 0, capTenant: 5000, capAuthor: 500, items: [], hasMore: false, visibilityFloor: "internal" },
    });
  });
  it("lists mine by default, team on request, newest first, with key and author split from the id", async () => {
    const { fake, uc } = mk();
    fake.seedMany(TENANT, ME, 2);
    fake.seed(TENANT, `${OTHER}/team/x`, "theirs", "2026-06-01T00:00:00Z");
    const mine = await uc.execute({ tenantId: TENANT, authorUuid: ME });
    expect(mine.ok && mine.value.items.map((i) => i.key)).toEqual(["k0001", "k0000"]);
    expect(mine.ok && [mine.value.countTotal, mine.value.countMine]).toEqual([3, 2]);
    const team = await uc.execute({ tenantId: TENANT, authorUuid: ME, scope: "team" });
    expect(team.ok && team.value.items[0]).toEqual({ id: `${OTHER}/team/x`, key: "team/x", title: "theirs", author: OTHER, updatedAt: "2026-06-01T00:00:00Z", visibility: "org" });
  });
  it("paginates with the catalog cursor and bounds the limit", async () => {
    const { fake, uc } = mk();
    fake.seedMany(TENANT, ME, 3);
    const p1 = await uc.execute({ tenantId: TENANT, authorUuid: ME, limit: 2 });
    expect(p1.ok && [p1.value.items.length, p1.value.hasMore, p1.value.cursor?.startsWith("2.")]).toEqual([2, true, true]);
    const p2 = await uc.execute({ tenantId: TENANT, authorUuid: ME, limit: 2, cursor: p1.ok ? p1.value.cursor : undefined });
    expect(p2.ok && [p2.value.items.length, p2.value.hasMore]).toEqual([1, false]);
    for (const limit of [0, 101, 1.5]) expect(await uc.execute({ tenantId: TENANT, authorUuid: ME, limit })).toMatchObject({ ok: false, error: { field: "limit" } });
    expect((await uc.execute({ tenantId: TENANT, authorUuid: ME, limit: 100 })).ok).toBe(true);
  });
  it("maps port failure to unavailable", async () => {
    const { fake, uc } = mk();
    fake.failCatalog = true;
    expect(await uc.execute({ tenantId: TENANT, authorUuid: ME })).toMatchObject({ ok: false, error: { kind: "unavailable" } });
  });
});

describe("visibility in the read use cases (shared-memory Phase 1)", () => {
  const A = ME;
  const B = OTHER;
  const world = () => {
    const fake = new FakeNotes();
    fake.seed(TENANT, `${A}/priv`, "A private", "2026-03-01T00:00:00Z", "private");
    fake.seed(TENANT, `${A}/pub`, "A org", "2026-02-01T00:00:00Z", "org");
    fake.seed(TENANT, `${B}/priv`, "B private", "2026-04-01T00:00:00Z", "private");
    return { fake, list: new ListNotes({ catalog: fake }), get: new GetNote({ catalog: fake, inbox: fake }) };
  };

  it("scope=team returns org notes plus the caller's own private, each item carrying its visibility", async () => {
    const { list } = world();
    const forB = await list.execute({ tenantId: TENANT, authorUuid: B, scope: "team" });
    expect(forB.ok && forB.value.items.map((i) => [i.id, i.visibility])).toEqual([[`${B}/priv`, "private"], [`${A}/pub`, "org"]]);
    const forA = await list.execute({ tenantId: TENANT, authorUuid: A, scope: "team" });
    expect(forA.ok && forA.value.items.map((i) => i.id)).toEqual([`${A}/priv`, `${A}/pub`]);
  });

  it("count_total is viewer-scoped: another member's private notes are not counted for the caller", async () => {
    const { list } = world();
    const a = await list.execute({ tenantId: TENANT, authorUuid: A });
    const b = await list.execute({ tenantId: TENANT, authorUuid: B });
    expect(a.ok && [a.value.countTotal, a.value.countMine]).toEqual([2, 2]);
    expect(b.ok && [b.value.countTotal, b.value.countMine]).toEqual([2, 1]);
    const c = await list.execute({ tenantId: TENANT, authorUuid: "33333333-3333-4333-8333-333333333333" });
    expect(c.ok && [c.value.countTotal, c.value.countMine]).toEqual([1, 0]);
  });

  it("a cursor minted for A is a 422 on `cursor` for B, never followed", async () => {
    const { list } = world();
    const page = await list.execute({ tenantId: TENANT, authorUuid: A, scope: "team", limit: 1 });
    const cursor = page.ok ? page.value.cursor : undefined;
    expect(cursor).toBeDefined();
    expect(await list.execute({ tenantId: TENANT, authorUuid: B, scope: "team", limit: 1, cursor })).toEqual({ ok: false, error: { kind: "validation", field: "cursor", message: "cursor is not valid" } });
    expect((await list.execute({ tenantId: TENANT, authorUuid: A, scope: "team", limit: 1, cursor })).ok).toBe(true);
  });

  it("GetNote reports the visibility of the caller's own indexed note", async () => {
    const { get } = world();
    expect(await get.execute({ tenantId: TENANT, authorUuid: A, key: "priv" })).toEqual({ ok: true, value: { state: "indexed", title: "A private", updatedAt: "2026-03-01T00:00:00Z", visibility: "private" } });
  });

  it("ForgetNote labels the delete with the note's visibility when the catalog can say, unknown when it cannot", async () => {
    const { fake } = world();
    const uc = new ForgetNote({ pusher: fake, catalog: fake });
    expect(await uc.execute({ tenantId: TENANT, authorUuid: A, key: "priv" })).toMatchObject({ ok: true, value: { visibility: "private" } });
    expect(await uc.execute({ tenantId: TENANT, authorUuid: A, key: "absent" })).toMatchObject({ ok: true, value: { visibility: "unknown" } });
    fake.failCatalog = true;
    expect(await uc.execute({ tenantId: TENANT, authorUuid: A, key: "priv" })).toMatchObject({ ok: true, value: { visibility: "unknown" } });
    expect(fake.pushed.map((p) => p.event.type)).toEqual(["delete", "delete", "delete"]);
  });
});

describe("ListNotes group names", () => {
  const G1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const G2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  it("shows a group's id on each group note and its name only while the CALLER is in that group (an author who left sees the id alone)", async () => {
    const fake = new FakeNotes();
    const groups = new FakeGroups();
    groups.add(TENANT, G1, "Platform", [ME]);
    groups.add(TENANT, G2, "Billing"); // ME is not in G2 any more
    fake.seed(TENANT, `${ME}/a`, "A", "2026-01-01T00:00:01Z", "group", "x", undefined, G1);
    fake.seed(TENANT, `${ME}/b`, "B", "2026-01-01T00:00:02Z", "group", "x", undefined, G2);
    fake.seed(TENANT, `${ME}/c`, "C", "2026-01-01T00:00:03Z", "private", "x");
    const r = await new ListNotes({ catalog: fake, groups }).execute({ tenantId: TENANT, authorUuid: ME });
    if (!r.ok) throw new Error("list failed");
    const by = Object.fromEntries(r.value.items.map((i) => [i.key, i]));
    expect(by.a).toMatchObject({ visibility: "group", groupId: G1, groupName: "Platform" });
    expect(by.b).toMatchObject({ visibility: "group", groupId: G2 });
    expect(by.b).not.toHaveProperty("groupName");
    expect(by.c).not.toHaveProperty("groupId");
  });

  it("a failing membership lookup still lists, with ids only (names are decoration, never a reason to fail or widen)", async () => {
    const fake = new FakeNotes();
    const groups = new FakeGroups();
    groups.add(TENANT, G1, "Platform", [ME]);
    fake.seed(TENANT, `${ME}/a`, "A", "2026-01-01T00:00:01Z", "group", "x", undefined, G1);
    groups.failLookup = true;
    const r = await new ListNotes({ catalog: fake, groups }).execute({ tenantId: TENANT, authorUuid: ME });
    expect(r.ok && r.value.items[0]).toMatchObject({ groupId: G1 });
    expect(r.ok && r.value.items[0]).not.toHaveProperty("groupName");
  });
});
