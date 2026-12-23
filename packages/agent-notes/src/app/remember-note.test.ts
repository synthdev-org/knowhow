import { describe, expect, it } from "vitest";
import { DEFAULT_NOTES_LIMITS } from "./config.js";
import { RememberNote, type RememberInput } from "./remember-note.js";
import { FakeNotes, ME, OTHER, TENANT } from "./test-support.js";

const payload = { title: "Retry policy", body: "Use backoff.", repo: "org/payments" };
function setup(opts: { limits?: Partial<typeof DEFAULT_NOTES_LIMITS>; clock?: { t: number } } = {}) {
  const fake = new FakeNotes();
  const clock = opts.clock ?? { t: 0 };
  const logs: string[] = [];
  const uc = new RememberNote({
    pusher: fake,
    catalog: fake,
    inbox: fake,
    limits: { ...DEFAULT_NOTES_LIMITS, ...opts.limits },
    now: () => clock.t,
    logger: { warn: (e) => logs.push(`warn:${e}`), info: (e) => logs.push(`info:${e}`) },
  });
  const run = (over: Partial<RememberInput> = {}) =>
    uc.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "payments/retry", payload, ...over });
  return { fake, run, clock, logs };
}
const errKind = (r: Awaited<ReturnType<ReturnType<typeof setup>["run"]>>) => (r.ok ? "ok" : r.error.kind);

describe("RememberNote", () => {
  it("makes exactly one runtime call with the author-namespaced id, rendered content and a single note scope", async () => {
    const { fake, run } = setup();
    expect(await run()).toEqual({ ok: true, value: { status: "accepted", key: "payments/retry" } });
    expect(fake.pushed).toHaveLength(1);
    const { tenantId, event } = fake.pushed[0]!;
    expect(tenantId).toBe(TENANT);
    expect(event).toMatchObject({ type: "upsert", sourceId: `${ME}/payments/retry`, title: "Retry policy", format: "markdown", scopes: ["note:org/payments"] });
    expect(event.type === "upsert" && event.content).toContain(`Author: Ada (user:${ME})`);
  });
  it("uses note:_ when no repo is given and never a payload-derived scope", async () => {
    const { fake, run } = setup();
    await run({ payload: { title: "t", body: "b" } });
    expect(fake.pushed[0]!.event).toMatchObject({ scopes: ["note:_"] });
    expect(errKind(await run({ payload: { ...payload, scopes: ["global"] } }))).toBe("unknown_field");
    expect(fake.pushed).toHaveLength(1);
  });
  it("two authors writing one key never collide", async () => {
    const { fake, run } = setup();
    await run();
    await run({ authorUuid: OTHER });
    const ids = fake.pushed.map((p) => p.event.sourceId);
    expect(ids).toEqual([`${ME}/payments/retry`, `${OTHER}/payments/retry`]);
  });
  it("an immediate second write to the same key is accepted (no rewrite limit) and converges to the same id", async () => {
    const { fake, run } = setup();
    expect((await run()).ok).toBe(true);
    expect((await run({ payload: { ...payload, body: "typo fixed" } })).ok).toBe(true);
    expect(new Set(fake.pushed.map((p) => p.event.sourceId)).size).toBe(1);
  });
  it("validation, unknown field, secret and oversize fail without any runtime call", async () => {
    const { fake, run } = setup();
    expect(errKind(await run({ key: "Bad Key" }))).toBe("validation");
    expect(errKind(await run({ authorDisplayName: "a\nb" }))).toBe("validation");
    expect(errKind(await run({ payload: { ...payload, key: "x" } }))).toBe("unknown_field");
    expect(errKind(await run({ payload: { ...payload, body: "x".repeat(901) } }))).toBe("too_large");
    expect(await run({ payload: { ...payload, body: "my key AKIAIOSFODNN7EXAMPLE" } })).toEqual({ ok: false, error: { kind: "possible_secret", field: "body", pattern: "aws-access-key-id" } });
    expect(await run({ key: "ghp_abcdefghijklmnopqrstuvwxyz0123" })).toEqual({ ok: false, error: { kind: "possible_secret", field: "key", pattern: "github-token" } });
    expect(fake.pushed).toHaveLength(0);
  });
  it("refuses, rather than splits, a note whose rendered form exceeds one chunk", async () => {
    const { fake, run } = setup();
    const r = await run({ payload: { ...payload, body: "a.".repeat(400) } });
    expect(r).toMatchObject({ ok: false, error: { kind: "too_large", field: "body" } });
    expect(fake.pushed).toHaveLength(0);
  });

  describe("runtime and catalog failures (rule 12)", () => {
    it("a runtime failure is a retryable unavailable and an identical retry converges", async () => {
      const { fake, run, logs } = setup();
      fake.failPush = true;
      expect(await run()).toEqual({ ok: false, error: { kind: "unavailable", retryAfterS: 30, retryable: true } });
      expect(logs).toContain("warn:agent_notes.push_failed");
      fake.failPush = false;
      expect((await run()).ok).toBe(true);
      expect(fake.pushed).toHaveLength(1);
    });
    it("a catalog failure is unavailable, not a thrown error, and nothing is pushed", async () => {
      const { fake, run } = setup();
      fake.failCatalog = true;
      expect(errKind(await run())).toBe("unavailable");
      expect(fake.pushed).toHaveLength(0);
    });
  });

  describe("caps (R19, R19a, R19b)", () => {
    it("rejects a new key at and above the per-author cap, with forget candidates oldest first", async () => {
      const below = setup({ limits: { authorCap: 6 } });
      below.fake.seedMany(TENANT, ME, 5);
      expect((await below.run()).ok).toBe(true); // 5 < 6
      const fresh = setup({ limits: { authorCap: 6 } });
      fresh.fake.seedMany(TENANT, ME, 6);
      const r = await fresh.run();
      expect(r).toMatchObject({ ok: false, error: { kind: "limit_reached", code: "author_limit_reached", forgetCandidates: ["k0000", "k0001", "k0002", "k0003", "k0004"] } });
      expect(fresh.fake.pushed).toHaveLength(0);
    });
    it("counts the author's own pending upserts toward the per-author cap, not other authors' (R19a)", async () => {
      const own = setup({ limits: { authorCap: 3 } });
      for (const k of ["k1", "k2", "k3"]) own.fake.pendingIds.add(`${ME}/${k}`);
      expect(await own.run({ key: "k4" })).toMatchObject({ ok: false, error: { kind: "limit_reached", code: "author_limit_reached" } });
      const others = setup({ limits: { authorCap: 3 } });
      for (const k of ["k1", "k2", "k3"]) others.fake.pendingIds.add(`${OTHER}/${k}`);
      expect((await others.run({ key: "k4" })).ok).toBe(true);
    });
    it("rejects a new key at the per-tenant cap counting other authors and pending upserts", async () => {
      const a = setup({ limits: { tenantCap: 10 } });
      a.fake.seedMany(TENANT, OTHER, 9);
      expect((await a.run()).ok).toBe(true);
      const b = setup({ limits: { tenantCap: 10 } });
      b.fake.seedMany(TENANT, OTHER, 8);
      b.fake.pending.set(TENANT, 2); // 8 indexed + 2 pending = at the cap
      expect(await b.run()).toMatchObject({ ok: false, error: { kind: "limit_reached", code: "note_limit_reached" } });
    });
    it("lets an existing key update at the cap, indexed or still pending", async () => {
      const a = setup({ limits: { authorCap: 3, tenantCap: 3 } });
      a.fake.seedMany(TENANT, ME, 3);
      a.fake.seed(TENANT, `${ME}/payments/retry`);
      expect((await a.run()).ok).toBe(true);
      const b = setup({ limits: { authorCap: 3, tenantCap: 3 } });
      b.fake.seedMany(TENANT, ME, 3);
      b.fake.pendingIds.add(`${ME}/payments/retry`);
      expect((await b.run()).ok).toBe(true);
    });
    it("caches counts for at most the TTL: stale inside it, fresh after", async () => {
      const { fake, run, clock } = setup({ limits: { authorCap: 2 } });
      fake.seedMany(TENANT, ME, 1);
      expect((await run({ key: "n1" })).ok).toBe(true);
      fake.seedMany(TENANT, ME, 2); // now at the cap, but the cached count says 1
      clock.t = 4_999;
      expect((await run({ key: "n2" })).ok).toBe(true);
      clock.t = 5_000;
      expect(errKind(await run({ key: "n3" }))).toBe("limit_reached");
    });
    it("429s on a full inbox backlog, at and above the limit, even for an existing key", async () => {
      const { fake, run } = setup({ limits: { inboxMax: 1000 } });
      fake.pending.set(TENANT, 999);
      expect((await run()).ok).toBe(true);
      fake.pending.set(TENANT, 1000);
      expect(await run()).toEqual({ ok: false, error: { kind: "inbox_backlog", retryAfterS: 30 } });
      fake.seed(TENANT, `${ME}/payments/retry`);
      expect(errKind(await run())).toBe("inbox_backlog");
      expect(fake.pushed).toHaveLength(1);
    });
    it("logs a warning on every cap rejection", async () => {
      const { fake, run, logs } = setup({ limits: { authorCap: 1 } });
      fake.seedMany(TENANT, ME, 1);
      await run();
      expect(logs).toContain("warn:agent_notes.limit_reached");
    });
  });

  describe("disputes (R26)", () => {
    const ref = `${OTHER}/payments/old`;
    it("writes an ordinary note naming an existing teammate note, and never changes the disputed note", async () => {
      const { fake, run } = setup();
      fake.seed(TENANT, ref);
      expect((await run({ payload: { ...payload, disputes: [ref] } })).ok).toBe(true);
      expect(fake.pushed).toHaveLength(1);
      const event = fake.pushed[0]!.event;
      expect(event.sourceId).toBe(`${ME}/payments/retry`);
      expect(event.type === "upsert" && event.content).toContain(`Disputes: agent-notes:${ref}`);
      expect(fake.pushed.some((p) => p.event.sourceId === ref)).toBe(false);
    });
    it("a missing disputed note is disputed_not_found and nothing is pushed", async () => {
      const { fake, run } = setup();
      expect(await run({ payload: { ...payload, disputes: [ref] } })).toEqual({ ok: false, error: { kind: "disputed_not_found", field: "disputes", ref } });
      expect(fake.pushed).toHaveLength(0);
    });
    it("rejects disputing your own namespace", async () => {
      const { run } = setup();
      expect(await run({ payload: { ...payload, disputes: [`${ME}/x`] } })).toMatchObject({ ok: false, error: { kind: "validation", field: "disputes" } });
    });
    it("a dispute counts against the disputer's caps like any note", async () => {
      const { fake, run } = setup({ limits: { authorCap: 1 } });
      fake.seed(TENANT, ref);
      fake.seedMany(TENANT, ME, 1);
      expect(errKind(await run({ payload: { ...payload, disputes: [ref] } }))).toBe("limit_reached");
    });
  });
});
